'use strict';

// Lightweight, bounded per-session signaling trace and peer diagnostic report store.
// Holds recent signaling attempts in memory past session sweep so that when a peer
// later reports a WebRTC failure (15-40s after gathering finished), the server-side
// relay timeline is still available to correlate with host and client reports, and
// writes combined 3-sided JSON bundles to a strictly capped rolling directory.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_TRACES = 200;
const DEFAULT_MAX_FILES = 50;
const MAX_EVENTS_PER_TRACE = 100;
const MAX_REPORT_BYTES = 48 * 1024;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;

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

function createDiagnosticsStore({
    maxTraces = DEFAULT_MAX_TRACES,
    diagDir = null,
    maxFiles = DEFAULT_MAX_FILES,
} = {}) {
    const traces = new Map();

    if (diagDir) {
        fs.mkdirSync(diagDir, { recursive: true });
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
            updatedAt: new Date(now).toISOString(),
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

        trace.updatedAt = new Date().toISOString();
        trace.events.push({
            t: Date.now() - trace.createdAt,
            event,
            ...details,
        });
    }

    function persistBundle(trace) {
        if (!diagDir || !SAFE_TOKEN_RE.test(trace.sessionToken)) return;

        try {
            fs.mkdirSync(diagDir, { recursive: true });
            const targetPath = path.join(diagDir, `${trace.sessionToken}.json`);
            const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpPath, JSON.stringify(trace, null, 2), 'utf-8');
            fs.renameSync(tmpPath, targetPath);

            pruneOldFiles();
        } catch (err) {
            console.warn('[diag] Failed to persist diagnostic bundle:', err.message);
        }
    }

    function pruneOldFiles() {
        if (!diagDir || maxFiles <= 0) return;

        const entries = fs.readdirSync(diagDir)
            .filter((name) => name.endsWith('.json'))
            .map((name) => {
                const fullPath = path.join(diagDir, name);
                try {
                    const stat = fs.statSync(fullPath);
                    return { fullPath, mtimeMs: stat.mtimeMs };
                } catch {
                    return null;
                }
            })
            .filter(Boolean);

        if (entries.length <= maxFiles) return;

        entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const toDelete = entries.slice(0, entries.length - maxFiles);
        for (const item of toDelete) {
            try {
                fs.unlinkSync(item.fullPath);
            } catch {
                // Ignore races if already removed.
            }
        }
    }

    /**
     * Attach a JSON diagnostic report submitted by a peer over opcode 0x0A.
     * Authenticated strictly by socket playerID against the session trace.
     */
    function attachPeerReport(token, senderPlayerID, rawPayloadBuffer) {
        if (!Buffer.isBuffer(rawPayloadBuffer) || rawPayloadBuffer.length === 0) {
            return { ok: false, reason: 'empty_payload' };
        }
        if (rawPayloadBuffer.length > MAX_REPORT_BYTES) {
            return { ok: false, reason: 'payload_too_large' };
        }

        const trace = traces.get(token);
        if (!trace) {
            return { ok: false, reason: 'unknown_session' };
        }

        const isHost = senderPlayerID === trace.hostPlayerID;
        const isClient = senderPlayerID === trace.clientPlayerID;
        if (!isHost && !isClient) {
            return { ok: false, reason: 'not_session_member' };
        }

        let parsed;
        try {
            parsed = JSON.parse(rawPayloadBuffer.toString('utf-8'));
        } catch {
            return { ok: false, reason: 'invalid_json' };
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ok: false, reason: 'invalid_json' };
        }

        let role;
        if (isHost && isClient) {
            role = parsed.role === 'host' ? 'host' : 'client';
        } else {
            role = isHost ? 'host' : 'client';
        }

        const stamped = {
            receivedAt: new Date().toISOString(),
            ...parsed,
            role,
        };

        if (role === 'host') trace.hostReport = stamped;
        else trace.clientReport = stamped;

        recordEvent(token, 'diag_received', {
            role,
            outcome: typeof parsed.outcome === 'string' ? parsed.outcome : null,
            bytes: rawPayloadBuffer.length,
        });

        persistBundle(trace);
        return { ok: true, role };
    }

    function getTrace(token) {
        if (traces.has(token)) return traces.get(token);

        if (diagDir && SAFE_TOKEN_RE.test(token)) {
            const filePath = path.join(diagDir, `${token}.json`);
            try {
                if (fs.existsSync(filePath)) {
                    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                }
            } catch {
                return null;
            }
        }
        return null;
    }

    function listBundles({ onlyWithReports = true } = {}) {
        const byToken = new Map();

        if (diagDir && fs.existsSync(diagDir)) {
            for (const name of fs.readdirSync(diagDir)) {
                if (!name.endsWith('.json')) continue;
                try {
                    const data = JSON.parse(fs.readFileSync(path.join(diagDir, name), 'utf-8'));
                    if (data && data.sessionToken) byToken.set(data.sessionToken, data);
                } catch {
                    // Ignore malformed or partially written files.
                }
            }
        }

        for (const [token, trace] of traces.entries()) {
            byToken.set(token, trace);
        }

        const summaries = [];
        for (const trace of byToken.values()) {
            const hasHost = Boolean(trace.hostReport);
            const hasClient = Boolean(trace.clientReport);
            if (onlyWithReports && !hasHost && !hasClient) continue;

            summaries.push({
                sessionToken: trace.sessionToken,
                roomCode: trace.roomCode,
                startedAt: trace.startedAt,
                updatedAt: trace.updatedAt,
                hasHostReport: hasHost,
                hasClientReport: hasClient,
                hostOutcome: trace.hostReport ? (trace.hostReport.outcome || null) : null,
                clientOutcome: trace.clientReport ? (trace.clientReport.outcome || null) : null,
                eventCount: Array.isArray(trace.events) ? trace.events.length : 0,
            });
        }

        summaries.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
        return summaries;
    }

    function size() {
        return traces.size;
    }

    return {
        startTrace,
        recordEvent,
        attachPeerReport,
        getTrace,
        listBundles,
        size,
    };
}

module.exports = {
    MAX_REPORT_BYTES,
    createDiagnosticsStore,
    extractOfferAnswerSummary,
    summarizeCandidate,
};
