// Read-only dashboard API, reached only from the site (mykola.pp.ua/api/mimeon/*) through the Pages service binding
// MIMEON. Every request is checked with the site account service (binding ACCOUNT): the owner (superadmin) or a
// service account listed in ADMIN_SERVICES (Claude's tester; owner, 9 Dec 2026). Nothing here changes data.

import { loadConfig, parseJson } from './lib.js';
import { botStats, experimentStats } from './stats.js';

const HEADERS = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex, nofollow' };
const json = (data, status) => new Response(JSON.stringify(data), { status: status || 200, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8' }, HEADERS) });
const PAGE = 50;

function cookie(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}

// -> { who } or null
export async function viewer(req, env) {
  const token = cookie(req, 'mk_s');
  if (!token || !env.ACCOUNT) return null;
  let r;
  try { r = await env.ACCOUNT.fetch('https://account/internal/session', { headers: { 'x-session': token } }); } catch (e) { return null; }
  if (!r.ok) return null;
  const s = await r.json();
  if (s.owner === true) return { who: 'owner' };
  const allowed = String(env.ADMIN_SERVICES || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (s.service && allowed.includes(s.service)) return { who: s.service };
  return null;
}

export async function adminRoute(req, env, url) {
  if (req.method !== 'GET') return json({ error: 'method' }, 405);
  const me = await viewer(req, env);
  if (!me) return json({ error: 'forbidden' }, 403);
  const path = url.pathname.replace(/^\/api\/mimeon/, '').replace(/\/+$/, '') || '/';
  const q = url.searchParams;
  const offset = Math.max(0, parseInt(q.get('offset') || '0', 10) || 0);
  const owner = Number(env.OWNER_CHAT_ID) || 0;
  const cfg = await loadConfig(env);
  const all = (sql, ...b) => env.DB.prepare(sql).bind(...b).all().then((r) => r.results);
  const one = (sql, ...b) => env.DB.prepare(sql).bind(...b).first();

  if (path === '/me') return json({ ok: true, who: me.who, env: env.BOT_ENV || 'production' });

  if (path === '/experiments') {
    const counts = await all('SELECT experiment, COUNT(*) AS n FROM enrollments WHERE tg_id != ? GROUP BY experiment', owner);
    return json({ experiments: Object.values(cfg.exps).map((e) => ({
      code: e.code, title: e.title, status: e.status, default: !!e.default, entries: e.entries || {}, flags: e.flags || {}, flag_rules: e.flag_rules || [],
      onboarding: (e.onboarding || []).map((s) => ({ key: s.key, attr: s.attr || null, options: (s.buttons || []).map((b) => b.value) })),
      rules: (e.rules || []).map((r) => ({ id: r.id, after: r.after, days: r.days, unless: r.unless || [], text: r.text })),
      survey: e.survey ? { key: e.survey.key, questions: (e.survey.questions || []).length } : null,
      participants: (counts.find((c) => c.experiment === e.code) || {}).n || 0
    })) });
  }

  if (path === '/overview') {
    const code = q.get('exp') || (Object.values(cfg.exps).find((e) => e.default) || Object.values(cfg.exps)[0] || {}).code;
    const [bot, exp] = await Promise.all([botStats(env, cfg), code ? experimentStats(env, cfg, code) : null]);
    return json({ bot: bot, experiment: exp });
  }

  if (path === '/participants') {
    const exp = q.get('exp');
    const rows = await all(
      'SELECT p.tg_id, p.username, p.first_name, p.blocked_at, p.last_seen_at, e.id AS enrollment_id, e.experiment, e.channel, e.status, e.step, e.attrs, ' +
      'e.reminders, e.started_at, e.activated_at, (SELECT status FROM surveys s WHERE s.enrollment_id = e.id) AS survey, ' +
      "(SELECT COUNT(*) FROM tickets t WHERE t.enrollment_id = e.id AND t.status NOT IN ('draft', 'cancelled')) AS tickets " +
      'FROM enrollments e JOIN participants p ON p.tg_id = e.tg_id WHERE (? IS NULL OR e.experiment = ?) AND e.tg_id != ? ORDER BY e.started_at DESC LIMIT ? OFFSET ?',
      exp, exp, owner, PAGE + 1, offset);
    return json({ rows: rows.slice(0, PAGE).map((r) => Object.assign(r, { attrs: parseJson(r.attrs, {}) })), more: rows.length > PAGE });
  }

  if (path === '/participant') {
    const tg = parseInt(q.get('tg') || '0', 10);
    const p = await one('SELECT tg_id, username, first_name, lang, blocked_at, created_at, last_seen_at FROM participants WHERE tg_id = ?', tg);
    if (!p) return json({ error: 'not_found' }, 404);
    const [enrollments, events, tickets, surveys, answers] = await Promise.all([
      all('SELECT * FROM enrollments WHERE tg_id = ? ORDER BY id', tg),
      all('SELECT id, enrollment_id, experiment, type, data, at FROM events WHERE tg_id = ? ORDER BY id DESC LIMIT 200', tg),
      all('SELECT id, experiment, critical, status, preview, created_at, first_reply_at, last_activity_at FROM tickets WHERE tg_id = ? AND status != ? ORDER BY id DESC', tg, 'draft'),
      all('SELECT * FROM surveys WHERE tg_id = ? ORDER BY id', tg),
      all('SELECT survey_id, q_no, question, status, text, at FROM answers WHERE tg_id = ? ORDER BY survey_id, q_no', tg)
    ]);
    return json({
      participant: p,
      enrollments: enrollments.map((e) => Object.assign(e, { attrs: parseJson(e.attrs, {}), flags: parseJson(e.flags, {}) })),
      events: events.map((e) => Object.assign(e, { data: parseJson(e.data, null) })), tickets, surveys, answers
    });
  }

  if (path === '/tickets') {
    const filter = q.get('status') || 'open';
    const where = filter === 'open' ? "t.status IN ('new', 'in_progress')" : filter === 'critical' ? "t.status IN ('new', 'in_progress') AND t.critical = 1" : "t.status NOT IN ('draft', 'cancelled')";
    const rows = await all(
      'SELECT t.id, t.tg_id, t.experiment, t.critical, t.status, t.preview, t.created_at, t.first_reply_at, t.last_activity_at, p.username, p.first_name, ' +
      '(SELECT COUNT(*) FROM files f WHERE f.ticket_id = t.id) AS files FROM tickets t LEFT JOIN participants p ON p.tg_id = t.tg_id ' +
      'WHERE ' + where + ' ORDER BY t.id DESC LIMIT ? OFFSET ?', PAGE + 1, offset);
    return json({ rows: rows.slice(0, PAGE), more: rows.length > PAGE, first_response_hours: (cfg.base.settings || {}).first_response_hours || 72 });
  }

  if (path === '/ticket') {
    const id = parseInt(q.get('id') || '0', 10);
    const t = await one('SELECT t.*, p.username, p.first_name FROM tickets t LEFT JOIN participants p ON p.tg_id = t.tg_id WHERE t.id = ?', id);
    if (!t) return json({ error: 'not_found' }, 404);
    const [messages, files] = await Promise.all([
      all('SELECT id, direction, body, created_at FROM ticket_messages WHERE ticket_id = ? ORDER BY id', id),
      all('SELECT id, message_id, kind, mime, file_name, size, status, created_at FROM files WHERE ticket_id = ? ORDER BY id', id)
    ]);
    return json({ ticket: t, messages, files });
  }

  if (path === '/answers') {
    const exp = q.get('exp');
    const rows = await all(
      'SELECT a.survey_id, a.q_no, a.question, a.status, a.text, a.at, s.experiment, s.status AS survey_status, p.tg_id, p.username, p.first_name ' +
      'FROM answers a JOIN surveys s ON s.id = a.survey_id LEFT JOIN participants p ON p.tg_id = a.tg_id ' +
      'WHERE (? IS NULL OR s.experiment = ?) AND a.tg_id != ? ORDER BY a.survey_id DESC, a.q_no LIMIT ? OFFSET ?',
      exp, exp, owner, 300 + 1, offset);
    return json({ rows: rows.slice(0, 300), more: rows.length > 300 });
  }

  if (path === '/incidents') {
    return json({ rows: await all('SELECT id, component, code, message, count, first_at, last_at, status FROM incidents ORDER BY last_at DESC LIMIT 100') });
  }

  if (path === '/file') {
    const id = parseInt(q.get('id') || '0', 10);
    const f = await one("SELECT r2_key, mime, file_name FROM files WHERE id = ? AND status = 'stored'", id);
    if (!f || !f.r2_key) return json({ error: 'not_found' }, 404);
    const obj = await env.FILES.get(f.r2_key);
    if (!obj) return json({ error: 'not_found' }, 404);
    // People's uploads are served from the site's own origin: only photos and videos open inline; everything else is a
    // download, and the sandbox CSP keeps any HTML or SVG from running.
    const mime = f.mime || 'application/octet-stream';
    const inlineOk = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|quicktime|webm)|audio\/(ogg|mpeg|mp4))$/.test(mime);
    const name = (f.file_name || 'file-' + id).replace(/[^\w.\- ]+/g, '_');
    return new Response(obj.body, { headers: Object.assign({}, HEADERS, {
      'content-type': inlineOk ? mime : 'application/octet-stream',
      'content-disposition': (inlineOk ? 'inline' : 'attachment') + '; filename="' + name + '"',
      'content-security-policy': "sandbox; default-src 'none'"
    }) });
  }

  return json({ error: 'not_found' }, 404);
}
