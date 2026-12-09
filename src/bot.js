// Participant side: entry into an experiment, onboarding steps from config, menu, guide, survey, participation.

import {
  loadConfig, defaultExperiment, resolveEntry, ctxFor, esc, fmtDate, nowIso, parseJson, ownerId, whoLabel,
  tg, send, inline, emit, emitStmt, DAY
} from './lib.js';
import { openDialog, closeDialog, handleDialogMessage, onSupportCallback, tryOwnerReply } from './support.js';
import { ownerCommand, OWNER_COMMANDS } from './owner.js';

const MENU_ACTIONS = ['memo', 'guide', 'support', 'critical', 'app', 'feedback', 'participation'];

export async function handleUpdate(update, env) {
  const cfg = await loadConfig(env);
  if (update.callback_query) return onCallback(update, env, cfg);
  if (update.message) return onMessage(update, env, cfg);
}

// Records the update (duplicate guard) and the person. Returns { dup, p }.
async function track(env, update, from) {
  const now = nowIso();
  const res = await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO updates (update_id, received_at) VALUES (?, ?)').bind(update.update_id, now),
    env.DB.prepare(
      'INSERT INTO participants (tg_id, username, first_name, lang, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(tg_id) DO UPDATE SET username = excluded.username, first_name = excluded.first_name, lang = excluded.lang, ' +
      'last_seen_at = excluded.last_seen_at RETURNING *'
    ).bind(from.id, from.username || null, from.first_name || null, from.language_code || null, now, now)
  ]);
  return { dup: res[0].meta.changes === 0, p: res[1].results[0] };
}

async function currentEnrollment(env, p) {
  if (!p.enrollment_id) return null;
  return env.DB.prepare('SELECT * FROM enrollments WHERE id = ?').bind(p.enrollment_id).first();
}

function ctxOf(cfg, enr) {
  const exp = enr ? cfg.exps[enr.experiment] : null;
  return ctxFor(cfg, exp, enr ? enr.channel : 'tg');
}

// ---------- keyboards ----------

function appLabel(c, enr) {
  const links = (c.exp && c.exp.links) || {};
  const attrs = parseJson(enr && enr.attrs, {});
  const v = links.attr ? attrs[links.attr] : null;
  return (links.button && v && links.button[v]) || c.T('btn_app') || 'Додаток';
}

function menuLabel(c, enr, action) {
  return action === 'app' ? appLabel(c, enr) : (c.T('btn_' + action) || action);
}

export function menuKeyboard(c, enr) {
  const rows = (c.exp && c.exp.menu) || [];
  if (!rows.length) return undefined;
  return {
    keyboard: rows.map((r) => r.filter((a) => MENU_ACTIONS.includes(a)).map((a) => ({ text: menuLabel(c, enr, a) }))),
    resize_keyboard: true, is_persistent: true
  };
}

// Which menu action does this text press? Also accepts every app button label of the experiment.
function menuAction(c, enr, text) {
  if (!c.exp || !text) return null;
  for (const a of MENU_ACTIONS) if (menuLabel(c, enr, a) === text) return a;
  const btn = (c.exp.links && c.exp.links.button) || {};
  if (Object.values(btn).includes(text) || text === c.T('btn_app')) return 'app';
  return null;
}

// ---------- messages ----------

async function onMessage(update, env, cfg) {
  const msg = update.message;
  if (!msg.from || msg.from.is_bot || !msg.chat || msg.chat.type !== 'private') return;
  const t = await track(env, update, msg.from);
  if (t.dup) return;
  const p = t.p;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  const isOwner = String(msg.from.id) === ownerId(env);

  if (isOwner && OWNER_COMMANDS.test(text)) return ownerCommand(env, cfg, text, chatId);
  if (isOwner && msg.reply_to_message && (await tryOwnerReply(env, cfg, msg, chatId))) return;

  const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/.exec(text);
  if (start) return startCommand(env, cfg, p, chatId, start[1] || null);

  let enr = await currentEnrollment(env, p);
  if (!enr) return startCommand(env, cfg, p, chatId, null);
  const c = ctxOf(cfg, enr);
  await env.DB.prepare('UPDATE enrollments SET last_activity_at = ? WHERE id = ?').bind(nowIso(), enr.id).run();

  if (text === '/help') return send(env, chatId, c.T('help'), menuKeyboard(c, enr));
  if (enr.status === 'onboarding') return askStep(env, c, enr, chatId);

  const action = menuAction(c, enr, text);
  if (p.dialog_kind && (action || text === '/cancel')) {
    await closeDialog(env, p);
    p.dialog_kind = null;
    if (text === '/cancel') return send(env, chatId, c.T('support_cancelled'), menuKeyboard(c, enr));
  }
  if (action) return runMenu(env, c, p, enr, chatId, action);
  if (p.dialog_kind && text.charAt(0) !== '/') return handleDialogMessage(env, c, p, enr, chatId, msg);

  if (text.charAt(0) !== '/') {
    const sv = await env.DB.prepare("SELECT * FROM surveys WHERE enrollment_id = ? AND status = 'in_progress'").bind(enr.id).first();
    if (sv) {
      if (!msg.text) return send(env, chatId, c.T('survey_text_only'));
      return recordAnswer(env, c, enr, chatId, sv, sv.current_q, 'answered', msg.text, msg.message_id);
    }
  }
  return send(env, chatId, c.T('unknown_text'), menuKeyboard(c, enr));
}

function runMenu(env, c, p, enr, chatId, action) {
  if (action === 'memo') return sendMemo(env, c, enr, chatId);
  if (action === 'guide') return sendGuideMenu(env, c, enr, chatId);
  if (action === 'support') return openDialog(env, c, p, enr, chatId, false);
  if (action === 'critical') return openDialog(env, c, p, enr, chatId, true);
  if (action === 'app') return sendLinks(env, c, enr, chatId, false);
  if (action === 'feedback') return surveyEntry(env, c, enr, chatId);
  if (action === 'participation') return sendPartMenu(env, c, enr, chatId);
}

// /start [code]: join the experiment of the code (or the default one), or continue the current enrollment.
async function startCommand(env, cfg, p, chatId, code) {
  const entry = resolveEntry(cfg, code);
  const cur = await currentEnrollment(env, p);
  if (!entry && cur && cfg.exps[cur.experiment]) return continueEnrollment(env, ctxOf(cfg, cur), cur, chatId);
  const exp = entry ? entry.exp : defaultExperiment(cfg);
  const channel = entry ? entry.channel : 'tg';
  if (!exp) return send(env, chatId, ctxFor(cfg, null, 'tg').T('no_experiment'), { remove_keyboard: true });

  let enr = await env.DB.prepare('SELECT * FROM enrollments WHERE tg_id = ? AND experiment = ?').bind(p.tg_id, exp.code).first();
  if (!enr) {
    const now = nowIso();
    const ins = await env.DB.prepare(
      'INSERT OR IGNORE INTO enrollments (tg_id, experiment, channel, started_at, last_activity_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(p.tg_id, exp.code, channel, now, now).run();
    enr = await env.DB.prepare('SELECT * FROM enrollments WHERE tg_id = ? AND experiment = ?').bind(p.tg_id, exp.code).first();
    if (ins.meta.changes === 1) await emit(env, enr, 'started', { channel: channel, code: code || null });
  }
  if (p.enrollment_id !== enr.id) {
    if (p.dialog_kind) await closeDialog(env, p);
    await env.DB.prepare('UPDATE participants SET enrollment_id = ? WHERE tg_id = ?').bind(enr.id, p.tg_id).run();
  }
  return continueEnrollment(env, ctxFor(cfg, exp, enr.channel), enr, chatId);
}

function continueEnrollment(env, c, enr, chatId) {
  if (enr.status === 'onboarding') return askStep(env, c, enr, chatId);
  return send(env, chatId, c.T('help'), menuKeyboard(c, enr));
}

// ---------- onboarding (steps from config) ----------

function stepButtons(c, step, enr) {
  return inline([step.buttons.map((b, i) => ({ text: b.label_text ? c.T(b.label_text) : b.label, callback_data: 'ob:' + enr.step + ':' + i }))]);
}

function askStep(env, c, enr, chatId) {
  const steps = (c.exp && c.exp.onboarding) || [];
  const step = steps[enr.step];
  if (!step) return activate(env, c, enr, chatId);
  return send(env, chatId, c.T(step.text), stepButtons(c, step, enr));
}

async function onStepCallback(env, c, enr, chatId, data) {
  const parts = data.split(':');
  const stepNo = parseInt(parts[1], 10), btn = parseInt(parts[2], 10);
  if (!enr || enr.status !== 'onboarding' || stepNo !== enr.step) return;
  const steps = (c.exp && c.exp.onboarding) || [];
  const step = steps[stepNo];
  if (!step || !step.buttons[btn]) return;
  const value = step.buttons[btn].value;
  const attrs = parseJson(enr.attrs, {});
  if (step.attr) attrs[step.attr] = value;
  const r = await env.DB.prepare('UPDATE enrollments SET step = step + 1, attrs = ? WHERE id = ? AND step = ? AND status = ?')
    .bind(JSON.stringify(attrs), enr.id, stepNo, 'onboarding').run();
  if (r.meta.changes !== 1) return; // double press
  enr.step = stepNo + 1; enr.attrs = JSON.stringify(attrs);
  await emit(env, enr, 'step:' + step.key, { value: value });
  return askStep(env, c, enr, chatId);
}

// Feature flags of an enrollment: the experiment's flags plus every rule whose "when" matches the channel or attributes.
export function flagsFor(exp, enr) {
  const out = Object.assign({}, (exp && exp.flags) || {});
  const attrs = Object.assign({ channel: enr.channel }, parseJson(enr.attrs, {}));
  for (const rule of (exp && exp.flag_rules) || []) {
    const when = rule.when || {};
    if (Object.keys(when).every((k) => attrs[k] === when[k])) Object.assign(out, rule.flags || {});
  }
  return out;
}

async function activate(env, c, enr, chatId) {
  const now = nowIso();
  const flags = flagsFor(c.exp, enr);
  const r = await env.DB.prepare("UPDATE enrollments SET status = 'active', activated_at = ?, flags = ? WHERE id = ? AND status = 'onboarding'")
    .bind(now, JSON.stringify(flags), enr.id).run();
  if (r.meta.changes !== 1) return;
  enr.status = 'active'; enr.activated_at = now; enr.flags = JSON.stringify(flags);
  await emit(env, enr, 'activated', Object.keys(flags).length ? { flags: flags } : null);
  if (c.exp.links) await sendLinks(env, c, enr, chatId, !!c.exp.links.pin);
  return sendMemo(env, c, enr, chatId);
}

// ---------- memo, links, guide ----------

function sendMemo(env, c, enr, chatId) {
  if (!enr.activated_at) return send(env, chatId, c.T('memo_not_ready'), menuKeyboard(c, enr));
  const start = new Date(enr.activated_at);
  const end = new Date(start.getTime() + (parseInt(c.S.trial_days, 10) || 14) * DAY);
  return send(env, chatId, c.T('memo', { start_date: fmtDate(start, c.S.timezone), end_date: fmtDate(end, c.S.timezone) }), menuKeyboard(c, enr));
}

export function linksFor(c, enr) {
  const L = (c.exp && c.exp.links) || null;
  if (!L) return [];
  const attrs = parseJson(enr.attrs, {});
  const key = L.attr ? attrs[L.attr] : 'default';
  return (L.options && (L.options[key] || L.options.default)) || [];
}

async function sendLinks(env, c, enr, chatId, pin) {
  const links = linksFor(c, enr);
  if (!links.length) return send(env, chatId, c.T('memo_not_ready'), menuKeyboard(c, enr));
  const title = c.T((c.exp.links && c.exp.links.text) || 'store_links');
  const html = '<b>' + esc(title) + '</b>\n\n' + links.map((l) => '<a href="' + esc(l.url) + '">' + esc(l.label) + '</a>').join('\n');
  const res = await tg(env, 'sendMessage', {
    chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: inline(links.map((l) => [{ text: l.label, url: l.url }]))
  });
  if (!res.ok) return send(env, chatId, title + '\n\n' + links.map((l) => l.url).join('\n'), menuKeyboard(c, enr));
  if (pin) {
    try {
      const j = await res.json();
      await tg(env, 'pinChatMessage', { chat_id: chatId, message_id: j.result.message_id, disable_notification: true });
    } catch (e) { console.error('pin failed: ' + (e && e.message)); }
  }
}

function guideKeyboard(c) {
  const rows = [];
  let row = [];
  for (const g of (c.exp && c.exp.guide) || []) {
    row.push({ text: g.title, callback_data: 'g:' + g.id });
    if (row.length === 2) { rows.push(row); row = []; }
  }
  if (row.length) rows.push(row);
  rows.push([{ text: 'Закрити', callback_data: 'g:close' }]);
  return inline(rows);
}

function sendGuideMenu(env, c, enr, chatId) {
  if (!((c.exp && c.exp.guide) || []).length) return send(env, chatId, c.T('guide_empty'), menuKeyboard(c, enr));
  return send(env, chatId, c.T('guide_intro'), guideKeyboard(c));
}

// ---------- callbacks ----------

async function onCallback(update, env, cfg) {
  const cb = update.callback_query;
  const chatId = cb.message && cb.message.chat ? cb.message.chat.id : cb.from.id;
  const data = cb.data || '';
  const t = await track(env, update, cb.from);
  if (t.dup) return;
  const p = t.p;
  const answer = tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
  const enr = await currentEnrollment(env, p);
  const c = ctxOf(cfg, enr);
  try {
    if (!enr || !c.exp) await startCommand(env, cfg, p, chatId, null);
    else if (data.startsWith('ob:')) await onStepCallback(env, c, enr, chatId, data);
    else if (data.startsWith('pt:')) await onPartCallback(env, c, p, enr, chatId, data);
    else if (data.startsWith('sp:')) await onSupportCallback(env, c, p, enr, chatId, data);
    else if (data.startsWith('sv:')) await onSurveyCallback(env, c, enr, chatId, data);
    else if (data.startsWith('g:')) {
      const id = data.slice(2);
      if (id === 'close') await send(env, chatId, c.T('menu_prompt'), menuKeyboard(c, enr));
      else {
        const page = ((c.exp && c.exp.guide) || []).find((g) => g.id === id);
        if (page) await send(env, chatId, page.title + '\n\n' + page.body, guideKeyboard(c));
      }
    }
  } finally {
    await answer;
  }
}

// ---------- survey (questions from config) ----------

function surveyOf(c) { return (c.exp && c.exp.survey) || null; }

async function surveyEntry(env, c, enr, chatId) {
  const def = surveyOf(c);
  if (!def || !def.questions || !def.questions.length) return send(env, chatId, c.T('unknown_text'), menuKeyboard(c, enr));
  const sv = await env.DB.prepare('SELECT * FROM surveys WHERE enrollment_id = ? AND survey_key = ?').bind(enr.id, def.key).first();
  if (sv && sv.status === 'completed') return send(env, chatId, c.T('survey_already_done'), menuKeyboard(c, enr));
  if (sv) {
    await send(env, chatId, c.T('survey_resume'));
    return askQuestion(env, c, sv.id, sv.current_q, chatId);
  }
  const now = nowIso();
  const r = await env.DB.prepare(
    "INSERT OR IGNORE INTO surveys (enrollment_id, tg_id, experiment, survey_key, status, current_q, total_q, started_at) VALUES (?, ?, ?, ?, 'in_progress', 1, ?, ?)"
  ).bind(enr.id, enr.tg_id, enr.experiment, def.key, def.questions.length, now).run();
  if (r.meta.changes !== 1) return; // double press
  await emit(env, enr, 'survey_started', { survey: def.key });
  await send(env, chatId, c.T('survey_intro'));
  return askQuestion(env, c, r.meta.last_row_id, 1, chatId);
}

function askQuestion(env, c, surveyId, q, chatId) {
  const qs = surveyOf(c).questions;
  const question = qs[q - 1];
  if (!question) return Promise.resolve();
  const total = qs.length;
  const bar = '▰'.repeat(q) + '▱'.repeat(Math.max(0, total - q));
  const html = '📝 <b>' + esc(c.T('survey_header')) + '</b>\n\n' +
    (question.emoji ? question.emoji + ' ' : '') + esc(question.text) + '\n\n' +
    (question.hint ? '<i>💡 ' + esc(question.hint) + '</i>\n\n' : '') +
    bar + '  ' + esc(c.T('survey_progress', { n: q, total: total }));
  const body = { chat_id: chatId, text: html, parse_mode: 'HTML' };
  if (question.skip) body.reply_markup = inline([[{ text: question.skip, callback_data: 'sv:na:' + surveyId + ':' + q }]]);
  return tg(env, 'sendMessage', body);
}

async function recordAnswer(env, c, enr, chatId, sv, q, status, text, messageId) {
  const now = nowIso();
  const qs = surveyOf(c).questions;
  const total = qs.length;
  const next = q + 1;
  const res = await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO answers (survey_id, tg_id, q_no, question, status, text, telegram_message_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(sv.id, enr.tg_id, q, (qs[q - 1] || {}).text || null, status, text ? String(text).slice(0, 4000) : null, messageId || null, now),
    env.DB.prepare(
      "UPDATE surveys SET current_q = ?, last_answer_at = ?, status = CASE WHEN ? > ? THEN 'completed' ELSE 'in_progress' END, " +
      "completed_at = CASE WHEN ? > ? THEN ? ELSE completed_at END WHERE id = ? AND current_q = ? AND status = 'in_progress'"
    ).bind(next, now, next, total, next, total, now, sv.id, q)
  ]);
  if (res[1].meta.changes !== 1) return;
  if (next > total) {
    await emit(env, enr, 'survey_completed', { survey: sv.survey_key });
    return send(env, chatId, c.T('survey_done'), menuKeyboard(c, enr));
  }
  return askQuestion(env, c, sv.id, next, chatId);
}

async function onSurveyCallback(env, c, enr, chatId, data) {
  const parts = data.split(':');
  if (parts[1] === 'start') {
    if (enr.status === 'onboarding') return askStep(env, c, enr, chatId);
    return surveyEntry(env, c, enr, chatId);
  }
  if (parts[1] === 'na') {
    const surveyId = parseInt(parts[2], 10), q = parseInt(parts[3], 10);
    const def = surveyOf(c);
    if (!def || !def.questions[q - 1] || !def.questions[q - 1].skip) return;
    const sv = await env.DB.prepare("SELECT * FROM surveys WHERE id = ? AND enrollment_id = ? AND status = 'in_progress'").bind(surveyId, enr.id).first();
    if (!sv) return;
    return recordAnswer(env, c, enr, chatId, sv, q, 'skipped', null, null);
  }
}

// ---------- participation: reminders, leave, delete data ----------

function partKeyboard(c, enr) {
  const muted = Number(enr.reminders) === 0;
  const ended = enr.status === 'withdrawn';
  return inline([
    [muted ? { text: c.T('part_unmute_btn'), callback_data: 'pt:unmute' } : { text: c.T('part_mute_btn'), callback_data: 'pt:mute' }],
    [ended ? { text: c.T('part_resume_btn'), callback_data: 'pt:resume' } : { text: c.T('part_end_btn'), callback_data: 'pt:end' }],
    [{ text: c.T('part_delete_btn'), callback_data: 'pt:del' }],
    [{ text: c.T('part_close_btn'), callback_data: 'pt:close' }]
  ]);
}

function sendPartMenu(env, c, enr, chatId) {
  return send(env, chatId, c.T('part_menu'), partKeyboard(c, enr));
}

async function onPartCallback(env, c, p, enr, chatId, data) {
  const act = data.slice(3);
  const set = async (sql, type) => {
    await env.DB.prepare('UPDATE enrollments SET ' + sql + ' WHERE id = ?').bind(enr.id).run();
    if (type) await emit(env, enr, type);
  };
  const kb = menuKeyboard(c, enr);
  if (act === 'mute') { await set('reminders = 0', 'muted'); return send(env, chatId, c.T('part_muted'), kb); }
  if (act === 'unmute') { await set('reminders = 1', 'unmuted'); return send(env, chatId, c.T('part_unmuted'), kb); }
  if (act === 'end') { await set("status = 'withdrawn', reminders = 0, ended_at = '" + nowIso() + "'", 'withdrawn'); return send(env, chatId, c.T('part_ended'), kb); }
  if (act === 'resume') { await set("status = 'active', reminders = 1, ended_at = NULL", 'resumed'); return send(env, chatId, c.T('part_resumed'), kb); }
  if (act === 'close') return send(env, chatId, c.T('menu_prompt'), kb);
  if (act === 'del') {
    return send(env, chatId, c.T('part_delete_confirm'), inline([[
      { text: c.T('part_delete_yes_btn'), callback_data: 'pt:delyes' },
      { text: c.T('part_delete_no_btn'), callback_data: 'pt:delno' }
    ]]));
  }
  if (act === 'delno') return send(env, chatId, c.T('delete_cancelled'), kb);
  if (act === 'delyes') {
    await deleteParticipant(env, p.tg_id, enr);
    const owner = ownerId(env);
    if (owner) await send(env, owner, c.T('owner_deleted', { who: whoLabel(p) }));
    return send(env, chatId, c.T('part_delete_done'), { remove_keyboard: true });
  }
}

// Everything the bot stores about the person goes; one anonymous 'data_deleted' event keeps the counts honest.
export async function deleteParticipant(env, tgId, enr) {
  const files = await env.DB.prepare('SELECT r2_key FROM files WHERE tg_id = ? AND r2_key IS NOT NULL').bind(tgId).all();
  for (const f of files.results) {
    try { await env.FILES.delete(f.r2_key); } catch (e) { console.error('r2 delete failed: ' + (e && e.message)); }
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM answers WHERE tg_id = ?').bind(tgId),
    env.DB.prepare('DELETE FROM surveys WHERE tg_id = ?').bind(tgId),
    env.DB.prepare('DELETE FROM ticket_messages WHERE tg_id = ?').bind(tgId),
    env.DB.prepare('DELETE FROM owner_msgs WHERE ticket_id IN (SELECT id FROM tickets WHERE tg_id = ?)').bind(tgId),
    env.DB.prepare('DELETE FROM files WHERE tg_id = ?').bind(tgId),
    env.DB.prepare('DELETE FROM tickets WHERE tg_id = ?').bind(tgId),
    env.DB.prepare('DELETE FROM outbox WHERE tg_id = ?').bind(tgId),
    env.DB.prepare('DELETE FROM rule_sends WHERE enrollment_id IN (SELECT id FROM enrollments WHERE tg_id = ?)').bind(tgId),
    env.DB.prepare('DELETE FROM events WHERE tg_id = ?').bind(tgId),
    env.DB.prepare('DELETE FROM enrollments WHERE tg_id = ?').bind(tgId),
    env.DB.prepare('DELETE FROM participants WHERE tg_id = ?').bind(tgId),
    emitStmt(env, enr ? { id: null, tg_id: null, experiment: enr.experiment } : null, 'data_deleted', null)
  ]);
}
