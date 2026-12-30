'use strict';

// שרת ביניים לצ'אט של "כלבו 24".
// תפקידו: להגיש את דף הצ'אט, ולהעביר הודעות ל-Webhook ב-n8n
// כשהכותרת הסודית נוספת כאן בשרת בלבד (הדפדפן אף פעם לא רואה אותה).
// בלי חבילות חיצוניות: רק מה שמגיע עם Node.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';

if (!WEBHOOK_URL || !WEBHOOK_SECRET) {
  console.error('חסרה הגדרה: WEBHOOK_URL או WEBHOOK_SECRET (ראו .env.example)');
  process.exit(1);
}

const MAX_BODY_BYTES = 4096;
const RATE_LIMIT = 10; // הודעות
const RATE_WINDOW_MS = 60 * 1000; // בדקה
const UPSTREAM_TIMEOUT_MS = 60 * 1000;
const MAX_TRACKED_CLIENTS = 10000;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// קבצי הדף נטענים לזיכרון פעם אחת, מרשימה קבועה (אי אפשר לבקש קובץ אחר).
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_FILES = {};
function addStatic(urlPath, fileName, contentType) {
  STATIC_FILES[urlPath] = {
    body: fs.readFileSync(path.join(PUBLIC_DIR, fileName)),
    contentType,
  };
}
addStatic('/', 'index.html', 'text/html; charset=utf-8');
addStatic('/index.html', 'index.html', 'text/html; charset=utf-8');
addStatic('/style.css', 'style.css', 'text/css; charset=utf-8');
addStatic('/app.js', 'app.js', 'application/javascript; charset=utf-8');

function securityHeaders() {
  return {
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
      "img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendStatic(res, file) {
  res.writeHead(200, {
    ...securityHeaders(),
    'Content-Type': file.contentType,
    'Content-Length': file.body.length,
  });
  res.end(file.body);
}

// ---- הגבלת קצב: 10 הודעות בדקה מכל מכשיר ----
const hits = new Map();

function clientIp(req) {
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim();
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  if (!hits.has(ip) && hits.size >= MAX_TRACKED_CLIENTS) hits.clear();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) {
    const recent = times.filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length === 0) hits.delete(ip);
    else hits.set(ip, recent);
  }
}, RATE_WINDOW_MS).unref();

// ---- קריאה ובדיקת הבקשה ----
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(Object.assign(new Error('too large'), { code: 413 }));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function validate(body) {
  if (!body || typeof body !== 'object') return null;
  const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const customerName = typeof body.customerName === 'string' ? body.customerName.trim().slice(0, 80) : '';
  if (!ID_RE.test(conversationId)) return null;
  if (message.length < 1 || message.length > 1000) return null;
  return { conversationId, message, customerName };
}

async function handleChat(req, res) {
  if (isRateLimited(clientIp(req))) {
    return sendJson(res, 429, { error: 'rate_limited' });
  }
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return sendJson(res, 415, { error: 'invalid_request' });
  }

  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return sendJson(res, err && err.code === 413 ? 413 : 400, { error: 'invalid_request' });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return sendJson(res, 400, { error: 'invalid_request' });
  }
  const data = validate(parsed);
  if (!data) return sendJson(res, 400, { error: 'invalid_request' });

  try {
    const upstream = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Kolbo-Key': WEBHOOK_SECRET },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!upstream.ok) return sendJson(res, 502, { error: 'upstream_error' });
    const out = await upstream.json();
    if (!out || out.error || typeof out.reply !== 'string' || out.reply.length === 0) {
      return sendJson(res, 502, { error: 'upstream_error' });
    }
    // לדפדפן חוזרים רק שלושה שדות, ושום דבר אחר מ-n8n.
    return sendJson(res, 200, {
      reply: out.reply.slice(0, 4000),
      category: typeof out.category === 'string' && out.category ? out.category.slice(0, 40) : 'אחר',
      conversationId: data.conversationId,
    });
  } catch (err) {
    // נרשם רק סוג השגיאה, לא תוכן הודעות ולא כותרות.
    console.error('שגיאה בפנייה ל-n8n:', err && err.name);
    return sendJson(res, 502, { error: 'upstream_error' });
  }
}

const server = http.createServer((req, res) => {
  const urlPath = String(req.url || '/').split('?')[0];

  if (urlPath === '/api/chat') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }
    handleChat(req, res).catch(() => sendJson(res, 500, { error: 'server_error' }));
    return;
  }

  if (urlPath === '/healthz' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true });
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && STATIC_FILES[urlPath]) {
    return sendStatic(res, STATIC_FILES[urlPath]);
  }

  return sendJson(res, 404, { error: 'not_found' });
});

server.requestTimeout = 15 * 1000;
server.headersTimeout = 10 * 1000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`שרת הצ'אט פועל על פורט ${PORT}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
