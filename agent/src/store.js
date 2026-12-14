// Persistent agent configuration (JSON file in the app's data folder).
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const file = () => path.join(app.getPath('userData'), 'ponte.json');
let cache = null;

function load() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { cache = {}; }
  return cache;
}

function save(patch) {
  cache = { ...load(), ...patch };
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  // 0600: only your user can read it (it holds the token and the private key).
  fs.writeFileSync(file(), JSON.stringify(cache, null, 2), { mode: 0o600 });
  return cache;
}

module.exports = { load, save };
