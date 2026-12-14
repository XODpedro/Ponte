// Ponte — agente do Mac.
// Mantém-se ligado ao servidor, mostra códigos de emparelhamento e,
// quando o telemóvel associado pede, transmite o ecrã e recebe rato/teclado.
const {
  app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, desktopCapturer,
  powerSaveBlocker, systemPreferences, shell, Notification, session,
} = require('electron');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const WebSocket = require('ws');
const store = require('./src/store');
const pcrypto = require('./src/crypto');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let input = null;          // carregado depois de "ready"
let tray = null;
let win = null;            // janela de definições
let streamer = null;       // janela escondida que faz o WebRTC
let ws = null;
let wsRetry = 1000;
let pingTimer = null;

const state = {
  connection: 'offline',   // offline | connecting | online | error
  error: null,
  code: null,              // { code, expiresAt }
  session: null,           // { id, phoneName, status }
};

const pending = new Map(); // sessionId -> { nonce }

// ---------------- util ----------------
const cfg = () => store.load();
const apiBase = () => (cfg().serverUrl || '').replace(/\/+$/, '');

async function api(method, p, body, retried = false) {
  const res = await fetch(apiBase() + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cfg().token ? { Authorization: `Bearer ${cfg().token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  // O servidor já não conhece este Mac: regista-o de novo e repete o pedido uma vez.
  if (res.status === 401 && !retried && p !== '/api/devices') {
    await reRegister();
    return api(method, p, body, true);
  }
  if (!res.ok) { const e = new Error(data.error || `HTTP ${res.status}`); e.status = res.status; throw e; }
  return data;
}

let reRegistering = null;
function reRegister() {
  if (reRegistering) return reRegistering;
  reRegistering = (async () => {
    console.warn('Registo perdido no servidor — a registar este Mac de novo');
    store.save({ deviceId: null, token: null, phone: null });
    await ensureRegistered();
    state.error = null;
    state.code = null;
    reconnectNow();
    notify('Ponte', 'Este Mac foi registado de novo. Gera um código para voltar a associar o telemóvel.');
  })().finally(() => { reRegistering = null; });
  return reRegistering;
}

function reconnectNow() {
  clearTimeout(connect.timer);
  clearInterval(pingTimer);
  if (ws) { ws.removeAllListeners('close'); try { ws.terminate(); } catch {} ws = null; }
  wsRetry = 1000;
  connect();
}

function permissions() {
  return {
    screen: systemPreferences.getMediaAccessStatus('screen'),
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
  };
}

function publicState() {
  const c = cfg();
  return {
    serverUrl: c.serverUrl || '',
    registered: !!c.deviceId,
    computerName: c.name || os.hostname(),
    connection: state.connection,
    error: state.error,
    code: state.code,
    phone: c.phone ? { name: c.phone.name, pairedAt: c.phone.pairedAt } : null,
    safetyCode: c.phone ? pcrypto.safetyCode(c.publicKeyB64, c.phone.publicKey) : null,
    session: state.session,
    permissions: permissions(),
    openAtLogin: app.getLoginItemSettings().openAtLogin,
  };
}

function emit() {
  if (win && !win.isDestroyed()) win.webContents.send('state', publicState());
  updateTray();
}

function notify(title, body) {
  if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
}

// ---------------- registo ----------------
async function ensureRegistered() {
  let c = cfg();
  if (!c.privateKeyPem) c = store.save(pcrypto.generateKeys());
  if (c.deviceId && c.token) return;
  const name = c.name || os.hostname().replace(/\.local$/, '');
  const r = await api('POST', '/api/devices', { type: 'computer', name, publicKey: c.publicKeyB64 });
  store.save({ deviceId: r.deviceId, token: r.token, name });
}

async function refreshPairing() {
  try {
    const r = await api('GET', '/api/pairing');
    const c = cfg();
    if (!r.phone) { if (c.phone) store.save({ phone: null }); return; }
    // A chave do telemóvel fica fixada localmente no momento do emparelhamento.
    // Se o servidor alguma vez disser outra coisa, desconfiamos.
    if (c.phone && c.phone.id === r.phone.id && c.phone.publicKey !== r.phone.publicKey) {
      state.error = 'A chave do telemóvel mudou no servidor. Emparelha de novo.';
      store.save({ phone: null });
      return;
    }
    if (!c.phone || c.phone.id !== r.phone.id) store.save({ phone: r.phone });
  } catch (e) { console.error('pairing', e.message); }
}

// ---------------- WebSocket ----------------
function connect() {
  clearTimeout(connect.timer);
  if (!apiBase() || !cfg().token) return;
  state.connection = 'connecting'; emit();

  const url = apiBase().replace(/^http/, 'ws') + '/ws';
  ws = new WebSocket(url);

  const sock = ws;
  ws.on('open', () => {
    sock.send(JSON.stringify({ type: 'auth', token: cfg().token }));
    // Se em 12 s não chegar "ready", confirma o registo por HTTP (re-regista se preciso).
    clearTimeout(connect.guard);
    connect.guard = setTimeout(async () => {
      if (ws !== sock || state.connection === 'online') return;
      try { await api('GET', '/api/me'); } catch {}
      if (ws === sock && state.connection !== 'online') { try { sock.terminate(); } catch {} }
    }, 12000);
  });

  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    onMessage(msg).catch((e) => console.error('msg', msg.type, e));
  });

  ws.on('close', (code) => {
    clearInterval(pingTimer);
    state.connection = 'offline';
    endSession('ligacao_perdida');
    if (code === 4003) {            // token rejeitado: registo perdido no servidor
      ws = null;
      emit();
      reRegister().catch((e) => {
        state.error = 'Não consegui registar de novo: ' + e.message;
        emit();
        connect.timer = setTimeout(() => reRegister().catch(() => {}), 15000);
      });
      return;
    }
    emit();
    connect.timer = setTimeout(connect, wsRetry);
    wsRetry = Math.min(wsRetry * 2, 30000);
  });

  ws.on('error', (e) => { state.error = e.message; });
}

function wsSend(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

async function onMessage(msg) {
  switch (msg.type) {
    case 'auth-error':
      // O servidor já não conhece este Mac (o "close" pode não chegar através do proxy).
      if (msg.code === 4003) { await reRegister(); }
      else if (ws) { try { ws.terminate(); } catch {} }
      break;

    case 'ready':
      wsRetry = 1000;
      state.connection = 'online'; state.error = null;
      clearInterval(pingTimer);
      pingTimer = setInterval(() => wsSend({ type: 'ping' }), 30000);
      await refreshPairing();
      emit();
      break;

    case 'paired':
      store.save({ phone: { ...msg.phone, pairedAt: Date.now() } });
      state.code = null;
      emit();
      notify('Ponte', `Associado a ${msg.phone.name}. Confirma o código de verificação.`);
      showWindow();
      break;

    case 'unpaired-by-phone':
      store.save({ phone: null });
      endSession('desassociado');
      emit();
      notify('Ponte', 'O telemóvel removeu este Mac.');
      break;

    case 'session-request': {
      const phone = cfg().phone;
      if (!phone || phone.id !== msg.phoneId) {
        await refreshPairing();
        const p2 = cfg().phone;
        if (!p2 || p2.id !== msg.phoneId) {
          return wsSend({ type: 'session-end', sessionId: msg.sessionId, reason: 'nao_associado' });
        }
      }
      const nonce = pcrypto.nonce();
      pending.set(msg.sessionId, { nonce, at: Date.now() });
      wsSend({ type: 'signal', sessionId: msg.sessionId, data: { kind: 'challenge', nonce } });
      break;
    }

    case 'signal':
      await onSignal(msg.sessionId, msg.data || {});
      break;

    case 'session-end':
      if (state.session && state.session.id === msg.sessionId) endSession(msg.reason, false);
      pending.delete(msg.sessionId);
      break;
  }
}

async function onSignal(sessionId, data) {
  if (data.kind !== 'offer') return;
  const p = pending.get(sessionId);
  pending.delete(sessionId);
  const c = cfg();
  if (!p || Date.now() - p.at > 60000 || !c.phone) return;

  const ok = typeof data.sdp === 'string' && typeof data.sig === 'string' &&
    pcrypto.verify(c.phone.publicKey, `ponte-offer|${sessionId}|${p.nonce}|${data.sdp}`, data.sig);
  if (!ok) {
    console.warn('Assinatura inválida — pedido recusado');
    return wsSend({ type: 'session-end', sessionId, reason: 'assinatura_invalida' });
  }

  if (!permissions().screen || permissions().screen !== 'granted') {
    notify('Ponte', 'Falta a permissão de Gravação de ecrã.');
  }

  // Acorda o ecrã se estiver apagado.
  execFile('caffeinate', ['-u', '-t', '5'], () => {});

  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  if (!sources.length) return wsSend({ type: 'session-end', sessionId, reason: 'sem_ecra' });

  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  try { iceServers = (await api('GET', '/api/ice')).iceServers; } catch {}

  endSession('nova_sessao', false);
  state.session = { id: sessionId, phoneName: c.phone.name, status: 'a ligar' };
  emit();
  ensureStreamer().webContents.send('start', { sessionId, sdp: data.sdp, sourceId: sources[0].id, iceServers });
}

// ---------------- janela de streaming ----------------
function ensureStreamer() {
  if (streamer && !streamer.isDestroyed()) return streamer;
  streamer = new BrowserWindow({
    show: false, width: 200, height: 200,
    webPreferences: {
      preload: path.join(__dirname, 'preload-stream.js'),
      contextIsolation: true, sandbox: false, backgroundThrottling: false,
    },
  });
  streamer.loadFile(path.join(__dirname, 'ui', 'stream.html'));
  return streamer;
}

ipcMain.on('stream:answer', (_e, { sessionId, sdp }) => {
  if (!state.session || state.session.id !== sessionId) return;
  const sig = pcrypto.sign(cfg().privateKeyPem, `ponte-answer|${sessionId}|${sdp}`);
  wsSend({ type: 'signal', sessionId, data: { kind: 'answer', sdp, sig } });
});

ipcMain.on('stream:state', (_e, { sessionId, status }) => {
  if (!state.session || state.session.id !== sessionId) return;
  state.session.status = status;
  if (status === 'connected') {
    startDisplayKeepAwake();
    notify('Ponte', `${state.session.phoneName} está a controlar este Mac.`);
  }
  if (status === 'failed' || status === 'closed') endSession(status);
  emit();
});

ipcMain.on('stream:input', (_e, data) => {
  if (state.session && state.session.status === 'connected' && input) input.push(data);
});

let displayBlocker = null;
function startDisplayKeepAwake() {
  if (displayBlocker === null) displayBlocker = powerSaveBlocker.start('prevent-display-sleep');
}

function endSession(reason, tellServer = true) {
  if (!state.session) return;
  const id = state.session.id;
  state.session = null;
  if (tellServer) wsSend({ type: 'session-end', sessionId: id, reason });
  if (streamer && !streamer.isDestroyed()) streamer.webContents.send('stop');
  if (displayBlocker !== null) { powerSaveBlocker.stop(displayBlocker); displayBlocker = null; }
  if (input) input.releaseAll();
  emit();
}

// ---------------- janela de definições ----------------
function showWindow() {
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return; }
  win = new BrowserWindow({
    width: 420, height: 640, resizable: false, title: 'Ponte',
    titleBarStyle: 'hiddenInset', backgroundColor: '#0f1115',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.on('closed', () => { win = null; });
}

ipcMain.handle('ui:state', () => publicState());

ipcMain.handle('ui:setServer', async (_e, url) => {
  url = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error('Endereço inválido');
  const changed = url !== cfg().serverUrl;
  store.save({ serverUrl: url, ...(changed ? { deviceId: null, token: null, phone: null } : {}) });
  state.error = null;
  try { await ensureRegistered(); } catch (e) { state.error = 'Não consegui registar: ' + e.message; emit(); throw e; }
  if (ws) { ws.removeAllListeners('close'); ws.close(); ws = null; }
  connect();
  return publicState();
});

ipcMain.handle('ui:rename', async (_e, name) => {
  name = String(name || '').trim().slice(0, 60);
  if (!name) return publicState();
  await api('PATCH', '/api/me', { name });
  store.save({ name });
  emit();
  return publicState();
});

ipcMain.handle('ui:generateCode', async () => {
  state.code = await api('POST', '/api/pair/code');
  emit();
  return state.code;
});

ipcMain.handle('ui:cancelCode', async () => {
  state.code = null; emit();
  await api('DELETE', '/api/pair/code').catch(() => {});
});

ipcMain.handle('ui:unpair', async () => {
  await api('DELETE', '/api/pairing');
  endSession('desassociado', false);
  store.save({ phone: null });
  emit();
});

ipcMain.handle('ui:endSession', () => endSession('terminada_no_mac'));

ipcMain.handle('ui:openPermission', (_e, which) => {
  if (which === 'accessibility') {
    systemPreferences.isTrustedAccessibilityClient(true); // mostra o pedido do macOS
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  } else {
    desktopCapturer.getSources({ types: ['screen'] }).catch(() => {}); // provoca o pedido
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  }
});

ipcMain.handle('ui:setOpenAtLogin', (_e, on) => {
  app.setLoginItemSettings({ openAtLogin: !!on, openAsHidden: true });
  emit();
});

// ---------------- tray ----------------
function updateTray() {
  if (!tray) return;
  const s = publicState();
  const status = s.session ? `A ser controlado por ${s.session.phoneName}` :
    s.connection === 'online' ? (s.phone ? `Pronto · ${s.phone.name}` : 'Pronto · sem telemóvel') :
    s.connection === 'connecting' ? 'A ligar…' : 'Offline';
  tray.setToolTip(`Ponte — ${status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: status, enabled: false },
    ...(s.session ? [{ label: 'Terminar sessão', click: () => endSession('terminada_no_mac') }] : []),
    { type: 'separator' },
    { label: 'Abrir Ponte…', click: showWindow },
    { label: 'Sair', click: () => { app.isQuitting = true; app.quit(); } },
  ]));
}

// ---------------- arranque ----------------
app.whenReady().then(async () => {
  input = require('./src/input');
  if (process.platform === 'darwin' && app.dock) app.dock.hide();

  // Para getDisplayMedia (alternativa): partilha sempre o ecrã principal sem perguntar.
  session.defaultSession.setDisplayMediaRequestHandler((_req, cb) => {
    desktopCapturer.getSources({ types: ['screen'] })
      .then((s) => cb(s.length ? { video: s[0] } : {}))
      .catch(() => cb({}));
  });

  // Impede o Mac de adormecer sozinho enquanto o Ponte está aberto
  // (o ecrã pode apagar-se; com a tampa fechada o macOS adormece na mesma).
  powerSaveBlocker.start('prevent-app-suspension');

  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.on('click', () => tray.popUpContextMenu());
  updateTray();

  if (cfg().serverUrl) {
    try { await ensureRegistered(); } catch (e) { state.error = e.message; }
    connect();
  }
  if (!cfg().serverUrl || !cfg().phone) showWindow();
  ensureStreamer();
});

app.on('second-instance', showWindow);
app.on('window-all-closed', (e) => { /* continua na barra de menus */ });
app.on('before-quit', () => { app.isQuitting = true; endSession('mac_fechou'); });
