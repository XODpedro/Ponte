// Ponte — Mac agent.
// Stays connected to the server, shows pairing codes and,
// when the paired phone asks, streams the screen and receives mouse/keyboard input.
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

let input = null;          // loaded after "ready"
let tray = null;
let win = null;            // settings window
let streamer = null;       // hidden window that handles WebRTC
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
  // The server no longer knows this Mac: register it again and retry the request once.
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
    console.warn('Registration lost on the server — registering this Mac again');
    store.save({ deviceId: null, token: null, phone: null });
    await ensureRegistered();
    state.error = null;
    state.code = null;
    reconnectNow();
    notify('Ponte', 'This Mac was registered again. Generate a code to pair your phone again.');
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

// ---------------- registration ----------------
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
    // The phone's key is pinned locally at pairing time.
    // If the server ever says otherwise, we don't trust it.
    if (c.phone && c.phone.id === r.phone.id && c.phone.publicKey !== r.phone.publicKey) {
      state.error = 'The phone\'s key changed on the server. Pair again.';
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
    // If "ready" doesn't arrive within 12 s, check the registration over HTTP (re-register if needed).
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
    if (code === 4003) {            // token rejected: registration lost on the server
      ws = null;
      emit();
      reRegister().catch((e) => {
        state.error = 'Could not register again: ' + e.message;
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
      // The server no longer knows this Mac (the "close" may not get through the proxy).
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
      notify('Ponte', `Paired with ${msg.phone.name}. Check the verification code.`);
      showWindow();
      break;

    case 'unpaired-by-phone':
      store.save({ phone: null });
      endSession('desassociado');
      emit();
      notify('Ponte', 'The phone removed this Mac.');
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
    console.warn('Invalid signature — request rejected');
    return wsSend({ type: 'session-end', sessionId, reason: 'assinatura_invalida' });
  }

  if (!permissions().screen || permissions().screen !== 'granted') {
    notify('Ponte', 'The Screen Recording permission is missing.');
  }

  // Wakes the display if it is off.
  execFile('caffeinate', ['-u', '-t', '5'], () => {});

  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  if (!sources.length) return wsSend({ type: 'session-end', sessionId, reason: 'sem_ecra' });

  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  try { iceServers = (await api('GET', '/api/ice')).iceServers; } catch {}

  endSession('nova_sessao', false);
  state.session = { id: sessionId, phoneName: c.phone.name, status: 'connecting' };
  emit();
  ensureStreamer().webContents.send('start', { sessionId, sdp: data.sdp, sourceId: sources[0].id, iceServers });
}

// ---------------- streaming window ----------------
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
    notify('Ponte', `${state.session.phoneName} is controlling this Mac.`);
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

// ---------------- settings window ----------------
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
  if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error('Invalid address');
  const changed = url !== cfg().serverUrl;
  store.save({ serverUrl: url, ...(changed ? { deviceId: null, token: null, phone: null } : {}) });
  state.error = null;
  try { await ensureRegistered(); } catch (e) { state.error = 'Could not register: ' + e.message; emit(); throw e; }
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
    systemPreferences.isTrustedAccessibilityClient(true); // shows the macOS prompt
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  } else {
    desktopCapturer.getSources({ types: ['screen'] }).catch(() => {}); // triggers the prompt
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
  const status = s.session ? `Being controlled by ${s.session.phoneName}` :
    s.connection === 'online' ? (s.phone ? `Ready · ${s.phone.name}` : 'Ready · no phone') :
    s.connection === 'connecting' ? 'Connecting…' : 'Offline';
  tray.setToolTip(`Ponte — ${status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: status, enabled: false },
    ...(s.session ? [{ label: 'End session', click: () => endSession('terminada_no_mac') }] : []),
    { type: 'separator' },
    { label: 'Open Ponte…', click: showWindow },
    { label: 'Quit', click: () => { app.isQuitting = true; app.quit(); } },
  ]));
}

// ---------------- startup ----------------
app.whenReady().then(async () => {
  input = require('./src/input');
  if (process.platform === 'darwin' && app.dock) app.dock.hide();

  // For getDisplayMedia (alternative): always share the main display without asking.
  session.defaultSession.setDisplayMediaRequestHandler((_req, cb) => {
    desktopCapturer.getSources({ types: ['screen'] })
      .then((s) => cb(s.length ? { video: s[0] } : {}))
      .catch(() => cb({}));
  });

  // Prevents the Mac from going to sleep on its own while Ponte is open
  // (the display may turn off; with the lid closed macOS sleeps anyway).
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
app.on('window-all-closed', (e) => { /* keeps running in the menu bar */ });
app.on('before-quit', () => { app.isQuitting = true; endSession('mac_fechou'); });
