'use strict';

// Lightweight, bounded per-session signaling trace store.
// Holds recent signaling attempts in memory past session sweep so that when a peer
// later reports a WebRTC failure (15-40s after gathering finished), the server-side
// relay timeline is still available to correlate with host and client reports.

const DEFAULT_MAX_TRACES = 200;
const MAX_EVENTS_PER_TRACE = 100;

function extractOfferAnswerSummary(payloadBuffer) {
    if (!Buffer.isBuffer(payloadBuffer) || payloadBuffer.length === 0) {
        return { ufrag: null, bytes: 0 };
    }
    const text = payloadBuffer.toString('utf-8');
    const ufragMatch = text.match(/a=ice-ufrag:([^\r\n]+)/);
    return {
        ufrag: ufragMatch ? ufragMatch[1].trim() : null,
        bytes: payloadBuffer.length,
    };
}

function summarizeCandidate(candidateBuffer) {
    if (!Buffer.isBuffer(candidateBuffer) || candidateBuffer.length === 0) {
        return { endOfCandidates: true };
    }

    const line = candidateBuffer.toString('utf-8').trim();
    if (line.length === 0) {
        return { endOfCandidates: true };
    }

    // RFC 5245 / 8445: candidate:<foundation> <component> <protocol> <priority> <addr> <port> typ <type> ...
    const parts = line.split(/\s+/);
    const protocol = parts[2] ? parts[2].toLowerCase() : null;
    const address = parts[4] || null;
    const portNum = parts[5] ? Number(parts[5]) : NaN;
    const typIndex = parts.indexOf('typ');
    const type = typIndex >= 0 && parts[typIndex + 1] ? parts[typIndex + 1] : null;

    let family = null;
    if (address) {
        if (address.endsWith('.local')) family = 'mdns';
        else if (address.includes(':')) family = 'ipv6';
        else if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) family = 'ipv4';
        else family = 'other';
    }

    return {
        endOfCandidates: false,
        type,
        protocol,
        family,
        port: Number.isFinite(portNum) ? portNum : null,
    };
}

function createDiagnosticsStore({ maxTraces = DEFAULT_MAX_TRACES } = {}) {
    const traces = new Map();

    function startTrace(token, { roomCode = null, hostPlayerID, clientPlayerID }) {
        const now = Date.now();
        const trace = {
            sessionToken: token,
            roomCode,
            hostPlayerID,
            clientPlayerID,
            connectionId: null,
            createdAt: now,
            startedAt: new Date(now).toISOString(),
            events: [{ t: 0, event: 'session_minted', roomCode }],
            hostReport: null,
            clientReport: null,
        };

        traces.set(token, trace);
        while (traces.size > maxTraces) {
            const oldestKey = traces.keys().next().value;
            traces.delete(oldestKey);
        }

        return trace;
    }

    function recordEvent(token, event, details = {}) {
        const trace = traces.get(token);
        if (!trace) return;
        if (trace.events.length >= MAX_EVENTS_PER_TRACE) return;

        if (details.connectionId !== undefined && trace.connectionId === null) {
            trace.connectionId = details.connectionId;
        }

        trace.events.push({
            t: Date.now() - trace.createdAt,
            event,
            ...details,
        });
    }

    function getTrace(token) {
        return traces.get(token) || null;
    }

    function size() {
        return traces.size;
    }

    return {
        startTrace,
        recordEvent,
        getTrace,
        size,
    };
}

module.exports = {
    createDiagnosticsStore,
    extractOfferAnswerSummary,
    summarizeCandidate,
};
