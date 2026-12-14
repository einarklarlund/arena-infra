const uWS = require('uWebSockets.js');
const crypto = require('crypto');
const {
    createTraceForwarder,
    extractOfferAnswerSummary,
    summarizeCandidate,
} = require('./diagnostics');

const Redis = require('ioredis');
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const redis = new Redis(redisUrl);

// Overridable so a test harness can run an isolated instance alongside a
// developer's own, consistent with REDIS_URL / ENABLE_CORS.
const listenPort = parseInt(process.env.SIGNAL_PORT, 10) || 9001;

// Hold srflx candidates until the answer is relayed and both peers have gathered
// at least one srflx (or finished gathering), then release both directions together
// so both NATs punch simultaneously instead of letting the client poison the host's NAT.
const syncSrflxRelease = process.env.SYNC_SRFLX_RELEASE !== 'false';
const srflxHoldMaxMs = Math.max(50, parseInt(process.env.SRFLX_HOLD_MAX_MS, 10) || 1000);
const srflxClientDelayMs = Math.max(0, parseInt(process.env.SRFLX_CLIENT_DELAY_MS, 10) || 0);

redis.on('error', (err) => {
    console.warn('[ioredis] Waiting for Redis connection...', err.message);
});

redis.on('connect', () => {
    console.log('[ioredis] Connected to Redis successfully!');
});

//TODO - Use buffer instead of reallocating, similar to jslib variant

let currentID = 1;
function generateID() {
    const id = currentID;
    currentID = (currentID + 1) & 0x7FFFFFFF;
    return id;
}

const playerID = {}; //uniqueID - player

const rooms = {}; //room key - host ws

// Signaling sessions - see the CONTEXT.md glossary.
const sessions = {}; //session token - { hostPlayerID, clientPlayerID, connectionId, createdAt, answerRelayed, hostDoneGathering, clientDoneGathering }

const diagStore = createTraceForwarder({
    telemetryTraceUrl: process.env.TELEMETRY_TRACE_URL || null,
    maxTraces: parseInt(process.env.DIAG_MAX_TRACES, 10) || 200,
    flushDebounceMs: parseInt(process.env.TELEMETRY_FLUSH_MS, 10) || 500,
});

const createRoom = 0x01; //responded to directly with the room code
const attemptToJoinRoom = 0x02; //responded to directly if join code is valid and if host has been notified
const joinRoomCallback = 0x03; //this is the callback for the client who initiated the attempt
const receivedOfferFromHost = 0x04; //may contain error details if not allowed!
const receivedAnswerFromClient = 0x05; //client has received the offer, has started to join, and is sending answer
// 0x06 is retired - it was the never-implemented trickleICE scaffold. Do not reuse the byte.
const ping = 0x07; //simple manual ping
const trickleToClient = 0x08; //host's candidate for the client of the named session
const trickleToHost = 0x09; //client's candidate for the host of the named session



IdleTimeout = 120;
const pingBuffer = Buffer.alloc(1);
pingBuffer[0] = ping;


const app = uWS.App().get('/health', (res) => {
    res.writeStatus('200 OK')
        .writeHeader('content-type', 'application/json')
        .end('{"status":"ok"}');
}).ws('/Signal', {

    idleTimeout: IdleTimeout,
    sendPingsAutomatically: false,

    upgrade: (res, req, context) => {
        res.onAborted(() => {
            console.log('Upgrade aborted');
        });

        res.upgrade(
            { ip: res.getRemoteAddressAsText() },
            req.getHeader('sec-websocket-key'),
            req.getHeader('sec-websocket-protocol'),
            req.getHeader('sec-websocket-extensions'),
            context
        )

    },


    open: (ws) => {
        const newID = generateID();
        playerID[newID] = ws;
        ws.playerID = newID;
        ws.hostRoomID = -1;
        ws.backpressureQueue = [];

        if (IdleTimeout > 0) {
            ws.pingInterval = setInterval(() => {
                sendData(ws, pingBuffer);
            }, (IdleTimeout * 1000) / 2);
        }

        console.log(`Client ${newID} opened connection.`)
    },

    // Called when a message is received
    message: (ws, message, isBinary) => {
        const messageData = Buffer.from(message);
        const messageType = messageData[0];

        let responseBuffer;

        switch (messageType) {
            case createRoom: // A client wants to host a room
                // Clean up any rooms that the client was already hosting
                if(ws.hostRoomID != -1){
                    delete rooms[ws.hostRoomID];
                    removeRedisRoom(ws.hostRoomID);
                }

                // Create the room
                const roomID = generateUniqueKey();
                rooms[roomID] = ws;
                updateRedisRoom(roomID, ws.playerID);

                // Set host websocket information
                ws.hostRoomID = roomID;
                ws.redisHeartbeat = setInterval(() => {
                    updateRedisRoom(ws.hostRoomID, ws.playerID);
                }, 30000); // Heartbeat every 30 seconds

                // Respond to host with room ID
                responseBuffer = Buffer.concat([
                    Buffer.from([createRoom]),
                    lengthPrefixed(roomID),
                ]);

                sendData(ws, responseBuffer);

                break;

            case attemptToJoinRoom: // A client wants to join a room
                // Parse incoming room ID
                const joinRoom_RoomID = readLengthPrefixed(messageData, 1).value.toUpperCase();

                if (rooms.hasOwnProperty(joinRoom_RoomID)) {
                    // MISSING - cleanup any room the rooms that the client was already
                    // hosting and reset hostRoomID ONLY IF not connecting to its own room

                    // Mint the signaling session for this attempt. The host assigns
                    // the connection ID later, at offer time.
                    const joinRoom_SessionToken = mintSession(
                        rooms[joinRoom_RoomID].playerID,
                        ws.playerID,
                        joinRoom_RoomID
                    );
                    responseBuffer = Buffer.concat([
                        Buffer.from([joinRoomCallback, 1]),
                        lengthPrefixed(joinRoom_SessionToken),
                    ]);

                    const joinRoom_NotifyHeader = Buffer.alloc(1 + 4);
                    joinRoom_NotifyHeader[0] = attemptToJoinRoom;
                    joinRoom_NotifyHeader.writeInt32LE(ws.playerID, 1);

                    const notifyBuffer = Buffer.concat([
                        joinRoom_NotifyHeader,
                        lengthPrefixed(joinRoom_SessionToken),
                    ]);

                    sendData(playerID[rooms[joinRoom_RoomID].playerID], notifyBuffer);
                } else {
                    // Prepare failure response for connecting client
                    responseBuffer = Buffer.alloc(2);
                    responseBuffer[0] = joinRoomCallback;
                    responseBuffer[1] = 0;
                }

                // Notify client of success/failure
                sendData(ws, responseBuffer);

                break;

            case receivedOfferFromHost: // Signal server received offer from host
                const sendOffer_targetPlayerID = messageData.readInt32LE(1);

                const sendOffer_targetPlayerConnectionID = messageData.readInt32LE(5);

                // The host echoes the session token it was given at join-attempt
                const sendOffer_tokenField = readLengthPrefixed(messageData, 9);
                const sendOffer_token = sendOffer_tokenField.value;
                const sendOffer_remainingData = messageData.slice(sendOffer_tokenField.offset);

                const sendOffer_session = sessions[sendOffer_token];
                if (!sendOffer_session) {
                    diagStore.recordEvent(sendOffer_token, 'offer_dropped', { reason: 'no_live_session', senderPlayerID: ws.playerID });
                    console.log(`Offer named no live session (token ${sendOffer_token}) - dropped.`);
                    break;
                }
                // Sender identity is by socket, so the host cannot be impersonated.
                if (ws.playerID !== sendOffer_session.hostPlayerID) {
                    diagStore.recordEvent(sendOffer_token, 'offer_dropped', { reason: 'not_host', senderPlayerID: ws.playerID });
                    console.log(`Offer into session ${sendOffer_token} from player ${ws.playerID}, not its host - dropped.`);
                    break;
                }
                if (sendOffer_targetPlayerID !== sendOffer_session.clientPlayerID) {
                    diagStore.recordEvent(sendOffer_token, 'offer_dropped', { reason: 'wrong_target', senderPlayerID: ws.playerID });
                    console.log(`Offer into session ${sendOffer_token} targets player ${sendOffer_targetPlayerID}, not its client - dropped.`);
                    break;
                }

                // The session owns the connection ID from here on: it is what both
                // trickle directions stamp, so neither peer can spoof it.
                sendOffer_session.connectionId = sendOffer_targetPlayerConnectionID;

                responseBuffer = Buffer.alloc(1 + 4 + sendOffer_remainingData.length);
                responseBuffer[0] = receivedOfferFromHost;
                responseBuffer.writeInt32LE(ws.playerID, 1);
                sendOffer_remainingData.copy(responseBuffer, 5);

                sendData(playerID[sendOffer_session.clientPlayerID], responseBuffer);
                diagStore.recordEvent(sendOffer_token, 'offer_relayed', {
                    connectionId: sendOffer_targetPlayerConnectionID,
                    ...extractOfferAnswerSummary(sendOffer_remainingData),
                });

                break;

            case receivedAnswerFromClient: // Signal server received a client's answer
                const sendAnswer_targetPlayerID = messageData.readInt32LE(1);

                // The client echoes the session token it was given at join-attempt
                const sendAnswer_tokenField = readLengthPrefixed(messageData, 5);
                const sendAnswer_token = sendAnswer_tokenField.value;
                const sendAnswer_remainingData = messageData.slice(sendAnswer_tokenField.offset);

                const sendAnswer_session = sessions[sendAnswer_token];
                if (!sendAnswer_session) {
                    diagStore.recordEvent(sendAnswer_token, 'answer_dropped', { reason: 'no_live_session', senderPlayerID: ws.playerID });
                    console.log(`Answer named no live session (token ${sendAnswer_token}) - dropped.`);
                    break;
                }
                // Sender identity is by socket, so the client cannot be impersonated.
                if (ws.playerID !== sendAnswer_session.clientPlayerID) {
                    diagStore.recordEvent(sendAnswer_token, 'answer_dropped', { reason: 'not_client', senderPlayerID: ws.playerID });
                    console.log(`Answer into session ${sendAnswer_token} from player ${ws.playerID}, not its client - dropped.`);
                    break;
                }
                if (sendAnswer_targetPlayerID !== sendAnswer_session.hostPlayerID) {
                    diagStore.recordEvent(sendAnswer_token, 'answer_dropped', { reason: 'wrong_target', senderPlayerID: ws.playerID });
                    console.log(`Answer into session ${sendAnswer_token} targets player ${sendAnswer_targetPlayerID}, not its host - dropped.`);
                    break;
                }
                if (sendAnswer_session.connectionId === undefined) {
                    diagStore.recordEvent(sendAnswer_token, 'answer_dropped', { reason: 'no_connection_id', senderPlayerID: ws.playerID });
                    console.log(`Answer into session ${sendAnswer_token} carries no connection id yet - dropped.`);
                    break;
                }

                responseBuffer = Buffer.alloc(1 + 4 + sendAnswer_remainingData.length);

                responseBuffer[0] = receivedAnswerFromClient;
                responseBuffer.writeInt32LE(sendAnswer_session.connectionId, 1);
                sendAnswer_remainingData.copy(responseBuffer, 5);

                sendData(playerID[sendAnswer_session.hostPlayerID], responseBuffer);
                diagStore.recordEvent(sendAnswer_token, 'answer_relayed', {
                    connectionId: sendAnswer_session.connectionId,
                    ...extractOfferAnswerSummary(sendAnswer_remainingData),
                });

                sendAnswer_session.answerRelayed = true;
                tryReleaseSrflx(sendAnswer_token, sendAnswer_session);
                sweepIfConcluded(sendAnswer_token, sendAnswer_session);

                break;

            case trickleToClient: // A host's candidate, bound for its session's client
                relayCandidate(ws, messageData, trickleToClient);
                break;

            case trickleToHost: // A client's candidate, bound for its session's host
                relayCandidate(ws, messageData, trickleToHost);
                break;

            case ping:
                break;

            default:
                console.log('Unknown message type:', messageType);
    }},

    close: (ws, code, message) => {
        console.log("Client ["+ ws.playerID +"] closed connection.");

        delete playerID[ws.playerID];

        sweepSessionsOfPlayer(ws.playerID);

        if(ws.hostRoomID != -1){
            removeRedisRoom(ws.hostRoomID);
            clearInterval(ws.redisHeartbeat);
            delete rooms[ws.hostRoomID];
        }

        if (ws.pingInterval) {
            clearInterval(ws.pingInterval);
        }
    },

    drain: (ws) => {
        console.log("Drain event occurred. Resuming data transmission.");
        if (ws.backpressureQueue && ws.backpressureQueue.length > 0) {
            while (ws.getBufferedAmount() < BACKPRESSURE_THRESHOLD && ws.backpressureQueue.length > 0) {
                const bufferToSend = ws.backpressureQueue.shift();
                sendData(ws, bufferToSend);
            }
        }
    },

    dropped: (ws, message, isBinary) => {
        console.log("Message dropped:", message);
    },

    subscription: (ws, topic, newCount, oldCount) => {
        console.log("Subscription event:", topic, newCount, oldCount);
    }

}).listen(listenPort, (token) => {
    if (token) {
        console.log(`Server listening on port ${listenPort}`);
    } else {
        console.log(`Failed to listen on port ${listenPort}`);
        process.exit(1);
    }
});

// Every string this protocol frames - room code, session token - is one uint8 length byte
// followed by that many UTF-8 bytes. Never fixed width, never null terminated. The game's
// SessionToken helper and the test harness are the same pair one language over.

function lengthPrefixed(value) {
    const bytes = Buffer.from(value, 'utf-8');
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
}

/** The framed string at `offset`, plus the offset of whatever follows it. */
function readLengthPrefixed(buffer, offset) {
    const length = buffer[offset];
    return {
        value: buffer.toString('utf-8', offset + 1, offset + 1 + length),
        offset: offset + 1 + length,
    };
}

const BACKPRESSURE_THRESHOLD = 1024 * 1024; // 1MB

function sendData(ws, data) {
    if(ws){
        if (ws.getBufferedAmount() < BACKPRESSURE_THRESHOLD) {
            ws.send(data, true);
        } else {
            console.log('Backpressure detected, queueing data');

            ws.backpressureQueue.push(data);
        }
    }
}

function generateUniqueKey() {
    const allowedChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
    const generateKey = () => {
        let key = '';
        for (let i = 0; i < 5; i++) {
            key += allowedChars.charAt(Math.floor(Math.random() * allowedChars.length));
        }
        return key;
    };

    let key;
    do {
        key = generateKey();
    } while (rooms.hasOwnProperty(key));

    return key;
}

// 22 chars from a 62-char alphabet is ~131 bits. Far wider than the 5-char room
// code on purpose: a room-code collision is a UX annoyance a user retries past,
// a token collision silently crosses two peers' routing state.
const SESSION_TOKEN_LENGTH = 22;
const SESSION_TOKEN_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function generateSessionToken() {
    const generateToken = () => {
        let token = '';
        for (let i = 0; i < SESSION_TOKEN_LENGTH; i++) {
            token += SESSION_TOKEN_CHARS.charAt(crypto.randomInt(SESSION_TOKEN_CHARS.length));
        }
        return token;
    };

    let token;
    do {
        token = generateToken();
    } while (sessions.hasOwnProperty(token));

    return token;
}

/** Record one peer-connection attempt and return the token that names it. */
function mintSession(hostPlayerID, clientPlayerID, roomCode = null) {
    const token = generateSessionToken();

    sessions[token] = {
        hostPlayerID: hostPlayerID,
        clientPlayerID: clientPlayerID,
        connectionId: undefined, // the host assigns it, at offer time
        createdAt: Date.now(),
        answerRelayed: false,
        hostDoneGathering: false,
        clientDoneGathering: false,
        hostHasSrflx: false,
        clientHasSrflx: false,
        srflxReleased: !syncSrflxRelease,
        clientReleasePending: false,
        heldCandidates: {
            [trickleToClient]: [],
            [trickleToHost]: [],
        },
        srflxHoldTimer: null,
        srflxClientDelayTimer: null,
    };

    diagStore.startTrace(token, { roomCode, hostPlayerID, clientPlayerID });
    console.log(`Session ${token} minted for host ${hostPlayerID}, client ${clientPlayerID}. ${Object.keys(sessions).length} live.`);

    return token;
}

/**
 * Sweep at establish-or-fail - never merely because the answer
 * was relayed, since candidates keep flowing after it.
 */
function sweepSession(token, reason) {
    if (!sessions.hasOwnProperty(token)) return;

    const session = sessions[token];
    if (session.srflxHoldTimer) {
        clearTimeout(session.srflxHoldTimer);
        session.srflxHoldTimer = null;
    }
    if (session.srflxClientDelayTimer) {
        clearTimeout(session.srflxClientDelayTimer);
        session.srflxClientDelayTimer = null;
    }

    delete sessions[token];
    diagStore.finishTrace(token, reason);
    console.log(`Session ${token} swept (${reason}). ${Object.keys(sessions).length} live.`);
}

/** Either member socket going away ends the attempt. */
function sweepSessionsOfPlayer(departedPlayerID) {
    for (const token of Object.keys(sessions)) {
        const session = sessions[token];
        if (session.hostPlayerID === departedPlayerID || session.clientPlayerID === departedPlayerID) {
            sweepSession(token, `player ${departedPlayerID} disconnected`);
        }
    }
}

// Backstop against unbounded growth: a peer can mint a session per join attempt
// and then never signal again. Overridable so tests need not wait out the
// default, consistent with SIGNAL_PORT / REDIS_URL.
const SESSION_TTL_MS = parseInt(process.env.SESSION_TTL_MS, 10) || 5 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = Math.max(100, Math.floor(SESSION_TTL_MS / 4));

setInterval(() => {
    const expiredBefore = Date.now() - SESSION_TTL_MS;
    for (const token of Object.keys(sessions)) {
        if (sessions[token].createdAt <= expiredBefore) {
            sweepSession(token, 'expired');
        }
    }
}, SESSION_SWEEP_INTERVAL_MS);

/**
 * Who may send on each trickle opcode, who receives, and which half of the
 * session's gathering state it completes. One row per opcode so the pairing can
 * be checked at a glance rather than read across four branches - this is the
 * anti-spoof check, so that matters.
 */
const relayRoles = {
    [trickleToClient]: {
        label: 'host',
        sender: 'hostPlayerID',
        recipient: 'clientPlayerID',
        doneGathering: 'hostDoneGathering',
        hasSrflx: 'hostHasSrflx',
        directionLabel: 'host->client',
    },
    [trickleToHost]: {
        label: 'client',
        sender: 'clientPlayerID',
        recipient: 'hostPlayerID',
        doneGathering: 'clientDoneGathering',
        hasSrflx: 'clientHasSrflx',
        directionLabel: 'client->host',
    },
};

function sendRelayedCandidate(token, session, direction, responseBuffer, summary) {
    const role = relayRoles[direction];
    sendData(playerID[session[role.recipient]], responseBuffer);
    diagStore.recordEvent(token, 'candidate_relayed', {
        direction: role.directionLabel,
        ...summary,
    });
}

function flushHeldDirection(token, session, direction) {
    const queue = session.heldCandidates[direction];
    if (!queue || queue.length === 0) return 0;
    session.heldCandidates[direction] = [];
    for (const item of queue) {
        sendRelayedCandidate(token, session, direction, item.responseBuffer, item.summary);
    }
    return queue.length;
}

function releaseHeldSrflx(token, session, reason) {
    if (session.srflxReleased) return;
    session.srflxReleased = true;

    if (session.srflxHoldTimer) {
        clearTimeout(session.srflxHoldTimer);
        session.srflxHoldTimer = null;
    }

    const hostHeldCount = session.heldCandidates[trickleToClient].length;
    const clientHeldCount = session.heldCandidates[trickleToHost].length;
    if (hostHeldCount > 0 || clientHeldCount > 0) {
        diagStore.recordEvent(token, 'srflx_released', {
            reason,
            hostHeld: hostHeldCount,
            clientHeld: clientHeldCount,
            clientDelayMs: srflxClientDelayMs,
        });
    }

    // Release client->host immediately so the host can begin punching right after applying the answer.
    flushHeldDirection(token, session, trickleToHost);

    if (srflxClientDelayMs > 0 && hostHeldCount > 0) {
        session.clientReleasePending = true;
        session.srflxClientDelayTimer = setTimeout(() => {
            session.srflxClientDelayTimer = null;
            session.clientReleasePending = false;
            if (!sessions[token]) return;
            flushHeldDirection(token, session, trickleToClient);
            sweepIfConcluded(token, session);
        }, srflxClientDelayMs);
        if (typeof session.srflxClientDelayTimer.unref === 'function') {
            session.srflxClientDelayTimer.unref();
        }
        return;
    }

    flushHeldDirection(token, session, trickleToClient);
    sweepIfConcluded(token, session);
}

function tryReleaseSrflx(token, session) {
    if (session.srflxReleased) return;
    const hostReady = session.hostHasSrflx || session.hostDoneGathering;
    const clientReady = session.clientHasSrflx || session.clientDoneGathering;
    if (session.answerRelayed && hostReady && clientReady) {
        releaseHeldSrflx(token, session, 'synchronized');
    }
}

function armSrflxHoldTimer(token, session) {
    if (session.srflxHoldTimer || session.srflxReleased) return;
    session.srflxHoldTimer = setTimeout(() => {
        session.srflxHoldTimer = null;
        if (!sessions[token]) return;
        releaseHeldSrflx(token, session, 'timeout');
    }, srflxHoldMaxMs);
    if (typeof session.srflxHoldTimer.unref === 'function') {
        session.srflxHoldTimer.unref();
    }
}

/**
 * The message carries no target - the token alone selects the route - so the
 * membership check by socket is the only thing standing between a prober and
 * another pair's routing state. A rejected trickle is logged and dropped with
 * no response of any kind: answering would tell the sender the token is live.
 *
 * Loopback needs no special case. When a host joins its own room both roles are
 * the same socket, both checks pass for it, and the candidate routes back to
 * it - the opcode is what the game side uses to pick the local peer connection.
 *
 * The candidate bytes are relayed verbatim. When SYNC_SRFLX_RELEASE is enabled,
 * srflx candidates (and anything trailing them on the same direction, including
 * end-of-candidates) are briefly held until the answer is relayed and both peers
 * have gathered srflx (or finished gathering), then released together.
 */
function relayCandidate(ws, messageData, direction) {
    const role = relayRoles[direction];

    const tokenField = readLengthPrefixed(messageData, 1);
    const token = tokenField.value;
    const candidateData = messageData.slice(tokenField.offset);

    const directionLabel = role.directionLabel;
    const session = sessions[token];
    if (!session) {
        diagStore.recordEvent(token, 'candidate_dropped', { direction: directionLabel, reason: 'no_live_session', senderPlayerID: ws.playerID });
        console.log(`Trickle named no live session (token ${token}) - dropped.`);
        return;
    }

    if (ws.playerID !== session[role.sender]) {
        diagStore.recordEvent(token, 'candidate_dropped', { direction: directionLabel, reason: `not_${role.label}`, senderPlayerID: ws.playerID });
        console.log(`Trickle into session ${token} from player ${ws.playerID}, not its ${role.label} - dropped.`);
        return;
    }
    if (session.connectionId === undefined) {
        diagStore.recordEvent(token, 'candidate_dropped', { direction: directionLabel, reason: 'no_connection_id', senderPlayerID: ws.playerID });
        console.log(`Trickle into session ${token} carries no connection id yet - dropped.`);
        return;
    }

    const responseBuffer = Buffer.alloc(1 + 4 + candidateData.length);
    responseBuffer[0] = direction;
    responseBuffer.writeInt32LE(session.connectionId, 1);
    candidateData.copy(responseBuffer, 5);

    const summary = summarizeCandidate(candidateData);
    const isEnd = candidateData.length === 0;
    const isSrflx = !isEnd && summary.type === 'srflx';

    if (isSrflx) {
        session[role.hasSrflx] = true;
    }
    if (isEnd) {
        session[role.doneGathering] = true;
    }

    const holdOnDelayedClient = direction === trickleToClient && session.clientReleasePending;
    const holdForSync = !session.srflxReleased && (isSrflx || session.heldCandidates[direction].length > 0);

    if (holdOnDelayedClient || holdForSync) {
        session.heldCandidates[direction].push({ responseBuffer, summary });
        diagStore.recordEvent(token, 'candidate_held', {
            direction: directionLabel,
            ...summary,
        });
        if (holdForSync) {
            armSrflxHoldTimer(token, session);
            tryReleaseSrflx(token, session);
        }
        return;
    }

    sendRelayedCandidate(token, session, direction, responseBuffer, summary);
    tryReleaseSrflx(token, session);
    sweepIfConcluded(token, session);
}

/**
 * The relay's stand-in for establish-or-fail, which it cannot observe: nothing
 * more will be routed once the answer is through and both peers have sent
 * end-of-candidates (and no held candidates remain). Neither alone is enough.
 * End-of-candidates says only that a peer has no more candidates (RFC 8838 §13)
 * - not that the offer/answer exchange is done - and a peer's marker can reach
 * us ahead of its own answer.
 */
function sweepIfConcluded(token, session) {
    if (
        session.answerRelayed
        && session.hostDoneGathering
        && session.clientDoneGathering
        && !session.clientReleasePending
        && session.heldCandidates[trickleToClient].length === 0
        && session.heldCandidates[trickleToHost].length === 0
    ) {
        sweepSession(token, 'answer relayed and both peers finished gathering');
    }
}

async function updateRedisRoom(roomID, hostID) {
    const key = `room:${roomID}`;
    const roomMetadata = {
        id: roomID,
        hostID: hostID,
        lastSeen: Date.now(),
        // You can eventually pass player counts/map names here
    };

    // Set with a 60-second TTL. If no update happens, it expires.
    // Redis is discovery state only - no signaling logic reads it, so a
    // failure here must never take the relay down with it.
    try {
        await redis.set(key, JSON.stringify(roomMetadata), 'EX', 60);
    } catch (err) {
        console.warn('[ioredis] Could not mirror room', roomID, '-', err.message);
    }
}

async function removeRedisRoom(roomID) {
    try {
        await redis.del(`room:${roomID}`);
    } catch (err) {
        console.warn('[ioredis] Could not remove room', roomID, '-', err.message);
    }
}