// Sinalização WebRTC por WebSocket.
// O servidor só encaminha mensagens entre um telemóvel e o computador associado.
// O conteúdo das sessões (ofertas/respostas) vai assinado pelas chaves dos
// dispositivos, por isso o servidor não consegue fazer-se passar por nenhum deles.
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { q } = require('./db');
const { verifyToken } = require('./auth');

const sockets = new Map();   // deviceId -> ws
const sessions = new Map();  // sessionId -> { computerId, phoneId, createdAt }

function send(deviceId, msg) {
  const ws = sockets.get(deviceId);
  if (ws && ws.readyState === ws.OPEN) { ws.send(JSON.stringify(msg)); return true; }
  return false;
}

const isOnline = (id) => sockets.has(id);

// Recusa uma ligação. O proxy do Render não entrega o "close" do servidor ao cliente,
// por isso avisamos primeiro com uma mensagem normal e depois cortamos a ligação à força.
function reject(ws, code, reason) {
  try { ws.send(JSON.stringify({ type: 'auth-error', code, reason })); } catch {}
  try { ws.close(code, reason); } catch {}
  setTimeout(() => { try { ws.terminate(); } catch {} }, 1000);
}

async function notifyPresence(computerId, online) {
  try {
    const p = await q.getPairing(computerId);
    if (p) send(p.phone_id, { type: 'presence', computerId, online });
  } catch (e) { console.error('presence', e.message); }
}

function endSessionsOf(deviceId, reason) {
  for (const [sid, s] of sessions) {
    if (s.computerId === deviceId || s.phoneId === deviceId) {
      sessions.delete(sid);
      const other = s.computerId === deviceId ? s.phoneId : s.computerId;
      send(other, { type: 'session-end', sessionId: sid, reason });
    }
  }
}

function attach(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

  wss.on('connection', (ws) => {
    let device = null;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    const authTimer = setTimeout(() => { if (!device) reject(ws, 4001, 'auth_timeout'); }, 10000);

    // As mensagens são tratadas uma de cada vez, por ordem (as consultas à base de dados são assíncronas).
    let chain = Promise.resolve();
    ws.on('message', (raw) => {
      chain = chain.then(() => onMessage(raw)).catch((e) => console.error('ws', e.message));
    });

    async function onMessage(raw) {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;

      if (!device) {
        if (msg.type !== 'auth') return reject(ws, 4001, 'auth_primeiro');
        device = await verifyToken(msg.token);
        if (!device) return reject(ws, 4003, 'token_invalido');
        if (ws.readyState !== ws.OPEN) { device = null; return; }
        clearTimeout(authTimer);
        const old = sockets.get(device.id);
        if (old && old !== ws) old.close(4000, 'replaced');
        sockets.set(device.id, ws);
        q.touchDevice(Date.now(), device.id).catch(() => {});
        ws.send(JSON.stringify({ type: 'ready', deviceId: device.id, deviceType: device.type }));
        if (device.type === 'computer') notifyPresence(device.id, true);
        return;
      }

      switch (msg.type) {
        case 'ping':
          ws.send(JSON.stringify({ type: 'pong' }));
          break;

        case 'session-request': {
          if (device.type !== 'phone') return;
          const p = await q.getPairing(String(msg.computerId || ''));
          if (!p || p.phone_id !== device.id) {
            return ws.send(JSON.stringify({ type: 'error', code: 'nao_associado' }));
          }
          if (!isOnline(p.computer_id)) {
            return ws.send(JSON.stringify({ type: 'error', code: 'offline', computerId: p.computer_id }));
          }
          endSessionsOf(p.computer_id, 'nova_sessao'); // uma sessão de cada vez
          const sessionId = crypto.randomUUID();
          sessions.set(sessionId, { computerId: p.computer_id, phoneId: device.id, createdAt: Date.now() });
          ws.send(JSON.stringify({ type: 'session-created', sessionId, computerId: p.computer_id }));
          send(p.computer_id, { type: 'session-request', sessionId, phoneId: device.id });
          break;
        }

        case 'signal': {
          const s = sessions.get(msg.sessionId);
          if (!s) return ws.send(JSON.stringify({ type: 'error', code: 'sessao_invalida' }));
          let to;
          if (device.id === s.phoneId) to = s.computerId;
          else if (device.id === s.computerId) to = s.phoneId;
          else return;
          send(to, { type: 'signal', sessionId: msg.sessionId, data: msg.data });
          break;
        }

        case 'session-end': {
          const s = sessions.get(msg.sessionId);
          if (!s || (device.id !== s.phoneId && device.id !== s.computerId)) return;
          sessions.delete(msg.sessionId);
          send(device.id === s.phoneId ? s.computerId : s.phoneId,
            { type: 'session-end', sessionId: msg.sessionId, reason: msg.reason || 'terminada' });
          break;
        }
      }
    }

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (device && sockets.get(device.id) === ws) {
        sockets.delete(device.id);
        q.touchDevice(Date.now(), device.id).catch(() => {});
        endSessionsOf(device.id, 'desligado');
        if (device.type === 'computer') notifyPresence(device.id, false);
      }
    });
  });

  // Heartbeat: corta ligações mortas e mantém proxies acordados.
  const hb = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [sid, s] of sessions) if (s.createdAt < cutoff) sessions.delete(sid);
  }, 25000);
  wss.on('close', () => clearInterval(hb));

  return wss;
}

module.exports = { attach, send, isOnline, endSessionsOf };
