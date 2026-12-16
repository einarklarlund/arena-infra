'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

const {
    OP,
    withServer,
    lengthPrefixed,
    buildCreateRoom,
    buildAttemptToJoinRoom,
    parseCreateRoomResponse,
    parseJoinRoomCallback,
    establishOfferedAttempt,
} = require('./harness');
const { summarizeCandidate } = require('../diagnostics');

const OP_REQUEST_ICE_RESTART = 0x0b;

function connectWithOrigin(port, origin) {
    return new Promise((resolve, reject) => {
        const headers = origin !== undefined ? { Origin: origin } : {};
        const ws = new WebSocket(`ws://127.0.0.1:${port}/Signal`, { headers });
        ws.once('open', () => {
            ws.close();
            resolve({ ok: true });
        });
        ws.once('unexpected-response', (_req, res) => {
            resolve({ ok: false, statusCode: res.statusCode });
        });
        ws.once('error', (err) => {
            resolve({ ok: false, error: err.message });
        });
    });
}

function buildIceRestartRequest(sessionToken) {
    return Buffer.concat([Buffer.from([OP_REQUEST_ICE_RESTART]), lengthPrefixed(sessionToken)]);
}

function parseIceRestartRequestToHost(message) {
    return {
        opcode: message[0],
        connectionId: message.readInt32LE(1),
    };
}

test('RFC 8827 / RFC 6455 §10.2: /Signal rejects disallowed browser Origin with HTTP 403 and permits allowed Origin', async () => {
    await withServer(async (server) => {
        const evil = await connectWithOrigin(server.port, 'https://evil.example');
        assert.equal(evil.ok, false, 'Untrusted browser Origin must be rejected on WebSocket upgrade');
        assert.equal(evil.statusCode, 403);

        const prod = await connectWithOrigin(server.port, 'https://einarklarlund.github.io');
        assert.equal(prod.ok, true, 'Production GitHub Pages Origin must be allowed');

        const local = await connectWithOrigin(server.port, 'http://127.0.0.1:43210');
        assert.equal(local.ok, true, 'Loopback dev/E2E Origin must be allowed by default');
    });
});

test('RFC 8826 §4.1: join flood past MAX_PENDING_SESSIONS_PER_HOST is rejected without notifying the host', async () => {
    await withServer(async (server) => {
        const host = await server.connectPeer('host');
        const attacker = await server.connectPeer('attacker');

        host.send(buildCreateRoom());
        const { roomCode } = parseCreateRoomResponse(await host.next());

        // First 3 attempts succeed (within MAX_PENDING_SESSIONS_PER_HOST=3)
        for (let i = 0; i < 3; i++) {
            attacker.send(buildAttemptToJoinRoom(roomCode));
            const cb = parseJoinRoomCallback(await attacker.next());
            assert.equal(cb.ok, true, `Join attempt ${i + 1} within cap should succeed`);
            await host.next();
        }

        // 4th concurrent unestablished attempt must be rejected without spamming the host
        attacker.send(buildAttemptToJoinRoom(roomCode));
        const rejected = parseJoinRoomCallback(await attacker.next());
        assert.equal(rejected.ok, false, 'Excess pending join attempts must fail with joinRoomCallback=0');
        await host.expectSilence();
    }, { env: { MAX_PENDING_SESSIONS_PER_HOST: '3' } });
});

test('RFC 8445 §9.1.1.1: client-initiated ICE restart request (0x0B) relays authenticated connectionId to host and drops spoofs', async () => {
    await withServer(async (server) => {
        const { host, client, sessionToken, connectionId } = await establishOfferedAttempt(server);
        const impostor = await server.connectPeer('impostor');

        // Impostor or host sending 0x0B must be silently dropped
        impostor.send(buildIceRestartRequest(sessionToken));
        host.send(buildIceRestartRequest(sessionToken));
        await host.expectSilence();
        await client.expectSilence();

        // Authenticated client requesting ICE restart relays stamped connectionId to host
        client.send(buildIceRestartRequest(sessionToken));
        const relayed = parseIceRestartRequestToHost(await host.next());
        assert.equal(relayed.opcode, OP_REQUEST_ICE_RESTART);
        assert.equal(relayed.connectionId, connectionId);
    });
});

test('RFC 8838 §10.2: diagnostics summarizeCandidate parses JSON trickle envelopes with sdpMid and sdpMLineIndex', () => {
    const envelope = Buffer.from(JSON.stringify({
        candidate: 'candidate:1 1 udp 1686052863 203.0.113.10 50000 typ srflx raddr 0.0.0.0 rport 0 ufrag abcd',
        sdpMid: 'data',
        sdpMLineIndex: 1,
    }));
    const summary = summarizeCandidate(envelope);
    assert.equal(summary.endOfCandidates, false);
    assert.equal(summary.type, 'srflx');
    assert.equal(summary.protocol, 'udp');
    assert.equal(summary.family, 'ipv4');
    assert.equal(summary.port, 50000);
    assert.equal(summary.sdpMid, 'data');
    assert.equal(summary.sdpMLineIndex, 1);
});

test('RFC 8445 / Nginx keepalive: /Signal location configures proxy_read_timeout > 120s so mid-match sessions are not dropped', () => {
    const nginxConfPath = path.join(__dirname, '..', '..', 'infra', 'nginx', 'einark.duckdns.org.conf');
    const conf = fs.readFileSync(nginxConfPath, 'utf-8');
    const signalBlock = conf.match(/location\s+\/Signal\s*\{([\s\S]*?)\}/);
    assert.ok(signalBlock, 'Could not locate location /Signal block in Nginx config');
    const timeoutMatch = signalBlock[1].match(/proxy_read_timeout\s+(\d+)s\s*;/);
    assert.ok(timeoutMatch, 'location /Signal must explicitly set proxy_read_timeout (Nginx default 60s races SignalServer 60s ping)');
    assert.ok(parseInt(timeoutMatch[1], 10) > 120, `proxy_read_timeout (${timeoutMatch[1]}s) must exceed SignalServer IdleTimeout (120s)`);
});
