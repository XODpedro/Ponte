// Recebe eventos do telemóvel e controla o rato e o teclado do Mac.
// Requer a permissão de Acessibilidade em Definições > Privacidade e segurança.
const { screen } = require('electron');
const { mouse, keyboard, Key, Button, Point } = require('@nut-tree-fork/nut-js');

mouse.config.autoDelayMs = 0;
mouse.config.mouseSpeed = 100000;
keyboard.config.autoDelayMs = 0;

const K = (...names) => names.map((n) => Key[n]).find((k) => k !== undefined);

const MODS = {
  cmd: K('LeftCmd', 'LeftSuper', 'LeftWin'),
  alt: K('LeftAlt'),
  ctrl: K('LeftControl'),
  shift: K('LeftShift'),
};

const NAMED = {
  Return: K('Enter', 'Return'), Enter: K('Enter', 'Return'),
  Backspace: K('Backspace'), Delete: K('Delete'), Tab: K('Tab'), Escape: K('Escape'),
  Space: K('Space'), Up: K('Up'), Down: K('Down'), Left: K('Left'), Right: K('Right'),
  Home: K('Home'), End: K('End'), PageUp: K('PageUp'), PageDown: K('PageDown'),
};
for (let i = 1; i <= 12; i++) NAMED['F' + i] = K('F' + i);

function keyFor(name) {
  if (NAMED[name] !== undefined) return NAMED[name];
  if (/^[a-zA-Z]$/.test(name)) return Key[name.toUpperCase()];
  if (/^[0-9]$/.test(name)) return K('Num' + name, 'Digit' + name);
  return undefined;
}

const BTN = { left: Button.LEFT, right: Button.RIGHT, middle: Button.MIDDLE };

function toScreen(x, y) {
  const b = screen.getPrimaryDisplay().bounds;
  const cx = Math.min(1, Math.max(0, Number(x) || 0));
  const cy = Math.min(1, Math.max(0, Number(y) || 0));
  return new Point(Math.round(b.x + cx * (b.width - 1)), Math.round(b.y + cy * (b.height - 1)));
}

// Fila: os eventos correm por ordem; movimentos seguidos fundem-se no mais recente.
let queue = [];
let running = false;
const held = new Set();

async function handle(ev) {
  switch (ev.t) {
    case 'move':
      await mouse.setPosition(toScreen(ev.x, ev.y));
      break;
    case 'down': {
      const b = BTN[ev.b] ?? Button.LEFT;
      if (ev.x !== undefined) await mouse.setPosition(toScreen(ev.x, ev.y));
      await mouse.pressButton(b); held.add(b);
      break;
    }
    case 'up': {
      const b = BTN[ev.b] ?? Button.LEFT;
      if (ev.x !== undefined) await mouse.setPosition(toScreen(ev.x, ev.y));
      await mouse.releaseButton(b); held.delete(b);
      break;
    }
    case 'click': {
      const b = BTN[ev.b] ?? Button.LEFT;
      if (ev.x !== undefined) await mouse.setPosition(toScreen(ev.x, ev.y));
      if (ev.n === 2) await mouse.doubleClick(b); else await mouse.click(b);
      break;
    }
    case 'scroll': {
      const dy = Math.max(-50, Math.min(50, Math.round(Number(ev.dy) || 0)));
      const dx = Math.max(-50, Math.min(50, Math.round(Number(ev.dx) || 0)));
      if (dy > 0) await mouse.scrollDown(dy); else if (dy < 0) await mouse.scrollUp(-dy);
      if (dx > 0) await mouse.scrollRight(dx); else if (dx < 0) await mouse.scrollLeft(-dx);
      break;
    }
    case 'text':
      if (typeof ev.s === 'string' && ev.s.length && ev.s.length <= 2000) await keyboard.type(ev.s);
      break;
    case 'key': {
      const main = keyFor(String(ev.k));
      if (main === undefined) break;
      const mods = (Array.isArray(ev.mods) ? ev.mods : []).map((m) => MODS[m]).filter((k) => k !== undefined);
      const all = [...mods, main];
      await keyboard.pressKey(...all);
      await keyboard.releaseKey(...all.reverse());
      break;
    }
  }
}

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const ev = queue.shift();
    try { await handle(ev); } catch (e) { console.error('input', ev.t, e.message); }
  }
  running = false;
}

function push(raw) {
  let ev;
  try { ev = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return; }
  if (!ev || typeof ev.t !== 'string') return;
  if (ev.t === 'move' && queue.length && queue[queue.length - 1].t === 'move') queue[queue.length - 1] = ev;
  else queue.push(ev);
  if (queue.length > 500) queue = queue.slice(-200);
  pump();
}

// No fim de uma sessão larga botões que tenham ficado carregados.
async function releaseAll() {
  queue = [];
  for (const b of held) { try { await mouse.releaseButton(b); } catch {} }
  held.clear();
}

module.exports = { push, releaseAll };
