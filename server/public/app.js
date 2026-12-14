'use strict';
// Ponte — app do telemóvel.
const $ = (id) => document.getElementById(id);
const LS = {
  get: (k, d = null) => { try { const v = localStorage.getItem('ponte.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => localStorage.setItem('ponte.' + k, JSON.stringify(v)),
  del: (k) => localStorage.removeItem('ponte.' + k),
};

// =====================================================================
// Chaves do dispositivo (ECDSA P-256). A privada nunca sai do telemóvel.
// =====================================================================
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const enc = new TextEncoder();

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('ponte', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbGet(k) {
  const db = await idb();
  return new Promise((res, rej) => { const t = db.transaction('kv').objectStore('kv').get(k); t.onsuccess = () => res(t.result); t.onerror = () => rej(t.error); });
}
async function idbSet(k, v) {
  const db = await idb();
  return new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite').objectStore('kv').put(v, k); t.onsuccess = () => res(); t.onerror = () => rej(t.error); });
}

let KEYS = null;
async function keys() {
  if (KEYS) return KEYS;
  let k = await idbGet('device-keys');
  if (!k) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const pub = b64(await crypto.subtle.exportKey('spki', pair.publicKey));
    k = { privateKey: pair.privateKey, publicKeyB64: pub };
    await idbSet('device-keys', k);
  }
  return (KEYS = k);
}
async function sign(msg) {
  const k = await keys();
  return b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.privateKey, enc.encode(msg)));
}
async function verify(pubB64, msg, sigB64) {
  try {
    const key = await crypto.subtle.importKey('spki', unb64(pubB64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(sigB64), enc.encode(msg));
  } catch { return false; }
}
async function safetyCode(computerPub, phonePub) {
  const h = new DataView(await crypto.subtle.digest('SHA-256', enc.encode(`ponte-safety|${computerPub}|${phonePub}`)));
  const s = String(h.getUint32(0) % 1000000).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

// Chaves dos computadores, fixadas no momento do emparelhamento.
const pins = () => LS.get('pins', {});
const setPin = (id, pub) => { const p = pins(); p[id] = pub; LS.set('pins', p); };
const delPin = (id) => { const p = pins(); delete p[id]; LS.set('pins', p); };

// =====================================================================
// API
// =====================================================================
async function api(method, path, body) {
  const token = LS.get('token');
  const r = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && token) { LS.del('token'); await ensureRegistered(); return api(method, path, body); }
  if (!r.ok) { const e = new Error(data.error || 'HTTP ' + r.status); e.status = r.status; throw e; }
  return data;
}

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  return 'Telemóvel';
}

async function ensureRegistered() {
  if (LS.get('token')) return;
  const k = await keys();
  const name = LS.get('name') || deviceName();
  const r = await fetch('/api/devices', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'phone', name, publicKey: k.publicKeyB64 }),
  }).then((x) => x.json());
  if (!r.token) throw new Error(r.error || 'registo falhou');
  LS.set('token', r.token); LS.set('name', name); LS.set('pins', {});
}

let ICE = null;
async function iceServers() {
  if (!ICE) ICE = (await api('GET', '/api/ice')).iceServers;
  return ICE;
}

// =====================================================================
// WebSocket (presença e sinalização)
// =====================================================================
let ws = null, wsReady = false, wsBackoff = 1000;
const wsWaiters = [];

function connectWS() {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  const sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify({ type: 'auth', token: LS.get('token') }));
    // Se em 12 s não chegar "ready", confirma o registo por HTTP (re-regista se preciso) e volta a ligar.
    clearTimeout(connectWS.guard);
    connectWS.guard = setTimeout(async () => {
      if (wsReady || ws !== sock) return;
      try { await api('GET', '/api/me'); } catch {}
      try { sock.close(); } catch {}
    }, 12000);
  };
  sock.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'auth-error') {
      // O servidor já não conhece este telemóvel: regista de novo.
      if (m.code === 4003) LS.del('token');
      try { sock.close(); } catch {}
      return;
    }
    onWS(m);
  };
  sock.onclose = (e) => {
    if (ws !== sock) return;
    clearTimeout(connectWS.guard);
    ws = null;
    wsReady = false;
    showNet('Sem ligação ao servidor… a tentar de novo');
    if (session) failSession('Ligação ao servidor perdida');
    if (e.code === 4003) LS.del('token');
    setTimeout(async () => { await ensureRegistered().catch(() => {}); connectWS(); }, LS.get('token') ? wsBackoff : 300);
    wsBackoff = Math.min(wsBackoff * 2, 15000);
  };
}
function wsSend(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }
function waitWS() { return wsReady ? Promise.resolve() : new Promise((r) => wsWaiters.push(r)); }

function onWS(m) {
  switch (m.type) {
    case 'ready':
      wsReady = true; wsBackoff = 1000; showNet(null);
      wsWaiters.splice(0).forEach((r) => r());
      loadComputers();
      break;
    case 'presence': {
      const c = computers.find((x) => x.id === m.computerId);
      if (c) { c.online = m.online; renderComputers(); }
      break;
    }
    case 'unpaired':
      delPin(m.computerId);
      toast('Um computador foi associado a outro telemóvel e saiu da lista.');
      if (session && session.computerId === m.computerId) failSession('Este computador foi associado a outro telemóvel.');
      loadComputers();
      break;
    case 'session-created':
      if (session && !session.id) session.id = m.sessionId;
      break;
    case 'signal':
      if (session && session.id === m.sessionId) onSignal(m.data || {}).catch((e) => failSession(e.message));
      break;
    case 'session-end':
      if (session && session.id === m.sessionId) failSession(REASONS[m.reason] || 'Sessão terminada');
      break;
    case 'error':
      if (session) failSession(ERRORS[m.code] || m.code);
      break;
  }
}

const REASONS = {
  assinatura_invalida: 'O Mac recusou a ligação (assinatura inválida). Emparelha de novo.',
  terminada_no_mac: 'A sessão foi terminada no Mac.',
  desassociado: 'Este telemóvel foi desassociado.',
  substituido: 'Este computador foi associado a outro telemóvel.',
  desligado: 'O Mac desligou-se.',
  mac_fechou: 'O Ponte foi fechado no Mac.',
  sem_ecra: 'O Mac não encontrou nenhum ecrã para partilhar.',
  failed: 'A ligação falhou.',
};
const ERRORS = { offline: 'O computador está offline.', nao_associado: 'Este computador já não está associado.' };

// =====================================================================
// Lista de computadores
// =====================================================================
let computers = [];

function show(view) {
  for (const v of ['vList', 'vAdd', 'vVerify', 'vViewer']) $(v).classList.toggle('hidden', v !== view);
}
function showNet(msg) { $('netState').textContent = msg || ''; $('netState').classList.toggle('hidden', !msg); }

let toastT;
function toast(msg) {
  $('toast').textContent = msg; $('toast').classList.remove('hidden');
  clearTimeout(toastT); toastT = setTimeout(() => $('toast').classList.add('hidden'), 3500);
}

async function loadComputers() {
  try { computers = (await api('GET', '/api/computers')).computers; renderComputers(); }
  catch (e) { showNet('Erro a carregar: ' + e.message); }
}

function ago(t) {
  if (!t) return 'nunca visto';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'visto agora';
  if (s < 3600) return `visto há ${Math.round(s / 60)} min`;
  if (s < 86400) return `visto há ${Math.round(s / 3600)} h`;
  return `visto há ${Math.round(s / 86400)} dias`;
}

function renderComputers() {
  const box = $('computers');
  box.textContent = '';
  $('empty').classList.toggle('hidden', computers.length > 0);
  const p = pins();
  for (const c of computers) {
    const trusted = p[c.id] && p[c.id] === c.publicKey;
    const el = document.createElement('div');
    el.className = 'pc' + (trusted ? '' : ' warn');
    el.innerHTML = `<div class="ico">💻</div><div class="info"><div class="name"></div>
      <div class="st"><span class="dot"></span><span class="txt"></span></div></div>
      <button class="more" aria-label="Opções">⋯</button>`;
    el.querySelector('.name').textContent = c.name;
    el.querySelector('.dot').classList.toggle('on', c.online);
    el.querySelector('.txt').textContent = !trusted ? 'Chave não verificada — emparelha de novo'
      : c.online ? 'Online' : 'Offline · ' + ago(c.lastSeen);
    el.onclick = (e) => {
      if (e.target.closest('.more')) return;
      if (!trusted) return toast('Por segurança, gera um código novo no Mac e emparelha de novo.');
      if (!c.online) return toast('Esse computador está offline.');
      startSession(c);
    };
    el.querySelector('.more').onclick = async () => {
      if (!confirm(`Remover "${c.name}"? Vais precisar de um código novo para voltar a associar.`)) return;
      try { await api('DELETE', '/api/computers/' + c.id); delPin(c.id); loadComputers(); }
      catch (e) { toast(e.message); }
    };
    box.appendChild(el);
  }
}

// =====================================================================
// Emparelhar com código
// =====================================================================
$('btnAdd').onclick = $('btnAdd2').onclick = () => {
  $('codeInput').value = ''; $('addError').textContent = '';
  show('vAdd'); setTimeout(() => $('codeInput').focus(), 50);
};
$('addBack').onclick = () => show('vList');

$('codeInput').oninput = (e) => {
  const raw = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  e.target.value = raw.length > 4 ? raw.slice(0, 4) + '-' + raw.slice(4) : raw;
};
$('codeInput').onkeydown = (e) => { if (e.key === 'Enter') $('claim').click(); };

$('claim').onclick = async () => {
  const code = $('codeInput').value.replace(/-/g, '');
  if (code.length !== 8) { $('addError').textContent = 'O código tem 8 caracteres.'; return; }
  $('claim').disabled = true; $('addError').textContent = '';
  try {
    const { computer } = await api('POST', '/api/pair/claim', { code });
    setPin(computer.id, computer.publicKey);
    const k = await keys();
    $('verifyName').textContent = computer.name;
    $('verifyCode').textContent = await safetyCode(computer.publicKey, k.publicKeyB64);
    $('verifyOk').onclick = () => { show('vList'); loadComputers(); };
    $('verifyBad').onclick = async () => {
      // Códigos diferentes = alguém no meio. Desfaz tudo.
      await api('DELETE', '/api/computers/' + computer.id).catch(() => {});
      delPin(computer.id);
      alert('Associação cancelada. Os códigos tinham de ser iguais; tenta de novo noutra rede.');
      show('vList'); loadComputers();
    };
    show('vVerify');
  } catch (e) {
    $('addError').textContent = e.status === 404 ? 'Código inválido ou expirado.'
      : e.status === 429 ? 'Demasiadas tentativas. Espera uns minutos.' : 'Erro: ' + e.message;
  } finally { $('claim').disabled = false; }
};

// =====================================================================
// Sessão remota (WebRTC)
// =====================================================================
let session = null; // { computerId, pub, id, pc, dc }
let wakeLock = null;

function overlay(text, spin = true) {
  $('overlay').classList.toggle('hidden', !text);
  $('overlayText').textContent = text || '';
  $('overlay').querySelector('.spinner').style.display = spin ? '' : 'none';
}

async function startSession(c) {
  show('vViewer');
  overlay('A ligar a ' + c.name + '…');
  cursor.x = 0.5; cursor.y = 0.5; zoom = 1;
  session = { computerId: c.id, pub: pins()[c.id], name: c.name, id: null };
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  await waitWS();
  wsSend({ type: 'session-request', computerId: c.id });
  session.timeout = setTimeout(() => { if (session && !session.connected) failSession('O Mac não respondeu a tempo.'); }, 25000);
}

function waitIce(pc, ms) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((res) => {
    const t = setTimeout(res, ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
}

async function onSignal(d) {
  const s = session;
  if (d.kind === 'challenge') {
    const pc = new RTCPeerConnection({ iceServers: await iceServers() });
    s.pc = pc;
    pc.addTransceiver('video', { direction: 'recvonly' });
    s.dc = pc.createDataChannel('input', { ordered: true });
    pc.ontrack = (e) => {
      const v = $('video');
      v.srcObject = e.streams[0] || new MediaStream([e.track]);
      v.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (session !== s) return;
      const st = pc.connectionState;
      if (st === 'connected') { s.connected = true; clearTimeout(s.timeout); overlay(null); layout(); }
      else if (st === 'disconnected') overlay('Ligação instável…');
      else if (st === 'failed') failSession('Não foi possível ligar diretamente. Pode ser preciso um servidor TURN (vê o README).');
    };
    await pc.setLocalDescription(await pc.createOffer());
    await waitIce(pc, 4000);
    const sdp = pc.localDescription.sdp;
    const sig = await sign(`ponte-offer|${s.id}|${d.nonce}|${sdp}`);
    wsSend({ type: 'signal', sessionId: s.id, data: { kind: 'offer', sdp, sig } });
    overlay('À espera do Mac…');
  } else if (d.kind === 'answer') {
    const ok = await verify(s.pub, `ponte-answer|${s.id}|${d.sdp}`, d.sig || '');
    if (!ok) throw new Error('A resposta não veio do teu Mac (assinatura inválida). Ligação cancelada.');
    await s.pc.setRemoteDescription({ type: 'answer', sdp: d.sdp });
  }
}

function closeSession(tell = true) {
  const s = session; session = null;
  if (!s) return;
  clearTimeout(s.timeout);
  if (tell && s.id) wsSend({ type: 'session-end', sessionId: s.id, reason: 'terminada' });
  try { s.pc?.close(); } catch {}
  $('video').srcObject = null;
  try { wakeLock?.release(); } catch {} wakeLock = null;
  $('kbd').blur();
}

function failSession(msg) {
  if (!session) return;
  closeSession(false);
  overlay(msg, false);
  setTimeout(() => { if (!session) { show('vList'); loadComputers(); } }, 2500);
}

function sendInput(ev) {
  if (session?.dc?.readyState === 'open') session.dc.send(JSON.stringify(ev));
}

// =====================================================================
// Visualizador: zoom e gestos tipo trackpad
// =====================================================================
const cursor = { x: 0.5, y: 0.5 };
let zoom = 1;

function layout() {
  const stage = $('stage'), v = $('video'), w = $('wrap');
  const W = stage.clientWidth, H = stage.clientHeight;
  const vw = v.videoWidth || 16, vh = v.videoHeight || 10;
  const f = Math.min(W / vw, H / vh);
  const bw = vw * f * zoom, bh = vh * f * zoom;
  const place = (size, view, c) => size <= view ? (view - size) / 2 : Math.min(0, Math.max(view - size, view / 2 - c * size));
  w.style.width = bw + 'px'; w.style.height = bh + 'px';
  w.style.transform = `translate(${place(bw, W, cursor.x)}px, ${place(bh, H, cursor.y)}px)`;
  layout.bw = bw; layout.bh = bh;
}
$('video').addEventListener('loadedmetadata', layout);
$('video').addEventListener('resize', layout);
window.addEventListener('resize', () => setTimeout(layout, 100));

let moveQueued = false;
function queueMove() {
  if (moveQueued) return;
  moveQueued = true;
  requestAnimationFrame(() => {
    moveQueued = false;
    sendInput({ t: 'move', x: cursor.x, y: cursor.y });
    if (zoom > 1) layout();
  });
}

const T = { start: 0, moved: false, fingers: 0, last: null, longT: null, dragging: false, two: null, lastTap: 0, tapT: null };
const stage = $('stage');
const pt = (t) => ({ x: t.clientX, y: t.clientY });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

stage.addEventListener('touchstart', (e) => {
  e.preventDefault();
  const n = e.touches.length;
  T.fingers = Math.max(T.fingers, n);
  if (n === 1) {
    T.start = performance.now(); T.moved = false; T.last = pt(e.touches[0]); T.origin = T.last;
    clearTimeout(T.longT);
    // Toque longo sem mexer = carregar no botão (para arrastar janelas, selecionar texto…)
    T.longT = setTimeout(() => {
      if (!T.moved && T.fingers === 1) { T.dragging = true; sendInput({ t: 'down', b: 'left' }); navigator.vibrate?.(15); toast('A arrastar'); }
    }, 450);
  } else if (n === 2) {
    clearTimeout(T.longT);
    const a = pt(e.touches[0]), b = pt(e.touches[1]);
    T.two = { d0: dist(a, b), m0: mid(a, b), last: mid(a, b), z0: zoom, mode: null, acc: 0 };
  }
}, { passive: false });

stage.addEventListener('touchmove', (e) => {
  e.preventDefault();
  const n = e.touches.length;
  if (n === 1 && T.fingers === 1 && T.last) {
    const p = pt(e.touches[0]);
    const dx = p.x - T.last.x, dy = p.y - T.last.y;
    T.last = p;
    if (!T.moved && dist(p, T.origin) > 6) { T.moved = true; clearTimeout(T.longT); }
    if (!T.moved) return;
    const speed = Math.hypot(dx, dy);
    const accel = 0.9 + Math.min(1.6, speed / 18); // mais rápido = vai mais longe
    const bw = layout.bw || stage.clientWidth, bh = layout.bh || stage.clientHeight;
    cursor.x = Math.min(1, Math.max(0, cursor.x + (dx * accel) / bw));
    cursor.y = Math.min(1, Math.max(0, cursor.y + (dy * accel) / bh));
    queueMove();
  } else if (n === 2 && T.two) {
    const a = pt(e.touches[0]), b = pt(e.touches[1]);
    const d = dist(a, b), m = mid(a, b);
    const t = T.two;
    if (!t.mode) {
      if (Math.abs(d - t.d0) > 30) t.mode = 'pinch';
      else if (dist(m, t.m0) > 10) t.mode = 'scroll';
    }
    if (t.mode === 'pinch') {
      zoom = Math.min(5, Math.max(1, t.z0 * d / t.d0));
      layout();
    } else if (t.mode === 'scroll') {
      t.acc += m.y - t.last.y;
      const steps = Math.trunc(t.acc / 14);
      if (steps) { sendInput({ t: 'scroll', dx: 0, dy: -steps }); t.acc -= steps * 14; }
    }
    t.last = m;
  }
}, { passive: false });

stage.addEventListener('touchend', (e) => {
  e.preventDefault();
  if (e.touches.length > 0) return; // espera que todos os dedos saiam
  clearTimeout(T.longT);
  const dur = performance.now() - T.start;
  const fingers = T.fingers;
  T.fingers = 0;

  if (T.dragging) { T.dragging = false; sendInput({ t: 'up', b: 'left' }); return; }

  if (fingers === 2 && T.two && !T.two.mode && dur < 350) {
    sendInput({ t: 'click', b: 'right' });
  } else if (fingers === 3 && dur < 400) {
    toggleKeyboard();
  } else if (fingers === 1 && !T.moved && dur < 300) {
    // Toque = clique. Dois toques seguidos = duplo clique.
    const now = performance.now();
    if (T.tapT && now - T.lastTap < 280) {
      clearTimeout(T.tapT); T.tapT = null;
      sendInput({ t: 'click', b: 'left', n: 2 });
    } else {
      T.lastTap = now;
      T.tapT = setTimeout(() => { T.tapT = null; sendInput({ t: 'click', b: 'left' }); }, 220);
    }
  }
  T.two = null;
}, { passive: false });
stage.addEventListener('touchcancel', () => {
  clearTimeout(T.longT);
  if (T.dragging) { T.dragging = false; sendInput({ t: 'up', b: 'left' }); }
  T.fingers = 0; T.two = null;
});

// =====================================================================
// Teclado e barra de atalhos
// =====================================================================
const mods = new Set();
const kbd = $('kbd');
const SENTINEL = ' ';
kbd.value = SENTINEL;

function useMods() {
  const m = [...mods];
  mods.clear();
  document.querySelectorAll('#bar [data-mod]').forEach((b) => b.classList.remove('on'));
  return m;
}

function sendKey(k) { sendInput({ t: 'key', k, mods: useMods() }); }

function sendText(s) {
  if (!s) return;
  if (mods.size && s.length === 1 && /[a-zA-Z0-9]/.test(s)) return sendKey(s); // ex.: ⌘ + C
  useMods();
  sendInput({ t: 'text', s });
}

function toggleKeyboard() {
  if (document.activeElement === kbd) kbd.blur();
  else { kbd.value = SENTINEL; kbd.focus(); }
}

kbd.addEventListener('input', () => {
  const v = kbd.value;
  if (v.length < SENTINEL.length) sendKey('Backspace');
  else if (v.startsWith(SENTINEL)) sendText(v.slice(SENTINEL.length));
  else sendText(v);
  kbd.value = SENTINEL;
});
kbd.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendKey('Return'); }
});

document.querySelectorAll('#bar button').forEach((b) => {
  b.addEventListener('touchend', (e) => { e.preventDefault(); b.click(); });
  b.addEventListener('click', () => {
    if (b.dataset.mod) {
      const m = b.dataset.mod;
      if (mods.has(m)) mods.delete(m); else mods.add(m);
      b.classList.toggle('on', mods.has(m));
    } else if (b.dataset.key) {
      sendKey(b.dataset.key);
    } else if (b.dataset.act === 'kbd') {
      toggleKeyboard();
    } else if (b.dataset.act === 'rclick') {
      sendInput({ t: 'click', b: 'right' });
    } else if (b.dataset.act === 'close') {
      closeSession(true); show('vList'); loadComputers();
    }
  });
});

// =====================================================================
// Arranque
// =====================================================================
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { connectWS(); if (!session) loadComputers(); }
});

(async function boot() {
  if (!window.isSecureContext || !crypto.subtle) {
    document.body.innerHTML = '<p style="padding:24px">O Ponte precisa de HTTPS para funcionar.</p>';
    return;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  $('install').classList.toggle('hidden', !!standalone || !/iPhone|iPad/.test(navigator.userAgent));
  try {
    await ensureRegistered();
    await api('GET', '/api/me'); // confirma que o servidor ainda conhece este telemóvel (re-regista se não)
  } catch (e) { showNet('Não consegui ligar ao servidor: ' + e.message); }
  $('meName').textContent = 'Este aparelho: ' + (LS.get('name') || deviceName());
  $('meName').onclick = async () => {
    const n = prompt('Nome deste telemóvel', LS.get('name') || deviceName());
    if (!n) return;
    try { await api('PATCH', '/api/me', { name: n }); LS.set('name', n.trim().slice(0, 60)); $('meName').textContent = 'Este aparelho: ' + LS.get('name'); }
    catch (e) { toast(e.message); }
  };
  show('vList');
  connectWS();
})();
