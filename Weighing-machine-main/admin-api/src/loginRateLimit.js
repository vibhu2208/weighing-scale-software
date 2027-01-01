'use strict';

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 20;

const attempts = new Map();

function clientKey(req) {
  const ip = String(req.socket?.remoteAddress || req.ip || 'unknown');
  const email = String(req.body?.email || '')
    .trim()
    .toLowerCase()
    .slice(0, 120);
  return `${ip}|${email}`;
}

function prune(now) {
  if (attempts.size < 500) return;
  for (const [key, rec] of attempts) {
    if (now - rec.start > WINDOW_MS) attempts.delete(key);
  }
}

function loginRateLimit(req, res, next) {
  const now = Date.now();
  prune(now);
  const key = clientKey(req);
  const rec = attempts.get(key);
  if (!rec || now - rec.start > WINDOW_MS) {
    attempts.set(key, { start: now, count: 1 });
    return next();
  }
  rec.count += 1;
  if (rec.count > MAX_ATTEMPTS) {
    return res.status(429).json({ ok: false, error: 'Too many login attempts. Try again later.' });
  }
  return next();
}

function resetLoginRateLimit() {
  attempts.clear();
}

module.exports = { loginRateLimit, resetLoginRateLimit, WINDOW_MS, MAX_ATTEMPTS };
