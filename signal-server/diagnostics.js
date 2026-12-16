'use strict';

// Lightweight, in-memory signaling trace builder for signal-server.
// Performs zero disk I/O and forwards traces fire-and-forget to telemetry-server
// over Docker's internal network. Any collector failure is silently ignored so
// telemetry can never slow down or break WebRTC signaling.

const DEFAULT_MAX_TRACES = 200;
const MAX_EVENTS_PER_TRACE = 100;
const DEFAULT_FLUSH_DEBOUNCE_MS = 500;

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

    let line = candidateBuffer.toString('utf-8').trim();
    if (line.length === 0) {
        return { endOfCandidates: true };
    }

    // RFC 8838 §10.2: support JSON trickle envelopes `{ candidate, sdpMid, sdpMLineIndex }`
    // alongside legacy raw candidate strings.
    let sdpMid = undefined;
    let sdpMLineIndex = undefined;
    if (line.startsWith('{')) {
        try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed.candidate === 'string') {
                line = parsed.candidate.trim();
                if (typeof parsed.sdpMid === 'string') sdpMid = parsed.sdpMid;
                if (typeof parsed.sdpMLineIndex === 'number') sdpMLineIndex = parsed.sdpMLineIndex;
            }
        } catch {
            // Fall through to raw-line parsing
        }
    }

    if (line.length === 0) {
        const res = { endOfCandidates: true };
        if (sdpMid !== undefined) res.sdpMid = sdpMid;
        if (sdpMLineIndex !== undefined) res.sdpMLineIndex = sdpMLineIndex;
        return res;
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

    const summary = {
        endOfCandidates: false,
        type,
        protocol,
        family,
        port: Number.isFinite(portNum) ? portNum : null,
    };
    if (sdpMid !== undefined) summary.sdpMid = sdpMid;
    if (sdpMLineIndex !== undefined) summary.sdpMLineIndex = sdpMLineIndex;
    return summary;
}

function createTraceForwarder({
    telemetryTraceUrl = null,
    serverVersion = process.env.SIGNAL_GIT_SHA || 'dev',
    maxTraces = DEFAULT_MAX_TRACES,
    flushDebounceMs = DEFAULT_FLUSH_DEBOUNCE_MS,
} = {}) {
    const traces = new Map();
    const timers = new Map();

    function postTrace(trace) {
        if (!telemetryTraceUrl) return;
        const body = JSON.stringify({
            sessionToken: trace.sessionToken,
            roomCode: trace.roomCode,
            connectionId: trace.connectionId,
            serverVersion,
            startedAt: trace.startedAt,
            startedAtMs: trace.createdAt,
            events: trace.events,
        });

        fetch(telemetryTraceUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            signal: AbortSignal.timeout(2000),
        }).catch(() => {
            // Best-effort only: telemetry outages must never affect signaling.
        });
    }

    function scheduleFlush(token) {
        if (!telemetryTraceUrl || timers.has(token)) return;
        const timer = setTimeout(() => {
            timers.delete(token);
            const trace = traces.get(token);
            if (trace) postTrace(trace);
        }, flushDebounceMs);
        if (typeof timer.unref === 'function') timer.unref();
        timers.set(token, timer);
    }

    function cancelTimer(token) {
        const timer = timers.get(token);
        if (timer) {
            clearTimeout(timer);
            timers.delete(token);
        }
    }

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
        };

        traces.set(token, trace);
        while (traces.size > maxTraces) {
            const oldestKey = traces.keys().next().value;
            cancelTimer(oldestKey);
            traces.delete(oldestKey);
        }

        scheduleFlush(token);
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

        scheduleFlush(token);
    }

    function finishTrace(token, reason) {
        const trace = traces.get(token);
        if (!trace) return;

        if (trace.events.length < MAX_EVENTS_PER_TRACE) {
            trace.events.push({
                t: Date.now() - trace.createdAt,
                event: 'session_swept',
                reason,
            });
        }

        cancelTimer(token);
        postTrace(trace);
        traces.delete(token);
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
        finishTrace,
        getTrace,
        size,
    };
}

module.exports = {
    createTraceForwarder,
    extractOfferAnswerSummary,
    summarizeCandidate,
};
