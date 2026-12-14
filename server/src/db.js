// Base de dados: Turso (libSQL) na cloud, para os dados sobreviverem a reinícios do servidor.
// Sem TURSO_DATABASE_URL usa um ficheiro SQLite local (bom para testar em casa).
const path = require('path');
const fs = require('fs');
const { createClient } = require('@libsql/client');

function makeClient() {
  if (process.env.TURSO_DATABASE_URL) {
    return createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  }
  const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  fs.mkdirSync(dir, { recursive: true });
  console.warn('[db] TURSO_DATABASE_URL não definido — a usar ficheiro local (os dados perdem-se se o disco for apagado)');
  return createClient({ url: 'file:' + path.join(dir, 'ponte.db') });
}

const client = makeClient();

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS devices (
     id          TEXT PRIMARY KEY,
     type        TEXT NOT NULL CHECK (type IN ('computer', 'phone')),
     name        TEXT NOT NULL,
     token_hash  TEXT NOT NULL,
     public_key  TEXT NOT NULL,
     created_at  INTEGER NOT NULL,
     last_seen   INTEGER
   )`,
  // computer_id é a chave primária: um computador só pode ter UM telemóvel.
  `CREATE TABLE IF NOT EXISTS pairings (
     computer_id TEXT PRIMARY KEY,
     phone_id    TEXT NOT NULL,
     paired_at   INTEGER NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_pairings_phone ON pairings(phone_id)',
  // Um código ativo de cada vez por computador.
  `CREATE TABLE IF NOT EXISTS pair_codes (
     code        TEXT PRIMARY KEY,
     computer_id TEXT NOT NULL UNIQUE,
     expires_at  INTEGER NOT NULL
   )`,
];

async function init() {
  await client.batch(SCHEMA, 'write');
}

const one = async (sql, args = []) => (await client.execute({ sql, args })).rows[0] || null;
const all = async (sql, args = []) => (await client.execute({ sql, args })).rows;
const run = (sql, args = []) => client.execute({ sql, args });

const q = {
  insertDevice: (d) => run(
    'INSERT INTO devices (id, type, name, token_hash, public_key, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [d.id, d.type, d.name, d.token_hash, d.public_key, d.created_at]),
  getDevice: (id) => one('SELECT * FROM devices WHERE id = ?', [id]),
  touchDevice: (t, id) => run('UPDATE devices SET last_seen = ? WHERE id = ?', [t, id]),
  renameDevice: (name, id) => run('UPDATE devices SET name = ? WHERE id = ?', [name, id]),

  deleteCodeForComputer: (cid) => run('DELETE FROM pair_codes WHERE computer_id = ?', [cid]),
  insertCode: (code, cid, exp) => run('INSERT INTO pair_codes (code, computer_id, expires_at) VALUES (?, ?, ?)', [code, cid, exp]),
  purgeCodes: (now) => run('DELETE FROM pair_codes WHERE expires_at < ?', [now]),

  getPairing: (cid) => one('SELECT * FROM pairings WHERE computer_id = ?', [cid]),
  deletePairing: (cid) => run('DELETE FROM pairings WHERE computer_id = ?', [cid]),
  computersOfPhone: (pid) => all(
    `SELECT d.id, d.name, d.public_key, d.last_seen, p.paired_at
     FROM pairings p JOIN devices d ON d.id = p.computer_id
     WHERE p.phone_id = ? ORDER BY p.paired_at DESC`, [pid]),

  // Usa um código numa transação: lê, apaga (uso único) e associa.
  async claimCode(code, phoneId, now) {
    const tx = await client.transaction('write');
    try {
      const row = (await tx.execute({ sql: 'SELECT * FROM pair_codes WHERE code = ?', args: [code] })).rows[0];
      if (!row || row.expires_at < now) { await tx.rollback(); return null; }
      await tx.execute({ sql: 'DELETE FROM pair_codes WHERE code = ?', args: [code] });
      const prev = (await tx.execute({ sql: 'SELECT phone_id FROM pairings WHERE computer_id = ?', args: [row.computer_id] })).rows[0];
      await tx.execute({
        sql: `INSERT INTO pairings (computer_id, phone_id, paired_at) VALUES (?, ?, ?)
              ON CONFLICT(computer_id) DO UPDATE SET phone_id = excluded.phone_id, paired_at = excluded.paired_at`,
        args: [row.computer_id, phoneId, now],
      });
      await tx.commit();
      return { computerId: row.computer_id, previousPhone: prev ? prev.phone_id : null };
    } catch (e) {
      try { await tx.rollback(); } catch {}
      throw e;
    } finally {
      tx.close();
    }
  },
};

module.exports = { client, init, q };
