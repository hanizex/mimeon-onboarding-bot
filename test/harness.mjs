// Test harness: D1 on node:sqlite, R2 in memory, Telegram and the account service stubbed.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resetConfigCache } from '../src/lib.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const norm = (v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);

class Stmt {
  constructor(db, sql, args) { this.db = db; this.sql = sql; this.args = args || []; }
  bind(...a) { return new Stmt(this.db, this.sql, a.map(norm)); }
  _exec() {
    const st = this.db.prepare(this.sql);
    if (st.columns().length) {
      const rows = st.all(...this.args).map((r) => Object.assign({}, r));
      return { results: rows, meta: { changes: /^\s*(insert|update|delete)/i.test(this.sql) ? rows.length : 0, last_row_id: 0 } };
    }
    const r = st.run(...this.args);
    return { results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async run() { return this._exec(); }
  async all() { return this._exec(); }
  async first(col) { const r = this._exec().results[0]; return r == null ? null : col ? r[col] : r; }
}

class D1 {
  constructor() { this.db = new DatabaseSync(':memory:'); }
  prepare(sql) { return new Stmt(this.db, sql); }
  async batch(list) {
    this.db.exec('BEGIN');
    try { const out = list.map((s) => s._exec()); this.db.exec('COMMIT'); return out; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  exec(sql) { this.db.exec(sql); }
}

export function makeEnv(opts) {
  opts = opts || {};
  resetConfigCache();
  const db = new D1();
  for (const f of readdirSync(join(ROOT, 'migrations')).filter((f) => f >= '0101').sort()) db.exec(readFileSync(join(ROOT, 'migrations', f), 'utf8'));
  for (const f of ['_base.json', 'alpha.json']) {
    const c = JSON.parse(readFileSync(join(ROOT, 'experiments', f), 'utf8'));
    db.db.prepare('INSERT INTO experiments (code, config, updated_at) VALUES (?, ?, ?)').run(c.code, JSON.stringify(c), 'now');
  }
  const r2 = new Map();
  const sessions = opts.sessions || {};
  return {
    DB: db, BOT_TOKEN: '123:TEST', TG_SECRET: 's3cret', OWNER_CHAT_ID: '1000', R2_PREFIX: 'test/', ADMIN_SERVICES: 'claude-tester',
    FILES: {
      put: async (k, v) => { r2.set(k, v); }, get: async (k) => (r2.has(k) ? { body: r2.get(k) } : null), delete: async (k) => { r2.delete(k); }, _map: r2
    },
    ACCOUNT: { fetch: async (url, init) => { const s = sessions[init.headers['x-session']]; return s ? Response.json(s) : Response.json({ error: 'no_session' }, { status: 401 }); } }
  };
}

// Telegram stub: records every call; message ids count up.
export function stubTelegram() {
  const calls = [];
  let id = 500;
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3]));
    const method = url.split('/').pop();
    const body = init && init.body ? JSON.parse(init.body) : {};
    calls.push({ method, body });
    if (method === 'getFile') return Response.json({ ok: true, result: { file_path: 'photos/x.jpg', file_size: 3 } });
    return Response.json({ ok: true, result: { message_id: ++id } });
  };
  calls.sent = (chat) => calls.filter((c) => c.method === 'sendMessage' && (chat == null || String(c.body.chat_id) === String(chat)));
  calls.last = (chat) => { const s = calls.sent(chat); return s[s.length - 1]; };
  calls.clear = () => { calls.length = 0; };
  return calls;
}

let uid = 1;
export const msg = (from, text, extra) => ({ update_id: uid++, message: Object.assign({ message_id: uid, from: { id: from, first_name: 'U' + from }, chat: { id: from, type: 'private' }, text }, extra || {}) });
export const cb = (from, data) => ({ update_id: uid++, callback_query: { id: 'cb' + uid, from: { id: from, first_name: 'U' + from }, message: { chat: { id: from } }, data } });
