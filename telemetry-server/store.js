'use strict';

// Bounded rolling store for correlated WebRTC join diagnostics (and future telemetry).
// - Keeps recent server-side signaling traces in memory (capped at maxTraces) so normal
//   successful joins never touch disk.
// - Writes a merged JSON bundle to disk whenever a peer reports a failure, merging
//   serverTrace + hostReport + clientReport under the same sessionToken, and enforces
//   a hard file-count cap (maxFiles) so telemetry can never fill the droplet's disk.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_TRACES = 200;
const DEFAULT_MAX_FILES = 50;
const MAX_REPORT_BYTES = 48 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function createTelemetryStore({
    dataDir = null,
    maxTraces = DEFAULT_MAX_TRACES,
    maxFiles = DEFAULT_MAX_FILES,
} = {}) {
    const webrtcDir = dataDir ? path.join(dataDir, 'webrtc') : null;
    if (webrtcDir) {
        fs.mkdirSync(webrtcDir, { recursive: true });
    }

    // Recent sessions held in memory (insertion-ordered Map for O(1) eviction).
    const sessions = new Map();

    function ensureSession(id) {
        let entry = sessions.get(id);
        if (!entry) {
            entry = loadFromDisk(id) || {
                id,
                sessionToken: id.startsWith('nosession-') ? null : id,
                roomCode: null,
                startedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                serverTrace: null,
                hostReport: null,
                clientReport: null,
            };
            sessions.set(id, entry);
            while (sessions.size > maxTraces) {
                const oldestKey = sessions.keys().next().value;
                sessions.delete(oldestKey);
            }
        }
        return entry;
    }

    function loadFromDisk(id) {
        if (!webrtcDir || !SAFE_ID_RE.test(id)) return null;
        const filePath = path.join(webrtcDir, `${id}.json`);
        try {
            if (fs.existsSync(filePath)) {
                return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            }
        } catch {
            return null;
        }
        return null;
    }

    function persist(entry) {
        if (!webrtcDir || !SAFE_ID_RE.test(entry.id)) return;
        try {
            fs.mkdirSync(webrtcDir, { recursive: true });
            const targetPath = path.join(webrtcDir, `${entry.id}.json`);
            const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpPath, JSON.stringify(entry, null, 2), 'utf-8');
            fs.renameSync(tmpPath, targetPath);
            pruneOldFiles();
        } catch (err) {
            console.warn('[telemetry] Failed to persist bundle:', err.message);
        }
    }

    function pruneOldFiles() {
        if (!webrtcDir || maxFiles <= 0) return;

        const entries = fs.readdirSync(webrtcDir)
            .filter((name) => name.endsWith('.json'))
            .map((name) => {
                const fullPath = path.join(webrtcDir, name);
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
        for (const item of entries.slice(0, entries.length - maxFiles)) {
            try {
                fs.unlinkSync(item.fullPath);
            } catch {
                // Ignore if already removed.
            }
        }
    }

    /** Record a server-side signaling trace forwarded by signal-server. */
    function ingestSignalTrace(trace) {
        if (!trace || typeof trace !== 'object' || !SAFE_ID_RE.test(trace.sessionToken || '')) {
            return { ok: false, reason: 'invalid_session_token' };
        }

        const entry = ensureSession(trace.sessionToken);
        entry.sessionToken = trace.sessionToken;
        if (trace.roomCode) entry.roomCode = trace.roomCode;
        if (trace.startedAt) entry.startedAt = trace.startedAt;
        entry.updatedAt = new Date().toISOString();
        entry.serverTrace = {
            receivedAt: entry.updatedAt,
            roomCode: trace.roomCode || null,
            connectionId: trace.connectionId !== undefined ? trace.connectionId : null,
            serverVersion: trace.serverVersion || null,
            startedAt: trace.startedAt || null,
            startedAtMs: typeof trace.startedAtMs === 'number' ? trace.startedAtMs : null,
            events: Array.isArray(trace.events) ? trace.events : [],
        };

        // Only write to disk if a peer failure report already exists for this session.
        if (entry.hostReport || entry.clientReport) {
            persist(entry);
        }

        return { ok: true, id: entry.id };
    }

    /** Record a peer WebRTC failure report submitted directly by a browser/client. */
    function ingestWebRTCReport(report) {
        if (!report || typeof report !== 'object' || Array.isArray(report)) {
            return { ok: false, reason: 'invalid_payload' };
        }

        const rawToken = typeof report.sessionToken === 'string' ? report.sessionToken.trim() : '';
        let id;
        if (rawToken && SAFE_ID_RE.test(rawToken)) {
            id = rawToken;
        } else {
            id = `nosession-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        }

        const role = report.role === 'host' ? 'host' : 'client';
        const entry = ensureSession(id);
        entry.updatedAt = new Date().toISOString();

        const stamped = {
            receivedAt: entry.updatedAt,
            ...report,
            role,
        };
        if (role === 'host') entry.hostReport = stamped;
        else entry.clientReport = stamped;

        const outcome = typeof report.outcome === 'string' ? report.outcome : null;
        persist(entry);
        return { ok: true, id: entry.id, role, outcome };
    }

    function getBundle(id) {
        if (!SAFE_ID_RE.test(id || '')) return null;
        return sessions.get(id) || loadFromDisk(id);
    }

    function listBundles({ onlyWithReports = true, outcome = null } = {}) {
        const byId = new Map();

        if (webrtcDir && fs.existsSync(webrtcDir)) {
            for (const name of fs.readdirSync(webrtcDir)) {
                if (!name.endsWith('.json')) continue;
                try {
                    const data = JSON.parse(fs.readFileSync(path.join(webrtcDir, name), 'utf-8'));
                    if (data && data.id) byId.set(data.id, data);
                } catch {
                    // Skip malformed files.
                }
            }
        }

        for (const [id, entry] of sessions.entries()) {
            byId.set(id, entry);
        }

        const out = [];
        for (const entry of byId.values()) {
            const hasHost = Boolean(entry.hostReport);
            const hasClient = Boolean(entry.clientReport);
            if (onlyWithReports && !hasHost && !hasClient) continue;

            const hostOutcome = entry.hostReport ? (entry.hostReport.outcome || null) : null;
            const clientOutcome = entry.clientReport ? (entry.clientReport.outcome || null) : null;
            if (outcome && hostOutcome !== outcome && clientOutcome !== outcome) continue;

            const hostReasons = entry.hostReport?.turnSummary?.likelyReasons || [];
            const clientReasons = entry.clientReport?.turnSummary?.likelyReasons || [];
            const relayReasons = [...new Set([...hostReasons, ...clientReasons])];
            const relayUsed = hostOutcome === 'connected_via_relay' || clientOutcome === 'connected_via_relay';

            out.push({
                id: entry.id,
                sessionToken: entry.sessionToken,
                roomCode: entry.roomCode,
                startedAt: entry.startedAt,
                updatedAt: entry.updatedAt,
                hasServerTrace: Boolean(entry.serverTrace),
                hasHostReport: hasHost,
                hasClientReport: hasClient,
                hostOutcome,
                clientOutcome,
                relayUsed,
                relayReasons,
            });
        }

        out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
        return out;
    }

    return {
        ingestSignalTrace,
        ingestWebRTCReport,
        getBundle,
        listBundles,
    };
}

module.exports = {
    MAX_REPORT_BYTES,
    createTelemetryStore,
};
