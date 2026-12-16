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

// Once a session concludes (answer relayed + both peers finished gathering), keep it
// routable for the lifetime of the match so the host can trigger an RFC 8445 §9.1.1.1
// ICE restart at any time until either peer disconnects. Setting SESSION_CONCLUDED_GRACE_MS
// explicitly (e.g. in tests) caps the post-conclude lifetime to that grace window.
const SESSION_CONCLUDED_GRACE_MS = process.env.SESSION_CONCLUDED_GRACE_MS !== undefined
    ? Math.max(0, parseInt(process.env.SESSION_CONCLUDED_GRACE_MS, 10) || 0)
    : null;

// RFC 8827 / RFC 6455 §10.2: validate browser Origin headers on WebSocket upgrade to prevent
// Cross-Site WebSocket Hijacking (CSWSH). Non-browser native clients omit Origin and are allowed.
const DEFAULT_ALLOWED_ORIGINS = [
    'https://einarklarlund.github.io',
    'http://localhost:*',
    'http://127.0.0.1:*',
    'http://[::1]:*',
];
const ALLOWED_ORIGIN_RULES = (
    process.env.ALLOWED_ORIGINS !== undefined
        ? process.env.ALLOWED_ORIGINS.split(',')
        : DEFAULT_ALLOWED_ORIGINS
).map((entry) => entry.trim().toLowerCase()).filter(Boolean);

function isOriginAllowed(origin) {
    if (!origin) return true; // Non-browser clients (Unity Standalone / Node) do not send Origin
    const normalized = origin.trim().toLowerCase();
    for (const rule of ALLOWED_ORIGIN_RULES) {
        if (rule === '*') return true;
        if (rule.endsWith(':*')) {
            const prefix = rule.slice(0, -1); // e.g. "http://127.0.0.1:"
            if (normalized.startsWith(prefix) && /^\d+$/.test(normalized.slice(prefix.length))) {
                return true;
            }
            // Also allow default port omitted (e.g. http://localhost matches http://localhost:*)
            if (normalized === rule.slice(0, -2)) {
                return true;
            }
        } else if (normalized === rule) {
            return true;
        }
    }
    return false;
}

// RFC 8826 §4.1: protect hosts from ICE/DTLS peer-connection exhaustion via join floods.
const MAX_PENDING_SESSIONS_PER_HOST = Math.max(1, parseInt(process.env.MAX_PENDING_SESSIONS_PER_HOST, 10) || 16);
const MAX_JOIN_ATTEMPTS_PER_WINDOW = Math.max(1, parseInt(process.env.MAX_JOIN_ATTEMPTS_PER_WINDOW, 10) || 20);
const JOIN_RATE_WINDOW_MS = Math.max(100, parseInt(process.env.JOIN_RATE_WINDOW_MS, 10) || 10_000);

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
// 0x0A is retired (formerly over-WebSocket diagnostics before HTTPS telemetry). Do not reuse.
const requestIceRestart = 0x0b; //client->server->host RFC 8445 §9.1.1.1 ICE restart request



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

        const origin = req.getHeader('origin');
        if (!isOriginAllowed(origin)) {
            console.warn(`Rejected WebSocket upgrade from disallowed Origin: ${origin}`);
            res.writeStatus('403 Forbidden')
                .writeHeader('content-type', 'text/plain; charset=utf-8')
                .end('Forbidden origin');
            return;
        }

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
        ws.joinAttemptTimestamps = [];

        if (IdleTimeout > 0) {
            ws.pingInterval = setInterval(() => {
                sendData(ws, pingBuffer);
            }, Math.floor((IdleTimeout * 1000) / 3));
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
                    const hostSocket = rooms[joinRoom_RoomID];
                    const now = Date.now();
                    ws.joinAttemptTimestamps = ws.joinAttemptTimestamps.filter((ts) => now - ts < JOIN_RATE_WINDOW_MS);

                    let pendingForHost = 0;
                    for (const existingToken of Object.keys(sessions)) {
                        const existing = sessions[existingToken];
                        if (!existing.established && existing.hostPlayerID === hostSocket.playerID) {
                            pendingForHost++;
                        }
                    }

                    if (ws.joinAttemptTimestamps.length >= MAX_JOIN_ATTEMPTS_PER_WINDOW
                        || pendingForHost >= MAX_PENDING_SESSIONS_PER_HOST) {
                        console.warn(
                            `Rate-limited/capped join attempt to room ${joinRoom_RoomID} from client ${ws.playerID} `
                            + `(recent=${ws.joinAttemptTimestamps.length}, pendingForHost=${pendingForHost}).`
                        );
                        responseBuffer = Buffer.alloc(2);
                        responseBuffer[0] = joinRoomCallback;
                        responseBuffer[1] = 0;
                        sendData(ws, responseBuffer);
                        break;
                    }
                    ws.joinAttemptTimestamps.push(now);

                    // MISSING - cleanup any room the rooms that the client was already
                    // hosting and reset hostRoomID ONLY IF not connecting to its own room

                    // Mint the signaling session for this attempt. The host assigns
                    // the connection ID later, at offer time.
                    const joinRoom_SessionToken = mintSession(
                        hostSocket.playerID,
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

                    sendData(playerID[hostSocket.playerID], notifyBuffer);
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
                // A subsequent offer on the same session is an ICE restart / renegotiation:
                // cancel any concluded-grace sweep timer and open a fresh answer + gathering round.
                if (sendOffer_session.concludedTimer) {
                    clearTimeout(sendOffer_session.concludedTimer);
                    sendOffer_session.concludedTimer = null;
                }
                sendOffer_session.connectionId = sendOffer_targetPlayerConnectionID;
                sendOffer_session.offerCount += 1;
                sendOffer_session.answerRelayed = false;
                sendOffer_session.hostDoneGathering = false;
                sendOffer_session.clientDoneGathering = false;
                sendOffer_session.createdAt = Date.now();

                responseBuffer = Buffer.alloc(1 + 4 + sendOffer_remainingData.length);
                responseBuffer[0] = receivedOfferFromHost;
                responseBuffer.writeInt32LE(ws.playerID, 1);
                sendOffer_remainingData.copy(responseBuffer, 5);

                sendData(playerID[sendOffer_session.clientPlayerID], responseBuffer);
                diagStore.recordEvent(sendOffer_token, 'offer_relayed', {
                    connectionId: sendOffer_targetPlayerConnectionID,
                    renegotiation: sendOffer_session.offerCount > 1,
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
                sweepIfConcluded(sendAnswer_token, sendAnswer_session);

                break;

            case trickleToClient: // A host's candidate, bound for its session's client
                relayCandidate(ws, messageData, trickleToClient);
                break;

            case trickleToHost: // A client's candidate, bound for its session's host
                relayCandidate(ws, messageData, trickleToHost);
                break;

            case requestIceRestart: { // Client requests host-initiated RFC 8445 §9.1.1.1 ICE restart
                const restartToken = readLengthPrefixed(messageData, 1).value;
                const restartSession = sessions[restartToken];
                if (!restartSession) {
                    diagStore.recordEvent(restartToken, 'ice_restart_request_dropped', { reason: 'no_live_session', senderPlayerID: ws.playerID });
                    console.log(`ICE restart request named no live session (token ${restartToken}) - dropped.`);
                    break;
                }
                if (ws.playerID !== restartSession.clientPlayerID) {
                    diagStore.recordEvent(restartToken, 'ice_restart_request_dropped', { reason: 'not_client', senderPlayerID: ws.playerID });
                    console.log(`ICE restart request into session ${restartToken} from player ${ws.playerID}, not its client - dropped.`);
                    break;
                }
                if (restartSession.connectionId === undefined) {
                    diagStore.recordEvent(restartToken, 'ice_restart_request_dropped', { reason: 'no_connection_id', senderPlayerID: ws.playerID });
                    console.log(`ICE restart request into session ${restartToken} carries no connection id yet - dropped.`);
                    break;
                }

                const restartNotify = Buffer.alloc(1 + 4);
                restartNotify[0] = requestIceRestart;
                restartNotify.writeInt32LE(restartSession.connectionId, 1);
                sendData(playerID[restartSession.hostPlayerID], restartNotify);
                diagStore.recordEvent(restartToken, 'client_ice_restart_requested', {
                    connectionId: restartSession.connectionId,
                });
                break;
            }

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
    // If this client previously finished a match with this host on the same WebSocket
    // and is now starting a fresh join attempt, retire the old established session.
    for (const existingToken of Object.keys(sessions)) {
        const existing = sessions[existingToken];
        if (existing.established
            && existing.hostPlayerID === hostPlayerID
            && existing.clientPlayerID === clientPlayerID) {
            sweepSession(existingToken, 'superseded by new join attempt');
        }
    }

    const token = generateSessionToken();

    sessions[token] = {
        hostPlayerID: hostPlayerID,
        clientPlayerID: clientPlayerID,
        connectionId: undefined, // the host assigns it, at offer time
        createdAt: Date.now(),
        offerCount: 0,
        established: false,
        answerRelayed: false,
        hostDoneGathering: false,
        clientDoneGathering: false,
        concludedTimer: null,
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
    if (session.concludedTimer) {
        clearTimeout(session.concludedTimer);
        session.concludedTimer = null;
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
        const session = sessions[token];
        // Established match sessions stay routable until a peer disconnects so mid-match
        // RFC 8445 ICE restarts succeed; only unconcluded abandoned attempts time out here.
        if (!session.established && session.createdAt <= expiredBefore) {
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
        directionLabel: 'host->client',
    },
    [trickleToHost]: {
        label: 'client',
        sender: 'clientPlayerID',
        recipient: 'hostPlayerID',
        doneGathering: 'clientDoneGathering',
        directionLabel: 'client->host',
    },
};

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
 * The candidate bytes are relayed verbatim immediately (RFC 8838 Trickle ICE).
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
    if (candidateData.length === 0) {
        session[role.doneGathering] = true;
    }

    sendData(playerID[session[role.recipient]], responseBuffer);
    diagStore.recordEvent(token, 'candidate_relayed', {
        direction: directionLabel,
        ...summary,
    });
    sweepIfConcluded(token, session);
}

/**
 * Once the answer is relayed and both peers have sent end-of-candidates, schedule
 * sweeping the session after SESSION_CONCLUDED_GRACE_MS. The grace window keeps
 * the session token routable if the host triggers an RFC 8445 ICE restart; a
 * renegotiation offer cancels the timer and resets the round flags.
 */
function sweepIfConcluded(token, session) {
    if (!session.answerRelayed || !session.hostDoneGathering || !session.clientDoneGathering) {
        return;
    }

    session.established = true;

    if (SESSION_CONCLUDED_GRACE_MS === null) {
        return;
    }

    if (SESSION_CONCLUDED_GRACE_MS <= 0) {
        sweepSession(token, 'answer relayed and both peers finished gathering');
        return;
    }

    if (session.concludedTimer) return;
    session.concludedTimer = setTimeout(() => {
        session.concludedTimer = null;
        if (!sessions[token]) return;
        sweepSession(token, 'answer relayed and both peers finished gathering');
    }, SESSION_CONCLUDED_GRACE_MS);
    if (typeof session.concludedTimer.unref === 'function') {
        session.concludedTimer.unref();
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