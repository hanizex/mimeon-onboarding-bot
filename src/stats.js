// Numbers for /status and the dashboard. The owner's own chat is left out of every count.

import { DAY } from './lib.js';

const OPEN = "status IN ('new', 'in_progress')";

// Bot-wide numbers (all experiments).
export async function botStats(env, cfg) {
  const owner = Number(env.OWNER_CHAT_ID) || 0;
  const S = cfg.base.settings || {};
  const overdue = new Date(Date.now() - (parseInt(S.first_response_hours, 10) || 72) * 3600000).toISOString();
  const res = await env.DB.batch([
    env.DB.prepare(
      'SELECT SUM(' + OPEN + ') AS open_all, SUM(' + OPEN + ' AND critical = 1) AS open_crit, SUM(' + OPEN + ' AND critical = 0) AS open_plain, ' +
      'SUM(' + OPEN + ' AND first_reply_at IS NULL) AS no_reply, SUM(' + OPEN + ' AND first_reply_at IS NULL AND created_at < ?) AS overdue, COUNT(*) AS total ' +
      "FROM tickets WHERE status NOT IN ('draft', 'cancelled') AND tg_id != ?"
    ).bind(overdue, owner),
    env.DB.prepare('SELECT status AS k, COUNT(*) AS n FROM outbox GROUP BY status'),
    env.DB.prepare("SELECT id, component, code, message, count, last_at FROM incidents WHERE status = 'open' ORDER BY last_at DESC LIMIT 20"),
    env.DB.prepare("SELECT value FROM kv WHERE key = 'last_cron_at'"),
    env.DB.prepare('SELECT COUNT(*) AS n, SUM(blocked_at IS NOT NULL) AS blocked FROM participants WHERE tg_id != ?').bind(owner)
  ]);
  const outbox = {};
  for (const r of res[1].results) outbox[r.k] = r.n;
  return {
    tickets: res[0].results[0] || {}, outbox: outbox, incidents: res[2].results,
    last_cron_at: (res[3].results[0] || {}).value || null, participants: res[4].results[0] || {}
  };
}

// Numbers of one experiment: funnel from events (split by an attribute), statuses, attention list, survey per question.
export async function experimentStats(env, cfg, code) {
  const exp = cfg.exps[code];
  if (!exp) return null;
  const owner = Number(env.OWNER_CHAT_ID) || 0;
  const funnel = exp.funnel || [];
  const types = funnel.map((f) => f.event);
  const split = exp.split_by || null;
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const ph = types.map(() => '?').join(',') || "''";
  const res = await env.DB.batch([
    env.DB.prepare(
      'SELECT ev.type AS type, ' + (split ? "COALESCE(json_extract(e.attrs, '$.' || ?), '-')" : "'-'") + ' AS seg, COUNT(DISTINCT e.id) AS n ' +
      'FROM events ev JOIN enrollments e ON e.id = ev.enrollment_id WHERE e.experiment = ? AND e.tg_id != ? AND ev.type IN (' + ph + ') GROUP BY 1, 2'
    ).bind(...(split ? [split] : []), code, owner, ...types),
    env.DB.prepare('SELECT status AS k, COUNT(*) AS n, SUM(reminders = 0) AS muted FROM enrollments WHERE experiment = ? AND tg_id != ? GROUP BY status').bind(code, owner),
    env.DB.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE experiment = ? AND tg_id != ? AND status = 'onboarding' AND started_at < ?").bind(code, owner, ago(DAY)),
    env.DB.prepare(
      "SELECT COUNT(*) AS n FROM enrollments e WHERE e.experiment = ? AND e.tg_id != ? AND EXISTS (SELECT 1 FROM events v WHERE v.enrollment_id = e.id AND v.type = 'survey_invited') " +
      "AND NOT EXISTS (SELECT 1 FROM surveys s WHERE s.enrollment_id = e.id)"
    ).bind(code, owner),
    env.DB.prepare("SELECT COUNT(*) AS n FROM surveys WHERE experiment = ? AND tg_id != ? AND status = 'in_progress' AND COALESCE(last_answer_at, started_at) < ?").bind(code, owner, ago(2 * DAY)),
    env.DB.prepare('SELECT a.q_no AS q, a.status AS k, COUNT(*) AS n FROM answers a JOIN surveys s ON s.id = a.survey_id WHERE s.experiment = ? AND a.tg_id != ? GROUP BY 1, 2').bind(code, owner),
    env.DB.prepare('SELECT status AS k, COUNT(*) AS n FROM surveys WHERE experiment = ? AND tg_id != ? GROUP BY status').bind(code, owner),
    env.DB.prepare("SELECT channel AS k, COUNT(*) AS n FROM enrollments WHERE experiment = ? AND tg_id != ? GROUP BY channel").bind(code, owner)
  ]);
  const steps = funnel.map((f) => ({ event: f.event, label: f.label || f.event, total: 0, by: {} }));
  for (const r of res[0].results) {
    const s = steps.find((x) => x.event === r.type);
    if (!s) continue;
    s.total += r.n;
    s.by[r.seg] = (s.by[r.seg] || 0) + r.n;
  }
  const questions = ((exp.survey && exp.survey.questions) || []).map((q, i) => ({ q: i + 1, text: q.text, answered: 0, skipped: 0 }));
  for (const r of res[5].results) {
    const q = questions[r.q - 1];
    if (q && (r.k === 'answered' || r.k === 'skipped')) q[r.k] = r.n;
  }
  const statuses = {};
  let muted = 0;
  for (const r of res[1].results) { statuses[r.k] = r.n; muted += r.muted || 0; }
  const surveys = {};
  for (const r of res[6].results) surveys[r.k] = r.n;
  const channels = {};
  for (const r of res[7].results) channels[r.k] = r.n;
  return {
    code: code, title: exp.title || code, status: exp.status, split_by: split, funnel: steps, statuses: statuses, muted: muted,
    channels: channels, surveys: surveys, questions: questions,
    attention: { stuck_onboarding: res[2].results[0].n, invited_not_started: res[3].results[0].n, stalled_surveys: res[4].results[0].n }
  };
}
