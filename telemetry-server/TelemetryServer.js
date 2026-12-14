'use strict';

// Dedicated diagnostics & telemetry collector for Arena.
// Public endpoints (/telemetry/*) accept bounded JSON reports directly over HTTPS so
// client reports still arrive even when the Signal WebSocket is down or closed.
// Internal endpoints (/internal/*) live on Docker's internal network / loopback only.

const crypto = require('node:crypto');
const http = require('node:http');
const { MAX_REPORT_BYTES, createTelemetryStore } = require('./store');

const listenPort = parseInt(process.env.TELEMETRY_PORT, 10) || 3001;
const enableCors = process.env.ENABLE_CORS === 'true';
const corsOrigins = new Set(
    (process.env.CORS_ORIGINS || 'http://localhost:8080,http://127.0.0.1:8080')
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean)
);
const adminToken = process.env.TELEMETRY_ADMIN_TOKEN || '';
const rateLimitPerMin = parseInt(process.env.TELEMETRY_RATE_LIMIT_PER_MIN, 10) || 30;

const store = createTelemetryStore({
    dataDir: process.env.TELEMETRY_DIR || null,
    maxTraces: parseInt(process.env.TELEMETRY_MAX_TRACES, 10) || 200,
    maxFiles: parseInt(process.env.TELEMETRY_MAX_FILES, 10) || 50,
});

// Simple fixed-window per-IP rate limiter for public /telemetry/* routes.
const rateWindows = new Map();
function isRateLimited(ip) {
    const now = Date.now();
    let entry = rateWindows.get(ip);
    if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + 60_000 };
        rateWindows.set(ip, entry);
        if (rateWindows.size > 1000) {
            for (const [k, v] of rateWindows.entries()) {
                if (now >= v.resetAt) rateWindows.delete(k);
            }
        }
    }
    entry.count += 1;
    return entry.count > rateLimitPerMin;
}

function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length > 0) {
        return xff.split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
}

function applyCors(req, res) {
    if (!enableCors) return;
    const origin = req.headers.origin;
    if (origin && corsOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
}

function sendJson(res, statusCode, body) {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
}

function authorizeAdmin(req) {
    if (!adminToken) return 'disabled';
    const header = req.headers.authorization || '';
    const prefix = 'Bearer ';
    if (!header.startsWith(prefix)) return 'unauthorized';
    const provided = Buffer.from(header.slice(prefix.length), 'utf-8');
    const expected = Buffer.from(adminToken, 'utf-8');
    if (provided.length !== expected.length) return 'unauthorized';
    return crypto.timingSafeEqual(provided, expected) ? 'ok' : 'unauthorized';
}

function readJsonBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const contentLength = parseInt(req.headers['content-length'] || '', 10);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            req.resume();
            reject(Object.assign(new Error('payload_too_large'), { statusCode: 413 }));
            return;
        }

        const chunks = [];
        let total = 0;
        let finished = false;

        req.on('data', (chunk) => {
            if (finished) return;
            total += chunk.length;
            if (total > maxBytes) {
                finished = true;
                req.resume();
                reject(Object.assign(new Error('payload_too_large'), { statusCode: 413 }));
                return;
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            if (finished) return;
            finished = true;
            if (total === 0) {
                reject(Object.assign(new Error('empty_body'), { statusCode: 400 }));
                return;
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
            } catch {
                reject(Object.assign(new Error('invalid_json'), { statusCode: 400 }));
            }
        });

        req.on('error', (err) => {
            if (finished) return;
            finished = true;
            reject(Object.assign(err, { statusCode: 400 }));
        });
    });
}

const server = http.createServer(async (req, res) => {
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { status: 'ok' });
    }

    // Public WebRTC diagnostic ingest (proxied by Nginx at /telemetry/webrtc)
    if (req.method === 'POST' && pathname === '/telemetry/webrtc') {
        const ip = getClientIp(req);
        if (isRateLimited(ip)) {
            return sendJson(res, 429, { error: 'rate_limited' });
        }
        try {
            const body = await readJsonBody(req, MAX_REPORT_BYTES);
            const result = store.ingestWebRTCReport(body);
            if (!result.ok) {
                return sendJson(res, 400, { error: result.reason });
            }
            console.log(`[telemetry] Stored WebRTC report ${result.id} (${result.role}, ${result.outcome || 'unknown'}).`);
            return sendJson(res, 202, { ok: true, id: result.id });
        } catch (err) {
            return sendJson(res, err.statusCode || 400, { error: err.message });
        }
    }

    // Internal-only: signal-server forwards session traces over arena-network
    if (req.method === 'POST' && pathname === '/internal/signal-trace') {
        try {
            const body = await readJsonBody(req, MAX_REPORT_BYTES);
            const result = store.ingestSignalTrace(body);
            if (!result.ok) {
                return sendJson(res, 400, { error: result.reason });
            }
            return sendJson(res, 202, { ok: true, id: result.id });
        } catch (err) {
            return sendJson(res, err.statusCode || 400, { error: err.message });
        }
    }

    // Internal/admin retrieval: bearer-token-gated list & detail
    if (req.method === 'GET' && pathname === '/internal/webrtc') {
        const auth = authorizeAdmin(req);
        if (auth === 'disabled') return sendJson(res, 404, { error: 'admin_http_disabled' });
        if (auth !== 'ok') return sendJson(res, 401, { error: 'unauthorized' });

        const onlyWithReports = url.searchParams.get('all') !== '1';
        const outcome = url.searchParams.get('outcome') || null;
        return sendJson(res, 200, { sessions: store.listBundles({ onlyWithReports, outcome }) });
    }

    if (req.method === 'GET' && pathname.startsWith('/internal/webrtc/')) {
        const auth = authorizeAdmin(req);
        if (auth === 'disabled') return sendJson(res, 404, { error: 'admin_http_disabled' });
        if (auth !== 'ok') return sendJson(res, 401, { error: 'unauthorized' });

        const id = decodeURIComponent(pathname.slice('/internal/webrtc/'.length));
        const bundle = store.getBundle(id);
        if (!bundle) return sendJson(res, 404, { error: 'not_found' });
        return sendJson(res, 200, bundle);
    }

    sendJson(res, 404, { error: 'not_found' });
});

server.listen(listenPort, () => {
    console.log(`Telemetry Server listening on port ${listenPort}`);
});
