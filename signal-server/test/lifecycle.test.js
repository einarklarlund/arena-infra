'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    OP,
    withServer,
    buildCreateRoom,
    buildAttemptToJoinRoom,
    buildOffer,
    buildAnswer,
    buildTrickle,
    parseCreateRoomResponse,
    parseJoinRoomCallback,
    parseOfferToClient,
    parseAnswerToHost,
    parseTrickle,
    establishJoinAttempt,
    establishOfferedAttempt,
    liveSessionCount,
} = require('./harness');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a full attempt run to completion sweeps after the concluded grace window', async () => {
    await withServer(async (server) => {
        const { host, client, sessionToken, hostPlayerID, connectionId } =
            await establishOfferedAttempt(server);

        client.send(buildAnswer(hostPlayerID, sessionToken, 'answer-sdp'));
        assert.equal(parseAnswerToHost(await host.next()).connectionId, connectionId);

        host.send(buildTrickle(OP.trickleToClient, sessionToken, 'candidate:host-1'));
        await client.next();
        client.send(buildTrickle(OP.trickleToHost, sessionToken, 'candidate:client-1'));
        await host.next();

        // Both peers signal end-of-candidates.
        host.send(buildTrickle(OP.trickleToClient, sessionToken, ''));
        assert.equal(parseTrickle(await client.next()).candidate, '');
        client.send(buildTrickle(OP.trickleToHost, sessionToken, ''));
        assert.equal(parseTrickle(await host.next()).candidate, '');

        await delay(150);
        assert.equal(liveSessionCount(server), 0);
    }, { env: { SESSION_CONCLUDED_GRACE_MS: '50' } });
});

test('a concluded session stays routable during the grace window for an ICE restart offer/answer/trickle round', async () => {
    await withServer(async (server) => {
        const { host, client, sessionToken, hostPlayerID, clientPlayerID, connectionId } =
            await establishOfferedAttempt(server);

        // Round 1 completes (answer + both end-of-candidates).
        client.send(buildAnswer(hostPlayerID, sessionToken, 'answer-sdp-1'));
        assert.equal(parseAnswerToHost(await host.next()).sdp, 'answer-sdp-1');
        host.send(buildTrickle(OP.trickleToClient, sessionToken, ''));
        await client.next();
        client.send(buildTrickle(OP.trickleToHost, sessionToken, ''));
        await host.next();

        // Still live during grace window.
        await delay(80);
        assert.equal(liveSessionCount(server), 1);

        // Round 2: host sends ICE restart offer on the same sessionToken + connectionId.
        host.send(buildOffer(clientPlayerID, connectionId, sessionToken, 'restart-offer-sdp'));
        const restartOffer = parseOfferToClient(await client.next());
        assert.equal(restartOffer.sdp, 'restart-offer-sdp');

        // Wait past the original grace deadline — re-offer must have cancelled the old sweep timer.
        await delay(250);
        assert.equal(liveSessionCount(server), 1);

        client.send(buildAnswer(hostPlayerID, sessionToken, 'restart-answer-sdp'));
        const restartAnswer = parseAnswerToHost(await host.next());
        assert.equal(restartAnswer.connectionId, connectionId);
        assert.equal(restartAnswer.sdp, 'restart-answer-sdp');

        host.send(buildTrickle(OP.trickleToClient, sessionToken, 'candidate:restart-host'));
        assert.equal(parseTrickle(await client.next()).candidate, 'candidate:restart-host');
        client.send(buildTrickle(OP.trickleToHost, sessionToken, 'candidate:restart-client'));
        assert.equal(parseTrickle(await host.next()).candidate, 'candidate:restart-client');

        // Round 2 finishes gathering -> sweeps after grace window.
        host.send(buildTrickle(OP.trickleToClient, sessionToken, ''));
        await client.next();
        client.send(buildTrickle(OP.trickleToHost, sessionToken, ''));
        await host.next();

        await delay(300);
        assert.equal(liveSessionCount(server), 0);
    }, { env: { SESSION_CONCLUDED_GRACE_MS: '200' } });
});

test('an established session stays routable past the abandoned TTL for a mid-match ICE restart until a peer disconnects', async () => {
    await withServer(async (server) => {
        const { host, client, sessionToken, hostPlayerID, clientPlayerID, connectionId } =
            await establishOfferedAttempt(server);

        // Initial match join concludes.
        client.send(buildAnswer(hostPlayerID, sessionToken, 'answer-sdp-1'));
        await host.next();
        host.send(buildTrickle(OP.trickleToClient, sessionToken, ''));
        await client.next();
        client.send(buildTrickle(OP.trickleToHost, sessionToken, ''));
        await host.next();

        // Wait longer than SESSION_TTL_MS (abandoned TTL) — peers are still connected in a match.
        await delay(650);
        assert.equal(liveSessionCount(server), 1, 'Active match session must remain routable for mid-match ICE restart');

        // Mid-match ICE restart succeeds on the same sessionToken.
        host.send(buildOffer(clientPlayerID, connectionId, sessionToken, 'mid-match-restart-offer'));
        assert.equal(parseOfferToClient(await client.next()).sdp, 'mid-match-restart-offer');
        client.send(buildAnswer(hostPlayerID, sessionToken, 'mid-match-restart-answer'));
        assert.equal(parseAnswerToHost(await host.next()).sdp, 'mid-match-restart-answer');

        // Once the client disconnects, the session is swept immediately.
        await client.closeAndSettle();
        assert.equal(liveSessionCount(server), 0);
    }, { env: { SESSION_TTL_MS: '400' } });
});

test('relaying the answer never sweeps the session - candidates still flow after it', async () => {
    await withServer(async (server) => {
        const { host, client, sessionToken, hostPlayerID } = await establishOfferedAttempt(server);

        client.send(buildAnswer(hostPlayerID, sessionToken, 'answer-sdp'));
        await host.next();

        await delay(100);
        assert.equal(liveSessionCount(server), 1);

        host.send(buildTrickle(OP.trickleToClient, sessionToken, 'candidate:after-answer'));
        assert.equal(parseTrickle(await client.next()).candidate, 'candidate:after-answer');
    });
});

test('end-of-candidates from one direction alone does not sweep the session', async () => {
    await withServer(async (server) => {
        const { host, client, sessionToken } = await establishOfferedAttempt(server);

        client.send(buildTrickle(OP.trickleToHost, sessionToken, ''));
        await host.next();

        await delay(100);
        assert.equal(liveSessionCount(server), 1);

        // The other direction is still routable.
        host.send(buildTrickle(OP.trickleToClient, sessionToken, 'candidate:host-late'));
        assert.equal(parseTrickle(await client.next()).candidate, 'candidate:host-late');
    });
});

test("both peers' end-of-candidates arriving ahead of the answer does not sweep the session", async () => {
    await withServer(async (server) => {
        const { host, client, sessionToken, hostPlayerID, connectionId } =
            await establishOfferedAttempt(server);

        // The race that dropped answers: the client's marker beats its own answer.
        host.send(buildTrickle(OP.trickleToClient, sessionToken, ''));
        await client.next();
        client.send(buildTrickle(OP.trickleToHost, sessionToken, ''));
        await host.next();

        await delay(100);
        assert.equal(liveSessionCount(server), 1);

        client.send(buildAnswer(hostPlayerID, sessionToken, 'answer-sdp'));
        assert.equal(parseAnswerToHost(await host.next()).connectionId, connectionId);

        // With the answer through, nothing is left to route.
        await delay(150);
        assert.equal(liveSessionCount(server), 0);
    }, { env: { SESSION_CONCLUDED_GRACE_MS: '50' } });
});

test("a session is swept when its client's socket closes", async () => {
    await withServer(async (server) => {
        const { client } = await establishOfferedAttempt(server);

        await client.closeAndSettle();

        assert.equal(liveSessionCount(server), 0);
    });
});

test("a session is swept when its host's socket closes", async () => {
    await withServer(async (server) => {
        const { host } = await establishOfferedAttempt(server);

        await host.closeAndSettle();

        assert.equal(liveSessionCount(server), 0);
    });
});

test('a host closing sweeps every session of every client attempting its room', async () => {
    await withServer(async (server) => {
        const host = await server.connectPeer('host');
        const first = await server.connectPeer('first');
        const second = await server.connectPeer('second');

        host.send(buildCreateRoom());
        const { roomCode } = parseCreateRoomResponse(await host.next());

        for (const client of [first, second]) {
            client.send(buildAttemptToJoinRoom(roomCode));
            await client.next();
            await host.next();
        }
        assert.equal(liveSessionCount(server), 2);

        await host.closeAndSettle();

        assert.equal(liveSessionCount(server), 0);
    });
});

test('abandoned attempts are TTL-swept, so repeated join attempts cannot grow the table', async () => {
    await withServer(async (server) => {
        const host = await server.connectPeer('host');
        const client = await server.connectPeer('client');

        host.send(buildCreateRoom());
        const { roomCode } = parseCreateRoomResponse(await host.next());

        // A client that mints sessions and then never signals again.
        for (let i = 0; i < 5; i++) {
            client.send(buildAttemptToJoinRoom(roomCode));
            assert.equal(parseJoinRoomCallback(await client.next()).ok, true);
            await host.next();
        }
        assert.equal(liveSessionCount(server), 5);

        await delay(1200);

        assert.equal(liveSessionCount(server), 0);
        // The sockets themselves are untouched - only the routing state expired.
        assert.equal(host.closed, false);
        assert.equal(client.closed, false);
    }, { env: { SESSION_TTL_MS: '400' } });
});

test('a live attempt started after an abandoned one still routes', async () => {
    await withServer(async (server) => {
        await establishJoinAttempt(server);
        await delay(1200);
        assert.equal(liveSessionCount(server), 0);

        const { host, client, sessionToken } = await establishOfferedAttempt(server);
        client.send(buildTrickle(OP.trickleToHost, sessionToken, 'candidate:fresh'));

        assert.equal(parseTrickle(await host.next()).candidate, 'candidate:fresh');
    }, { env: { SESSION_TTL_MS: '400' } });
});

test('GET /health returns 200 ok', async () => {
    await withServer(async (server) => {
        const res = await fetch(`http://127.0.0.1:${server.port}/health`);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { status: 'ok' });
    });
});
