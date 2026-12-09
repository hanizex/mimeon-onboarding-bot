// Owner commands in Telegram (only from OWNER_CHAT_ID).

import { ctxFor, send, tg, fmtDate, whoLabel, DAY } from './lib.js';
import { botStats, experimentStats } from './stats.js';
import { mapOwnerMsg } from './support.js';

export const OWNER_COMMANDS = /^\/(status|open|incidents|resolve|close|replied)(\s|$|@)/;

const ids = (text) => text.split(/\s+/).slice(1).map((x) => parseInt(x.replace(/^#/, ''), 10)).filter((x) => x > 0);

export async function ownerCommand(env, cfg, text, chatId) {
  const cmd = text.split(/\s+/)[0].replace(/@.*/, '');
  const now = new Date().toISOString();

  if (cmd === '/status') {
    const st = await botStats(env, cfg);
    const cron = st.last_cron_at ? Math.round((Date.now() - new Date(st.last_cron_at).getTime()) / 60000) : null;
    const t = st.tickets;
    const lines = ['📊 Статус Mimeon',
      'Таймер: ' + (cron == null ? 'ще не запускався' : cron + ' хв тому' + (cron > 15 ? ' ⚠️ давно' : ''))];
    for (const code of Object.keys(cfg.exps)) {
      const e = cfg.exps[code];
      if (e.status === 'archived') continue;
      const x = await experimentStats(env, cfg, code);
      const f = x.funnel;
      lines.push('', '🧪 ' + x.title + ' (' + code + ', ' + e.status + ')');
      lines.push(f.map((s) => s.label + ': ' + s.total).join('\n'));
    }
    lines.push('', 'Звернення відкриті: ' + (t.open_all || 0) + ' (критичних ' + (t.open_crit || 0) + '), прострочені: ' + (t.overdue || 0));
    lines.push('Відкриті збої: ' + st.incidents.length);
    for (const i of st.incidents.slice(0, 5)) lines.push('  #' + i.id + ' ' + i.component + '/' + i.code + ' ×' + i.count + ': ' + String(i.message).slice(0, 80));
    lines.push('', 'Дашборд: https://mykola.pp.ua/admin/mimeon/', 'Відкриті звернення: /open. Закрити: /close НОМЕРИ. Відповів особисто: /replied НОМЕРИ');
    return send(env, chatId, lines.join('\n'));
  }
  if (cmd === '/replied') {
    const list = ids(text);
    if (!list.length) return send(env, chatId, 'Напиши так: /replied 2 3 4 (номери звернень, на які ти відповів особисто)');
    let n = 0;
    for (const id of list) {
      const r = await env.DB.prepare("UPDATE tickets SET status = 'closed', first_reply_at = COALESCE(first_reply_at, ?), last_activity_at = ? WHERE id = ? AND status NOT IN ('draft', 'cancelled')")
        .bind(now, now, id).run();
      if (r.meta.changes) {
        n++;
        await env.DB.prepare("INSERT INTO ticket_messages (ticket_id, tg_id, direction, body, created_at) SELECT id, tg_id, 'out', '(відповідь надано особисто, поза ботом)', ? FROM tickets WHERE id = ?")
          .bind(now, id).run();
      }
    }
    return send(env, chatId, 'Позначено «відповів особисто» і закрито: ' + n + ' з ' + list.length + '.');
  }
  if (cmd === '/close') {
    const list = ids(text);
    if (!list.length) return send(env, chatId, 'Напиши так: /close 3 4 7 (номери звернень)');
    let n = 0;
    for (const id of list) {
      const r = await env.DB.prepare("UPDATE tickets SET status = 'closed', last_activity_at = ? WHERE id = ? AND status IN ('new', 'in_progress')").bind(now, id).run();
      n += r.meta.changes;
    }
    return send(env, chatId, 'Закрито звернень: ' + n + ' з ' + list.length + '.');
  }
  if (cmd === '/incidents') {
    const st = await botStats(env, cfg);
    if (!st.incidents.length) return send(env, chatId, 'Відкритих збоїв немає.');
    return send(env, chatId, st.incidents.map((i) => '#' + i.id + ' ' + i.component + '/' + i.code + ' ×' + i.count + ' (' + i.last_at + ')\n' + String(i.message).slice(0, 200)).join('\n\n'));
  }
  if (cmd === '/resolve') {
    const id = ids(text)[0];
    if (!id) return send(env, chatId, 'Напиши так: /resolve НОМЕР');
    const r = await env.DB.prepare("UPDATE incidents SET status = 'closed' WHERE id = ?").bind(id).run();
    return send(env, chatId, r.meta.changes ? 'Збій #' + id + ' закрито.' : 'Збою #' + id + ' не знайдено.');
  }
  if (cmd === '/open') {
    const rows = (await env.DB.prepare(
      'SELECT t.id, t.critical, t.created_at, t.preview, t.experiment, p.username, p.first_name, t.tg_id FROM tickets t LEFT JOIN participants p ON p.tg_id = t.tg_id ' +
      "WHERE t.status IN ('new', 'in_progress') ORDER BY t.critical DESC, t.created_at LIMIT 15"
    ).all()).results;
    if (!rows.length) return send(env, chatId, 'Відкритих звернень немає.');
    await send(env, chatId, 'Відкриті звернення: ' + rows.length + '. Щоб відповісти, зроби «Відповісти» на потрібне.');
    for (const r of rows) {
      const c = ctxFor(cfg, cfg.exps[r.experiment], 'tg');
      const msgs = (await env.DB.prepare("SELECT body FROM ticket_messages WHERE ticket_id = ? AND direction = 'in' AND body IS NOT NULL ORDER BY id LIMIT 5").bind(r.id).all()).results;
      const body = msgs.map((m) => m.body).join('\n— ').slice(0, 1500) || r.preview || '(без тексту)';
      const out = c.T('owner_open', {
        flag: r.critical ? '🚨 КРИТИЧНЕ\n' : '', ticket_id: r.id, date: fmtDate(new Date(r.created_at), c.S.timezone),
        days: Math.max(0, Math.floor((Date.now() - new Date(r.created_at).getTime()) / DAY)),
        who: whoLabel({ username: r.username, first_name: r.first_name, tg_id: r.tg_id }), text: body
      });
      const res = await tg(env, 'sendMessage', { chat_id: chatId, text: out });
      if (res.ok) { try { const j = await res.json(); await mapOwnerMsg(env, j.result.message_id, r.id); } catch (e) { console.error('map failed'); } }
    }
  }
}
