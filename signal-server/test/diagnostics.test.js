'use strict';

const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createTraceForwarder,
    extractOfferAnswerSummary,
    summarizeCandidate,
} = require('../diagnostics');
const {
    OP,
    withServer,
    buildAnswer,
    buildTrickle,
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

test('trace forwarder evicts oldest in-memory traces once maxTraces is exceeded', () => {
    const forwarder = createTraceForwarder({ maxTraces: 2 });
    forwarder.startTrace('tok-1', { roomCode: 'AAAAA', hostPlayerID: 1, clientPlayerID: 2 });
    forwarder.startTrace('tok-2', { roomCode: 'BBBBB', hostPlayerID: 1, clientPlayerID: 3 });
    forwarder.startTrace('tok-3', { roomCode: 'CCCCC', hostPlayerID: 1, clientPlayerID: 4 });

    assert.equal(forwarder.size(), 2);
    assert.equal(forwarder.getTrace('tok-1'), null);
    assert.equal(forwarder.getTrace('tok-2').roomCode, 'BBBBB');
    assert.equal(forwarder.getTrace('tok-3').roomCode, 'CCCCC');
});

test('signal-server forwards session traces fire-and-forget to TELEMETRY_TRACE_URL', async () => {
    const received = [];
    const collector = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            received.push(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
            res.writeHead(202).end();
        });
    });

    await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const { port } = collector.address();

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
            client.send(buildTrickle(OP.trickleToHost, sessionToken, ''));
            await host.next();

            await delay(150);

            assert.ok(received.length >= 1, 'collector should receive forwarded trace');
            const latest = received[received.length - 1];
            assert.equal(latest.sessionToken, sessionToken);
            assert.equal(latest.roomCode, roomCode);
            assert.ok(latest.events.some((e) => e.event === 'answer_relayed' && e.ufrag === 'm49e'));
            assert.ok(latest.events.some((e) => e.event === 'candidate_relayed' && e.family === 'ipv4' && e.port === 60970));
            assert.ok(latest.events.some((e) => e.event === 'session_swept'));
        }, { env: { TELEMETRY_TRACE_URL: `http://127.0.0.1:${port}/internal/signal-trace`, TELEMETRY_FLUSH_MS: '50', SESSION_CONCLUDED_GRACE_MS: '50' } });
    } finally {
        await new Promise((resolve) => collector.close(resolve));
    }
});

test('signal-server keeps relaying normally even when TELEMETRY_TRACE_URL is unreachable', async () => {
    await withServer(async (server) => {
        const { host, client, sessionToken } = await establishOfferedAttempt(server);
        client.send(buildTrickle(OP.trickleToHost, sessionToken, 'candidate:ok'));
        const msg = await host.next();
        assert.equal(msg.toString('utf-8', 5), 'candidate:ok');
    }, { env: { TELEMETRY_TRACE_URL: 'http://127.0.0.1:1/internal/signal-trace', TELEMETRY_FLUSH_MS: '10' } });
});
