// Every 5 minutes (the one cron slot of mimeon-bot): queued replies, then the rules of every running experiment.
//
// A rule (experiments/*.json "rules"):
//   { "id": "invite", "after": ["activated"], "days": [14], "within_days": 30, "unless": ["survey_started"],
//     "quiet_after_activity_hours": 24, "text": "survey_invite", "button": { "text": "survey_invite_btn", "text_started": "...", "action": "survey" },
//     "emit": "survey_invited" }
// It sends message n (n = 0, 1, ...) when days[n] days have passed since the earliest "after" event of the enrollment,
// for active enrollments with reminders on, unless one of the "unless" events happened.

import { loadConfig, ctxFor, nowIso, windowOpen, inline, sendProactive, emit, DAY } from './lib.js';
import { deliverOutbox } from './support.js';

export async function runCron(env, now) {
  now = now || new Date();
  const cfg = await loadConfig(env);
  const S = cfg.base.settings || {};
  await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('last_cron_at', ?)").bind(now.toISOString()).run();
  await env.DB.prepare('DELETE FROM updates WHERE received_at < ?').bind(new Date(now.getTime() - 7 * DAY).toISOString()).run();
  await env.DB.prepare("UPDATE outbox SET status = 'queued' WHERE status = 'sending' AND claimed_at < ?").bind(new Date(now.getTime() - 10 * 60000).toISOString()).run();
  await deliverOutbox(env, cfg, 10);

  let budget = parseInt(S.cron_budget, 10) || 15;
  for (const exp of Object.values(cfg.exps)) {
    if (exp.status !== 'active' && exp.status !== 'closed') continue;   // 'closed': no new people, rules still run
    for (const rule of exp.rules || []) {
      if (budget <= 0) return;
      budget -= await runRule(env, cfg, exp, rule, now, budget);
    }
  }
}

async function runRule(env, cfg, exp, rule, now, budget) {
  const days = rule.days || [];
  if (!rule.id || !rule.text || !days.length || !(rule.after || []).length) return 0;
  const owner = Number(env.OWNER_CHAT_ID) || 0;
  const after = rule.after, unless = rule.unless || [];
  const ph = (a) => a.map(() => '?').join(',');
  const rows = (await env.DB.prepare(
    'SELECT e.*, MIN(ev.at) AS base_at, COALESCE(rs.n, 0) AS sent FROM enrollments e ' +
    'JOIN participants p ON p.tg_id = e.tg_id ' +
    'JOIN events ev ON ev.enrollment_id = e.id AND ev.type IN (' + ph(after) + ') ' +
    'LEFT JOIN rule_sends rs ON rs.enrollment_id = e.id AND rs.rule_id = ? ' +
    "WHERE e.experiment = ? AND e.status = 'active' AND e.reminders = 1 AND p.blocked_at IS NULL AND e.tg_id != ? AND COALESCE(rs.n, 0) < ? " +
    (unless.length ? 'AND NOT EXISTS (SELECT 1 FROM events u WHERE u.enrollment_id = e.id AND u.type IN (' + ph(unless) + ')) ' : '') +
    'GROUP BY e.id LIMIT 200'
  ).bind(...after, rule.id, exp.code, owner, days.length, ...unless).all()).results;

  let used = 0;
  for (const e of rows) {
    if (used >= budget) break;
    const c = ctxFor(cfg, exp, e.channel);
    if (!windowOpen(c.S, now)) break;
    const base = new Date(e.base_at).getTime();
    if (now.getTime() < base + days[e.sent] * DAY) continue;
    if (rule.within_days && now.getTime() >= base + rule.within_days * DAY) continue;
    if (rule.quiet_after_activity_hours && e.last_activity_at && now.getTime() - new Date(e.last_activity_at).getTime() < rule.quiet_after_activity_hours * 3600000) continue;

    // claim this send (n -> n + 1) so a parallel run cannot repeat it
    const claim = await env.DB.prepare(
      'INSERT INTO rule_sends (enrollment_id, rule_id, n, last_at) VALUES (?, ?, 1, ?) ' +
      'ON CONFLICT(enrollment_id, rule_id) DO UPDATE SET n = n + 1, last_at = excluded.last_at WHERE n = ?'
    ).bind(e.id, rule.id, nowIso(), e.sent).run();
    if (claim.meta.changes !== 1) continue;
    used++;

    let markup = null;
    if (rule.button && rule.button.action === 'survey') {
      const started = await env.DB.prepare('SELECT 1 FROM surveys WHERE enrollment_id = ?').bind(e.id).first();
      const label = c.T(started && rule.button.text_started ? rule.button.text_started : rule.button.text);
      markup = inline([[{ text: label, callback_data: 'sv:start' }]]);
    }
    const r = await sendProactive(env, e.tg_id, c.T(rule.text), markup);
    if (r === 'fail') {
      await env.DB.prepare('UPDATE rule_sends SET n = n - 1 WHERE enrollment_id = ? AND rule_id = ?').bind(e.id, rule.id).run();
      continue;
    }
    if (r === 'ok') {
      await emit(env, e, 'rule:' + rule.id, { n: e.sent + 1 });
      if (rule.emit && e.sent === 0) await emit(env, e, rule.emit);
    }
  }
  return used;
}
