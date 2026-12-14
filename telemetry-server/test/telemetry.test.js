'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const SERVER_ENTRY = path.join(__dirname, '..', 'TelemetryServer.js');

function reservePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const { port } = s.address();
            s.close(() => resolve(port));
        });
    });
}

async function withTelemetryServer(fn, env = {}) {
    const port = await reservePort();
    const child = spawn(process.execPath, [SERVER_ENTRY], {
        env: { ...process.env, TELEMETRY_PORT: String(port), ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let logs = '';
    child.stdout.on('data', (c) => { logs += c.toString(); });
    child.stderr.on('data', (c) => { logs += c.toString(); });

    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Startup timeout:\n${logs}`)), 3000);
        const onData = () => {
            if (logs.includes(`Telemetry Server listening on port ${port}`)) {
                clearTimeout(timer);
                child.stdout.off('data', onData);
                resolve();
            }
        };
        child.stdout.on('data', onData);
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Exited early (${code}):\n${logs}`));
        });
    });

    try {
        await fn({ port, baseUrl: `http://127.0.0.1:${port}` });
    } finally {
        if (child.exitCode === null) {
            await new Promise((resolve) => {
                child.once('exit', resolve);
                child.kill('SIGKILL');
            });
        }
    }
}

test('GET /health returns 200 ok', async () => {
    await withTelemetryServer(async ({ baseUrl }) => {
        const res = await fetch(`${baseUrl}/health`);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { status: 'ok' });
    });
});

test('merges server trace, client report, and host report into one rolling file on disk', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-telemetry-'));
    const adminToken = 'secret-telemetry-token';
    try {
        await withTelemetryServer(async ({ baseUrl }) => {
            const token = 'AbCdEf1234567890GhIjKl';

            // 1. Signal server forwards session trace (should stay in memory only until a failure arrives)
            const traceRes = await fetch(`${baseUrl}/internal/signal-trace`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionToken: token,
                    roomCode: 'XYZ12',
                    serverVersion: 'abc1234',
                    startedAt: '2026-12-12T20:00:00.000Z',
                    startedAtMs: 1797105600000,
                    events: [{ t: 0, event: 'session_minted' }, { t: 40, event: 'answer_relayed' }],
                }),
            });
            assert.equal(traceRes.status, 202);
            assert.equal(fs.readdirSync(path.join(tmpDir, 'webrtc')).length, 0);

            // 2. Client reports ICE failure directly over HTTPS
            const clientRes = await fetch(`${baseUrl}/telemetry/webrtc`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionToken: token, role: 'client', outcome: 'ice_failed', requestsSent: 120 }),
            });
            assert.equal(clientRes.status, 202);

            // 3. Host reports timeout 20s later
            const hostRes = await fetch(`${baseUrl}/telemetry/webrtc`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionToken: token, role: 'host', outcome: 'closed_before_connect', requestsSent: 0 }),
            });
            assert.equal(hostRes.status, 202);

            // Admin retrieval checks auth + returns full 3-sided bundle
            const unauth = await fetch(`${baseUrl}/internal/webrtc`);
            assert.equal(unauth.status, 401);

            const detailRes = await fetch(`${baseUrl}/internal/webrtc/${token}`, {
                headers: { Authorization: `Bearer ${adminToken}` },
            });
            assert.equal(detailRes.status, 200);
            const bundle = await detailRes.json();
            assert.equal(bundle.roomCode, 'XYZ12');
            assert.equal(bundle.serverTrace.serverVersion, 'abc1234');
            assert.equal(bundle.serverTrace.startedAtMs, 1797105600000);
            assert.equal(bundle.serverTrace.events.length, 2);
            assert.equal(bundle.clientReport.requestsSent, 120);
            assert.equal(bundle.hostReport.outcome, 'closed_before_connect');
        }, { TELEMETRY_DIR: tmpDir, TELEMETRY_ADMIN_TOKEN: adminToken });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('stores reports even without a sessionToken (e.g. signal server unreachable) and enforces maxFiles + size cap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-telemetry-cap-'));
    try {
        await withTelemetryServer(async ({ baseUrl }) => {
            // Oversized payload is rejected with 413
            const bigRes = await fetch(`${baseUrl}/telemetry/webrtc`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ role: 'client', pad: 'x'.repeat(50 * 1024) }),
            });
            assert.equal(bigRes.status, 413);

            // 3 distinct failure reports with maxFiles=2 keeps only 2 files on disk
            for (let i = 0; i < 3; i++) {
                const res = await fetch(`${baseUrl}/telemetry/webrtc`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionToken: null, role: 'client', outcome: `signal_down_${i}` }),
                });
                assert.equal(res.status, 202);
            }

            const files = fs.readdirSync(path.join(tmpDir, 'webrtc')).filter((f) => f.endsWith('.json'));
            assert.equal(files.length, 2);
        }, { TELEMETRY_DIR: tmpDir, TELEMETRY_MAX_FILES: '2' });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('records connected_via_relay reports with likelyReasons and filters by ?outcome=', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-telemetry-relay-'));
    const adminToken = 'relay-token';
    try {
        await withTelemetryServer(async ({ baseUrl }) => {
            await fetch(`${baseUrl}/telemetry/webrtc`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionToken: 'relaySessionToken12345',
                    role: 'client',
                    outcome: 'connected_via_relay',
                    turnSummary: { localRelayProtocol: 'udp', likelyReasons: ['local_symmetric_nat'] },
                }),
            });
            await fetch(`${baseUrl}/telemetry/webrtc`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sessionToken: 'failSessionToken123456',
                    role: 'client',
                    outcome: 'ice_failed',
                }),
            });

            const res = await fetch(`${baseUrl}/internal/webrtc?outcome=connected_via_relay`, {
                headers: { Authorization: `Bearer ${adminToken}` },
            });
            assert.equal(res.status, 200);
            const { sessions } = await res.json();
            assert.equal(sessions.length, 1);
            assert.equal(sessions[0].id, 'relaySessionToken12345');
            assert.equal(sessions[0].relayUsed, true);
            assert.deepEqual(sessions[0].relayReasons, ['local_symmetric_nat']);
        }, { TELEMETRY_DIR: tmpDir, TELEMETRY_ADMIN_TOKEN: adminToken });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
