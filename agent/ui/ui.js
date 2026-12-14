const $ = (id) => document.getElementById(id);
let S = null;
let timer = null;

const CONN = { online: 'Online', connecting: 'Connecting…', offline: 'Offline', error: 'Error' };

function fmtCode(c) { return c.slice(0, 4) + '-' + c.slice(4); }

function render(s) {
  S = s;
  $('conn').textContent = CONN[s.connection] || s.connection;
  $('conn').className = 'pill ' + s.connection;

  $('setup').classList.toggle('hidden', s.registered && !!s.serverUrl);
  $('main').classList.toggle('hidden', !(s.registered && s.serverUrl));
  if (!$('server').value) $('server').value = s.serverUrl;
  if (document.activeElement !== $('name')) $('name').value = s.computerName;
  $('serverInfo').textContent = s.serverUrl;

  $('session').classList.toggle('hidden', !s.session);
  if (s.session) $('sessionText').textContent = `${s.session.phoneName} · ${s.session.status === 'connected' ? 'connected' : s.session.status}`;

  $('noPhone').classList.toggle('hidden', !!s.phone);
  $('phoneBox').classList.toggle('hidden', !s.phone);
  if (s.phone) { $('phoneName').textContent = s.phone.name; $('safety').textContent = s.safetyCode; }

  const hasCode = s.code && s.code.expiresAt > Date.now();
  $('codeBox').classList.toggle('hidden', !hasCode);
  $('genCode').classList.toggle('hidden', !!hasCode);
  $('codeTitle').textContent = s.phone ? 'Switch phone' : 'Pair a phone';
  $('genCode').textContent = s.phone ? 'Generate code for another phone' : 'Generate code';
  if (hasCode) {
    $('code').textContent = fmtCode(s.code.code);
    $('codeWarn').textContent = s.phone ? `Once this code is used, ${s.phone.name} will lose access.` : '';
    tick();
  }

  const scr = s.permissions.screen === 'granted';
  $('permScreen').textContent = scr ? '✓ On' : 'Turn on';
  $('permScreen').classList.toggle('ok', scr);
  $('permAx').textContent = s.permissions.accessibility ? '✓ On' : 'Turn on';
  $('permAx').classList.toggle('ok', s.permissions.accessibility);
  $('login').checked = s.openAtLogin;

  $('error').textContent = s.error || '';
  $('error').classList.toggle('hidden', !s.error);
}

function tick() {
  clearInterval(timer);
  const upd = () => {
    if (!S || !S.code) return clearInterval(timer);
    const left = Math.max(0, Math.round((S.code.expiresAt - Date.now()) / 1000));
    $('codeTimer').textContent = left ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Expired';
    if (!left) { clearInterval(timer); S.code = null; render(S); }
  };
  upd(); timer = setInterval(upd, 1000);
}

async function run(btn, fn) {
  if (btn) btn.disabled = true;
  try { const r = await fn(); if (r && r.connection) render(r); }
  catch (e) { $('error').textContent = e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); $('error').classList.remove('hidden'); }
  finally { if (btn) btn.disabled = false; }
}

$('saveServer').onclick = () => run($('saveServer'), () => window.ponte.setServer($('server').value));
$('genCode').onclick = () => run($('genCode'), () => window.ponte.generateCode());
$('cancelCode').onclick = () => run(null, () => window.ponte.cancelCode());
$('unpair').onclick = () => {
  if (confirm(`Unpair ${S.phone.name}? That phone will no longer be able to control this Mac.`)) {
    run($('unpair'), () => window.ponte.unpair());
  }
};
$('endSession').onclick = () => run(null, () => window.ponte.endSession());
$('permScreen').onclick = () => window.ponte.openPermission('screen');
$('permAx').onclick = () => window.ponte.openPermission('accessibility');
$('login').onchange = (e) => window.ponte.setOpenAtLogin(e.target.checked);
$('name').onchange = (e) => run(null, () => window.ponte.rename(e.target.value));
$('name').onkeydown = (e) => { if (e.key === 'Enter') e.target.blur(); };

window.ponte.onState(render);
window.ponte.state().then(render);
// Permissions can change in System Settings: refresh every now and then.
setInterval(() => window.ponte.state().then(render), 3000);
