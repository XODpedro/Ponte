const crypto = require('crypto');
const { q } = require('./db');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

// Token in the format "<deviceId>.<secret>". Only the hash of the secret is stored.
async function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const id = token.slice(0, dot);
  const secret = token.slice(dot + 1);
  const device = await q.getDevice(id);
  if (!device) return null;
  const a = Buffer.from(sha256(secret), 'hex');
  const b = Buffer.from(device.token_hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return device;
}

function requireDevice(type) {
  return (req, res, next) => {
    const h = req.headers.authorization || '';
    verifyToken(h.startsWith('Bearer ') ? h.slice(7) : null).then((device) => {
      if (!device) return res.status(401).json({ error: 'nao_autenticado' });
      if (type && device.type !== type) return res.status(403).json({ error: 'tipo_errado' });
      req.device = device;
      next();
    }, next);
  };
}

// Simple in-memory limiter: max requests per window, per key.
function rateLimit({ windowMs, max, key = (req) => req.ip }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  }, windowMs).unref();
  return (req, res, next) => {
    const k = key(req);
    const now = Date.now();
    let h = hits.get(k);
    if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(k, h); }
    h.n++;
    if (h.n > max) {
      res.set('Retry-After', Math.ceil((h.reset - now) / 1000));
      return res.status(429).json({ error: 'demasiados_pedidos' });
    }
    next();
  };
}

module.exports = { sha256, newToken, verifyToken, requireDevice, rateLimit };
