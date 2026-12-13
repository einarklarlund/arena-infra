'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createDiagnosticsStore,
    extractOfferAnswerSummary,
    summarizeCandidate,
} = require('../diagnostics');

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
