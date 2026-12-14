const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { init, q } = require('./db');
const { sha256, newToken, requireDevice, rateLimit } = require('./auth');
const signaling = require('./signaling');

const PORT = Number(process.env.PORT) || 3000;
const CODE_TTL_MS = 5 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O, 1/I
const CODE_LEN = 8;

// Express 4 não apanha erros de funções async: isto passa-os ao tratador de erros.
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const app = express();
app.set('trust proxy', 1); // Render / proxies
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  next();
});

// ---------- utilitários ----------
const cleanName = (s, fallback) =>
  (typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) : '') || fallback;

function validPublicKey(k) {
  if (typeof k !== 'string' || k.length > 400) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
  } catch { return false; }
}

function genCode() {
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}
const normCode = (c) => (typeof c === 'string' ? c.toUpperCase().replace(/[^A-Z0-9]/g, '') : '');

// ---------- API ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Servidores ICE (STUN/TURN). Configuráveis por variáveis de ambiente.
app.get('/api/ice', (req, res) => {
  const ice = [{ urls: (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302').split(',') }];
  if (process.env.TURN_URLS) {
    ice.push({
      urls: process.env.TURN_URLS.split(','),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  res.json({ iceServers: ice });
});

// Registo de um dispositivo novo (computador ou telemóvel).
app.post('/api/devices', rateLimit({ windowMs: 60 * 60 * 1000, max: 20 }), ah(async (req, res) => {
  const { type, name, publicKey } = req.body || {};
  if (type !== 'computer' && type !== 'phone') return res.status(400).json({ error: 'tipo_invalido' });
  if (!validPublicKey(publicKey)) return res.status(400).json({ error: 'chave_invalida' });
  const id = crypto.randomUUID();
  const secret = newToken();
  await q.insertDevice({
    id, type, public_key: publicKey,
    name: cleanName(name, type === 'computer' ? 'Computador' : 'Telemóvel'),
    token_hash: sha256(secret),
    created_at: Date.now(),
  });
  res.status(201).json({ deviceId: id, token: `${id}.${secret}` });
}));

app.get('/api/me', requireDevice(), (req, res) => {
  const d = req.device;
  res.json({ id: d.id, type: d.type, name: d.name });
});

app.patch('/api/me', requireDevice(), ah(async (req, res) => {
  const name = cleanName(req.body?.name, null);
  if (!name) return res.status(400).json({ error: 'nome_invalido' });
  await q.renameDevice(name, req.device.id);
  res.json({ ok: true, name });
}));

// ---- Lado do computador ----

// Gera um código novo (invalida o anterior). Só o computador o pode fazer.
app.post('/api/pair/code', requireDevice('computer'), rateLimit({ windowMs: 60 * 1000, max: 10, key: (r) => r.device.id }), ah(async (req, res) => {
  await q.purgeCodes(Date.now());
  await q.deleteCodeForComputer(req.device.id);
  let code;
  for (let i = 0; i < 5; i++) {
    code = genCode();
    try { await q.insertCode(code, req.device.id, Date.now() + CODE_TTL_MS); break; }
    catch { code = null; }
  }
  if (!code) return res.status(500).json({ error: 'falha_codigo' });
  res.json({ code, expiresAt: Date.now() + CODE_TTL_MS });
}));

app.delete('/api/pair/code', requireDevice('computer'), ah(async (req, res) => {
  await q.deleteCodeForComputer(req.device.id);
  res.json({ ok: true });
}));

// Telemóvel atualmente associado a este computador.
app.get('/api/pairing', requireDevice('computer'), ah(async (req, res) => {
  const p = await q.getPairing(req.device.id);
  if (!p) return res.json({ phone: null });
  const phone = await q.getDevice(p.phone_id);
  res.json({ phone: phone && { id: phone.id, name: phone.name, publicKey: phone.public_key, pairedAt: p.paired_at } });
}));

// O computador desassocia-se do telemóvel.
app.delete('/api/pairing', requireDevice('computer'), ah(async (req, res) => {
  const p = await q.getPairing(req.device.id);
  if (p) {
    await q.deletePairing(req.device.id);
    signaling.endSessionsOf(req.device.id, 'desassociado');
    signaling.send(p.phone_id, { type: 'unpaired', computerId: req.device.id });
  }
  res.json({ ok: true });
}));

// ---- Lado do telemóvel ----

// Usa um código: associa este telemóvel ao computador.
// Se o computador já tinha outro telemóvel, esse perde o acesso.
const claimLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 10 });
app.post('/api/pair/claim', claimLimiter, requireDevice('phone'), ah(async (req, res) => {
  const code = normCode(req.body?.code);
  if (code.length !== CODE_LEN) return res.status(400).json({ error: 'codigo_invalido' });

  const result = await q.claimCode(code, req.device.id, Date.now()); // uso único, numa transação

  if (!result) return res.status(404).json({ error: 'codigo_invalido_ou_expirado' });

  const computer = await q.getDevice(result.computerId);
  const phone = req.device;

  if (result.previousPhone && result.previousPhone !== phone.id) {
    signaling.endSessionsOf(result.previousPhone, 'substituido');
    signaling.send(result.previousPhone, { type: 'unpaired', computerId: computer.id });
  }
  signaling.send(computer.id, {
    type: 'paired',
    phone: { id: phone.id, name: phone.name, publicKey: phone.public_key },
  });

  res.json({
    computer: {
      id: computer.id, name: computer.name, publicKey: computer.public_key,
      online: signaling.isOnline(computer.id),
    },
  });
}));

app.get('/api/computers', requireDevice('phone'), ah(async (req, res) => {
  const rows = await q.computersOfPhone(req.device.id);
  res.json({
    computers: rows.map((r) => ({
      id: r.id, name: r.name, publicKey: r.public_key,
      online: signaling.isOnline(r.id), lastSeen: r.last_seen, pairedAt: r.paired_at,
    })),
  });
}));

// O telemóvel remove um computador da sua lista.
app.delete('/api/computers/:id', requireDevice('phone'), ah(async (req, res) => {
  const p = await q.getPairing(req.params.id);
  if (!p || p.phone_id !== req.device.id) return res.status(404).json({ error: 'nao_encontrado' });
  await q.deletePairing(req.params.id);
  signaling.endSessionsOf(req.params.id, 'desassociado');
  signaling.send(req.params.id, { type: 'unpaired-by-phone' });
  res.json({ ok: true });
}));

// ---------- App do telemóvel (PWA) ----------
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders(res, file) {
    if (file.endsWith('sw.js') || file.endsWith('.html')) res.set('Cache-Control', 'no-cache');
  },
}));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'erro_interno' });
});

const server = http.createServer(app);
signaling.attach(server);
init()
  .then(() => server.listen(PORT, () => console.log(`Ponte a correr em http://localhost:${PORT}`)))
  .catch((e) => { console.error('Não consegui ligar à base de dados:', e.message); process.exit(1); });

module.exports = { app, server };
