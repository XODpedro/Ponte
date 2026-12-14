// Configuração persistente do agente (ficheiro JSON na pasta de dados da app).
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
  // 0600: só o teu utilizador lê (tem o token e a chave privada).
  fs.writeFileSync(file(), JSON.stringify(cache, null, 2), { mode: 0o600 });
  return cache;
}

module.exports = { load, save };
