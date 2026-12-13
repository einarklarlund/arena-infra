'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
    MAX_REPORT_BYTES,
    createDiagnosticsStore,
    extractOfferAnswerSummary,
    summarizeCandidate,
} = require('../diagnostics');
const {
    OP,
    withServer,
    buildAnswer,
    buildTrickle,
    buildDiagReport,
    establishOfferedAttempt,
} = require('./harness');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('summarizeCandidate classifies IPv4 srflx, IPv6 srflx, mDNS host, and end-of-candidates', () => {
    assert.deepEqual(
        summarizeCandidate(Buffer.from('candidate:2710143839 1 udp 1677729535 38.106.77.239 54049 typ srflx raddr 0.0.0.0 rport 0')),
        { endOfCandidates: false, type: 'srflx', protocol: 'udp', family: 'ipv4', port: 54049 }
    );
    assert.deepEqual(
        summarizeCandidate(Buffer.from('candidate:1 1 udp 1686052607 2603:7002:af1:7e0:7c10:66ee:48b5:465f 49398 typ srflx raddr 0.0.0.0 rport 0')),
        { endOfCandidates: false, type: 'srflx', protocol: 'udp', family: 'ipv6', port: 49398 }
    );
    assert.deepEqual(
        summarizeCandidate(Buffer.from('candidate:0 1 udp 2122252543 d4950dd2-a4cc-4aaa-8605-7d671ef26501.local 49398 typ host')),
        { endOfCandidates: false, type: 'host', protocol: 'udp', family: 'mdns', port: 49398 }
    );
    assert.deepEqual(summarizeCandidate(Buffer.alloc(0)), { endOfCandidates: true });
});

test('extractOfferAnswerSummary extracts ice-ufrag without mutating payload', () => {
    const payload = Buffer.from('v=0\r\na=ice-ufrag:m49e\r\na=ice-pwd:secret\r\n');
    assert.deepEqual(extractOfferAnswerSummary(payload), { ufrag: 'm49e', bytes: payload.length });
    assert.deepEqual(extractOfferAnswerSummary(Buffer.from('offer-sdp')), { ufrag: null, bytes: 9 });
});

test('diagnostics store evicts oldest traces once maxTraces is exceeded', () => {
    const store = createDiagnosticsStore({ maxTraces: 2 });
    store.startTrace('tok-1', { roomCode: 'AAAAA', hostPlayerID: 1, clientPlayerID: 2 });
    store.startTrace('tok-2', { roomCode: 'BBBBB', hostPlayerID: 1, clientPlayerID: 3 });
    store.startTrace('tok-3', { roomCode: 'CCCCC', hostPlayerID: 1, clientPlayerID: 4 });

    assert.equal(store.size(), 2);
    assert.equal(store.getTrace('tok-1'), null);
    assert.equal(store.getTrace('tok-2').roomCode, 'BBBBB');
    assert.equal(store.getTrace('tok-3').roomCode, 'CCCCC');
});

test('diagnostics store caps persisted files on disk and rejects oversized or spoofed reports', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-diag-'));
    try {
        const store = createDiagnosticsStore({ diagDir: tmpDir, maxFiles: 2 });

        store.startTrace('tok-a', { roomCode: 'AAAAA', hostPlayerID: 1, clientPlayerID: 2 });
        assert.deepEqual(
            store.attachPeerReport('tok-a', 999, Buffer.from(JSON.stringify({ outcome: 'failed' }))),
            { ok: false, reason: 'not_session_member' }
        );
        assert.deepEqual(
            store.attachPeerReport('tok-a', 2, Buffer.alloc(MAX_REPORT_BYTES + 1, 65)),
            { ok: false, reason: 'payload_too_large' }
        );
        assert.deepEqual(
            store.attachPeerReport('tok-a', 2, Buffer.from(JSON.stringify({ outcome: 'failed' }))),
            { ok: true, role: 'client' }
        );

        store.startTrace('tok-b', { roomCode: 'BBBBB', hostPlayerID: 1, clientPlayerID: 3 });
        store.attachPeerReport('tok-b', 3, Buffer.from(JSON.stringify({ outcome: 'timeout' })));

        store.startTrace('tok-c', { roomCode: 'CCCCC', hostPlayerID: 1, clientPlayerID: 4 });
        store.attachPeerReport('tok-c', 4, Buffer.from(JSON.stringify({ outcome: 'failed' })));

        const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.json'));
        assert.equal(files.length, 2);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('0x0A merges host and client reports with the server trace even after session sweep', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-diag-ws-'));
    try {
        await withServer(async (server) => {
            const { host, client, roomCode, sessionToken, hostPlayerID } =
                await establishOfferedAttempt(server);

            client.send(buildAnswer(hostPlayerID, sessionToken, 'v=0\r\na=ice-ufrag:m49e\r\n'));
            await host.next();

            host.send(buildTrickle(OP.trickleToClient, sessionToken, 'candidate:3 1 udp 1685987327 69.203.224.7 60970 typ srflx'));
            await client.next();
            host.send(buildTrickle(OP.trickleToClient, sessionToken, ''));
            await client.next();
            client.send(buildTrickle(OP.trickleToHost, sessionToken, 'candidate:2710143839 1 udp 1677729535 38.106.77.239 54049 typ srflx'));
            await host.next();
            client.send(buildTrickle(OP.trickleToHost, sessionToken, ''));
            await host.next();

            // Session is now swept, yet both peers can still upload failure diagnostics.
            const stranger = await server.connectPeer('stranger');
            stranger.send(buildDiagReport(sessionToken, { outcome: 'spoofed' }));
            client.send(buildDiagReport(sessionToken, { outcome: 'failed', requestsSent: 120 }));
            host.send(buildDiagReport(sessionToken, { outcome: 'timeout', requestsSent: 0 }));

            await delay(150);

            const bundlePath = path.join(tmpDir, `${sessionToken}.json`);
            assert.equal(fs.existsSync(bundlePath), true);
            const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf-8'));

            assert.equal(bundle.sessionToken, sessionToken);
            assert.equal(bundle.roomCode, roomCode);
            assert.equal(bundle.clientReport.role, 'client');
            assert.equal(bundle.clientReport.requestsSent, 120);
            assert.equal(bundle.hostReport.role, 'host');
            assert.equal(bundle.hostReport.outcome, 'timeout');
            assert.ok(bundle.events.some((e) => e.event === 'answer_relayed' && e.ufrag === 'm49e'));
            assert.ok(bundle.events.some((e) => e.event === 'candidate_relayed' && e.direction === 'host->client' && e.family === 'ipv4' && e.port === 60970));
        }, { env: { DIAG_DIR: tmpDir, DIAG_MAX_FILES: '10' } });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('GET /diag is disabled (404) when DIAG_ADMIN_TOKEN is unset', async () => {
    await withServer(async (server) => {
        const res = await fetch(`http://127.0.0.1:${server.port}/diag`);
        assert.equal(res.status, 404);
    });
});

test('GET /diag and GET /diag/:token require Bearer auth and return merged bundles', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-diag-http-'));
    const adminToken = 'test-secret-token-123';
    try {
        await withServer(async (server) => {
            const { client, sessionToken } = await establishOfferedAttempt(server);
            client.send(buildDiagReport(sessionToken, { outcome: 'failed', requestsSent: 42 }));
            await delay(100);

            const unauth = await fetch(`http://127.0.0.1:${server.port}/diag`);
            assert.equal(unauth.status, 401);

            const wrong = await fetch(`http://127.0.0.1:${server.port}/diag`, {
                headers: { Authorization: 'Bearer wrong-token' },
            });
            assert.equal(wrong.status, 401);

            const listRes = await fetch(`http://127.0.0.1:${server.port}/diag`, {
                headers: { Authorization: `Bearer ${adminToken}` },
            });
            assert.equal(listRes.status, 200);
            const listBody = await listRes.json();
            assert.equal(listBody.sessions.length, 1);
            assert.equal(listBody.sessions[0].sessionToken, sessionToken);
            assert.equal(listBody.sessions[0].hasClientReport, true);

            const detailRes = await fetch(`http://127.0.0.1:${server.port}/diag/${sessionToken}`, {
                headers: { Authorization: `Bearer ${adminToken}` },
            });
            assert.equal(detailRes.status, 200);
            const detail = await detailRes.json();
            assert.equal(detail.clientReport.requestsSent, 42);
        }, { env: { DIAG_DIR: tmpDir, DIAG_ADMIN_TOKEN: adminToken } });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
