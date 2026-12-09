// Shared helpers: config loading, texts, time windows, Telegram calls, events, incidents.

export const DAY = 86400000;
export const nowIso = () => new Date().toISOString();

// ---------- config (experiments table, cached for 60 seconds per isolate) ----------

const cache = { at: 0, base: null, exps: {} };

export function resetConfigCache() { cache.at = 0; }

export async function loadConfig(env) {
  if (cache.at && Date.now() - cache.at < 60000) return cache;
  const rows = (await env.DB.prepare('SELECT code, config FROM experiments').all()).results;
  const exps = {};
  let base = { settings: {}, texts: {} };
  for (const r of rows) {
    let c;
    try { c = JSON.parse(r.config); } catch (e) { console.error('bad config ' + r.code); continue; }
    if (r.code === '_base') base = c; else exps[r.code] = c;
  }
  cache.base = base; cache.exps = exps; cache.at = Date.now();
  return cache;
}

// The experiment new people join when /start has no code: the one marked default and active.
export function defaultExperiment(cfg) {
  return Object.values(cfg.exps).find((e) => e.default && e.status === 'active') || null;
}

// /start <code>: an entry code of an active experiment -> { exp, channel }
export function resolveEntry(cfg, code) {
  if (!code) return null;
  for (const e of Object.values(cfg.exps)) {
    if (e.status !== 'active') continue;
    if (e.entries && Object.prototype.hasOwnProperty.call(e.entries, code)) return { exp: e, channel: e.entries[code] || 'tg' };
  }
  return null;
}

// Context for one enrollment: settings and texts with the override order channel -> experiment -> base.
export function ctxFor(cfg, exp, channel) {
  const S = Object.assign({}, cfg.base.settings || {}, (exp && exp.settings) || {});
  const ch = (exp && exp.channels && exp.channels[channel]) || {};
  const T = function (key, vars) {
    const tpl = (ch.texts && ch.texts[key]) ?? (exp && exp.texts && exp.texts[key]) ?? (cfg.base.texts || {})[key];
    return render(tpl == null ? '' : tpl, vars);
  };
  T.has = (key) => ((ch.texts && key in ch.texts) || (exp && exp.texts && key in exp.texts) || key in (cfg.base.texts || {}));
  return { cfg, exp, channel: channel || 'tg', S, T };
}

export function render(tpl, vars) {
  return String(tpl || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (vars && vars[k] != null ? String(vars[k]) : ''));
}

export function esc(v) {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function fmtDate(date, tz) {
  return new Intl.DateTimeFormat('uk-UA', { timeZone: tz || 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric' }).format(date);
}

export function fmtTime(date, tz) {
  return new Intl.DateTimeFormat('uk-UA', { timeZone: tz || 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}

export function minutesOfDay(date, tz) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const h = parseInt(parts.find((p) => p.type === 'hour').value, 10);
  const m = parseInt(parts.find((p) => p.type === 'minute').value, 10);
  return h * 60 + m;
}

export function parseHM(v, def) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || ''));
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : def;
}

// Messages to people go out only inside the allowed window (default 08:00-20:00 Kyiv).
export function windowOpen(S, date) {
  const mins = minutesOfDay(date, S.timezone);
  return mins >= parseHM(S.quiet_start, 480) && mins < parseHM(S.quiet_end, 1200);
}

export function nextWindowStart(S, date) {
  if (windowOpen(S, date)) return date;
  const mins = minutesOfDay(date, S.timezone);
  const start = parseHM(S.quiet_start, 480);
  const delta = (start - mins + 1440) % 1440;
  return new Date(date.getTime() + (delta === 0 ? 1440 : delta) * 60000);
}

export function parseJson(s, dflt) {
  try { return s ? JSON.parse(s) : dflt; } catch (e) { return dflt; }
}

export function ownerId(env) { return String(env.OWNER_CHAT_ID || ''); }

export function whoLabel(p) {
  if (p.username) return '@' + p.username + (p.first_name ? ' (' + p.first_name + ')' : '');
  return (p.first_name || 'без імені') + ' (id ' + p.tg_id + ')';
}

// ---------- Telegram ----------

const QUIET_400 = ['answerCallbackQuery', 'setMessageReaction', 'pinChatMessage'];

export async function tg(env, method, body) {
  const res = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/' + method, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!res.ok) {
    const desc = (await res.clone().text()).slice(0, 200);
    console.error(method + ' failed: ' + res.status + ' ' + desc);
    if (res.status !== 403 && !(res.status === 400 && QUIET_400.includes(method))) {
      await reportIncident(env, 'telegram', method + '_' + res.status, desc);
    }
  }
  return res;
}

export function send(env, chatId, text, markup, extra) {
  const body = Object.assign({ chat_id: chatId, text: text, disable_web_page_preview: true }, extra || {});
  if (markup) body.reply_markup = markup;
  return tg(env, 'sendMessage', body);
}

export const inline = (rows) => ({ inline_keyboard: rows });

// 'ok' | 'blocked' | 'fail'; a 403 marks the participant as having blocked the bot.
export async function sendProactive(env, tgId, text, markup) {
  const res = await send(env, tgId, text, markup);
  if (res.ok) return 'ok';
  if (res.status === 403) {
    await env.DB.prepare('UPDATE participants SET blocked_at = ? WHERE tg_id = ?').bind(nowIso(), tgId).run();
    return 'blocked';
  }
  return 'fail';
}

// ---------- events (the funnel and the rules read them) ----------

export function emitStmt(env, enr, type, data) {
  return env.DB.prepare('INSERT INTO events (enrollment_id, tg_id, experiment, type, data, at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(enr ? enr.id : null, enr ? enr.tg_id : null, enr ? enr.experiment : null, type, data == null ? null : JSON.stringify(data), nowIso());
}

export function emit(env, enr, type, data) { return emitStmt(env, enr, type, data).run(); }

// ---------- incidents ----------

export function scrub(v) {
  return String(v == null ? '' : v).replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, '[token]').slice(0, 500);
}

export async function reportIncident(env, component, code, message) {
  try {
    const now = nowIso();
    const msg = scrub(message);
    await env.DB.prepare(
      "INSERT INTO incidents (component, code, message, count, first_at, last_at, status) VALUES (?, ?, ?, 1, ?, ?, 'open') " +
      'ON CONFLICT(component, code) DO UPDATE SET ' +
      "count = CASE WHEN status = 'closed' THEN 1 ELSE count + 1 END, " +
      "first_at = CASE WHEN status = 'closed' THEN excluded.first_at ELSE first_at END, " +
      "last_at = excluded.last_at, message = excluded.message, status = 'open'"
    ).bind(component, code, msg, now, now).run();
    const row = await env.DB.prepare('SELECT id, alerted_at FROM incidents WHERE component = ? AND code = ?').bind(component, code).first();
    const owner = ownerId(env);
    if (owner && row && (!row.alerted_at || Date.now() - new Date(row.alerted_at).getTime() > 3600000)) {
      await env.DB.prepare('UPDATE incidents SET alerted_at = ? WHERE id = ?').bind(now, row.id).run();
      await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/sendMessage', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: owner, text: '⚠️ Збій #' + row.id + ' (' + component + '/' + code + ')\n' + msg + '\n\nЗакрити: /resolve ' + row.id })
      });
    }
  } catch (e) {
    console.error('incident failed: ' + (e && e.message));
  }
}
