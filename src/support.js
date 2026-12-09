// Support: tickets written as a short dialog (text and files), owner alerts, owner replies through a queue that
// delivers only inside the allowed window.

import {
  ctxFor, nowIso, ownerId, whoLabel, fmtTime, windowOpen, nextWindowStart,
  tg, send, inline, sendProactive, emit
} from './lib.js';
import { menuKeyboard } from './bot.js';   // circular import, used only at call time

export async function openDialog(env, c, p, enr, chatId, critical) {
  const now = nowIso();
  if (p.dialog_ticket_id) {
    await env.DB.prepare("UPDATE tickets SET status = 'cancelled' WHERE id = ? AND status = 'draft'").bind(p.dialog_ticket_id).run();
  }
  const r = await env.DB.prepare(
    "INSERT INTO tickets (tg_id, enrollment_id, experiment, critical, status, created_at, last_activity_at) VALUES (?, ?, ?, ?, 'draft', ?, ?)"
  ).bind(p.tg_id, enr.id, enr.experiment, critical ? 1 : 0, now, now).run();
  await env.DB.prepare('UPDATE participants SET dialog_kind = ?, dialog_ticket_id = ?, dialog_at = ? WHERE tg_id = ?')
    .bind(critical ? 'critical' : 'support', r.meta.last_row_id, now, p.tg_id).run();
  return send(env, chatId, c.T(critical ? 'critical_prompt' : 'support_prompt'),
    inline([[{ text: c.T('support_cancel_btn'), callback_data: 'sp:cancel' }]]));
}

export async function closeDialog(env, p) {
  if (p.dialog_ticket_id) {
    await env.DB.prepare("UPDATE tickets SET status = 'cancelled' WHERE id = ? AND status = 'draft'").bind(p.dialog_ticket_id).run();
  }
  await env.DB.prepare('UPDATE participants SET dialog_kind = NULL, dialog_ticket_id = NULL, dialog_at = NULL WHERE tg_id = ?').bind(p.tg_id).run();
}

export async function onSupportCallback(env, c, p, enr, chatId, data) {
  if (!p.dialog_kind || !p.dialog_ticket_id) return;
  const t = await env.DB.prepare('SELECT id, status FROM tickets WHERE id = ?').bind(p.dialog_ticket_id).first();
  if (data === 'sp:cancel') {
    if (t && t.status === 'draft') {
      await closeDialog(env, p);
      return send(env, chatId, c.T('support_cancelled'), menuKeyboard(c, enr));
    }
    return;
  }
  if (data === 'sp:done') {
    await closeDialog(env, p);
    if (!t || t.status === 'draft') return send(env, chatId, c.T('support_nothing'), menuKeyboard(c, enr));
    return send(env, chatId, c.T('support_done', { ticket_id: t.id }), menuKeyboard(c, enr));
  }
}

function extractAttachment(msg) {
  if (msg.photo && msg.photo.length) {
    const ph = msg.photo[msg.photo.length - 1];
    return { kind: 'photo', file_id: ph.file_id, unique: ph.file_unique_id, size: ph.file_size || 0, mime: 'image/jpeg', name: null };
  }
  for (const k of ['video', 'document', 'animation', 'voice', 'audio', 'video_note']) {
    const f = msg[k];
    if (f && f.file_id) return { kind: k, file_id: f.file_id, unique: f.file_unique_id, size: f.file_size || 0, mime: f.mime_type || null, name: f.file_name || null };
  }
  return null;
}

function extFor(att) {
  if (att.name && att.name.indexOf('.') > 0) return att.name.split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
  const map = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'audio/ogg': 'ogg', 'application/pdf': 'pdf' };
  return map[att.mime] || (att.kind === 'photo' ? 'jpg' : ['video', 'video_note', 'animation'].includes(att.kind) ? 'mp4' : att.kind === 'voice' ? 'ogg' : 'bin');
}

export async function handleDialogMessage(env, c, p, enr, chatId, msg) {
  const S = c.S;
  const tid = p.dialog_ticket_id;
  const ttl = (parseInt(S.dialog_minutes, 10) || 30) * 60000;
  if (!tid || !p.dialog_at || Date.now() - new Date(p.dialog_at).getTime() > ttl) {
    await closeDialog(env, p);
    return send(env, chatId, c.T('unknown_text'), menuKeyboard(c, enr));
  }
  const text = (msg.text || msg.caption || '').trim();
  const att = extractAttachment(msg);
  if (!text && !att) return send(env, chatId, c.T('support_unsupported'));

  const now = nowIso();
  const critical = p.dialog_kind === 'critical';
  const mr = await env.DB.prepare("INSERT INTO ticket_messages (ticket_id, tg_id, direction, body, telegram_message_id, created_at) VALUES (?, ?, 'in', ?, ?, ?)")
    .bind(tid, p.tg_id, text || null, msg.message_id, now).run();
  const first = await env.DB.prepare("UPDATE tickets SET status = 'new', preview = ?, last_activity_at = ? WHERE id = ? AND status = 'draft'")
    .bind((text || '(файл)').slice(0, 200), now, tid).run();
  const isFirst = first.meta.changes === 1;
  if (!isFirst) await env.DB.prepare('UPDATE tickets SET last_activity_at = ? WHERE id = ?').bind(now, tid).run();
  await env.DB.prepare('UPDATE participants SET dialog_at = ? WHERE tg_id = ?').bind(now, p.tg_id).run();
  if (isFirst) await emit(env, enr, critical ? 'ticket_critical' : 'ticket', { ticket_id: tid });

  const ownerOk = await notifyOwner(env, c, p, msg, tid, critical, isFirst, text, !!att);
  const vars = { ticket_id: tid, hours: S.first_response_hours || '72', from: S.quiet_start || '08:00', to: S.quiet_end || '20:00' };
  if (isFirst) {
    const key = critical ? (ownerOk ? 'critical_saved' : 'critical_saved_noalert') : 'support_saved';
    await send(env, chatId, c.T(key, vars), inline([[{ text: c.T('support_done_btn'), callback_data: 'sp:done' }]]));
  } else {
    await tg(env, 'setMessageReaction', { chat_id: chatId, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] });
  }
  if (att) await storeAttachment(env, c, p, chatId, tid, mr.meta.last_row_id, att);
}

async function notifyOwner(env, c, p, msg, tid, critical, isFirst, text, hasAtt) {
  const owner = ownerId(env);
  if (!owner) return false;
  const body = c.T(isFirst ? 'owner_new' : 'owner_more', {
    flag: critical ? '🚨 КРИТИЧНЕ\n' : '', ticket_id: tid, who: whoLabel(p), text: text || (hasAtt ? '(файл нижче)' : '')
  });
  let ok = false;
  const res = await tg(env, 'sendMessage', { chat_id: owner, text: body });
  if (res.ok) {
    ok = true;
    try { const j = await res.json(); await mapOwnerMsg(env, j.result.message_id, tid); } catch (e) { console.error('owner map failed'); }
  }
  if (hasAtt) {
    const cp = await tg(env, 'copyMessage', { chat_id: owner, from_chat_id: p.tg_id, message_id: msg.message_id });
    if (cp.ok) {
      try { const j = await cp.json(); await mapOwnerMsg(env, j.result.message_id, tid); } catch (e) { console.error('owner map failed'); }
    }
  }
  return ok;
}

export function mapOwnerMsg(env, ownerMsgId, tid) {
  return env.DB.prepare('INSERT OR REPLACE INTO owner_msgs (owner_msg_id, ticket_id) VALUES (?, ?)').bind(ownerMsgId, tid).run();
}

async function storeAttachment(env, c, p, chatId, tid, msgRowId, att) {
  const maxMb = parseInt(c.S.max_file_mb, 10) || 20;
  let status = 'stored', key = null, size = att.size || 0;
  if (size > maxMb * 1048576) status = 'too_large';
  else {
    try {
      const g = await tg(env, 'getFile', { file_id: att.file_id });
      if (!g.ok) throw new Error('getFile ' + g.status);
      const gj = await g.json();
      if (gj.result.file_size) size = gj.result.file_size;
      if (size > maxMb * 1048576) status = 'too_large';
      else {
        const dl = await fetch('https://api.telegram.org/file/bot' + env.BOT_TOKEN + '/' + gj.result.file_path);
        if (!dl.ok) throw new Error('download ' + dl.status);
        const buf = await dl.arrayBuffer();
        key = (env.R2_PREFIX || '') + p.tg_id + '/' + tid + '/' + Date.now() + '-' + att.unique + '.' + extFor(att);
        await env.FILES.put(key, buf, att.mime ? { httpMetadata: { contentType: att.mime } } : undefined);
        size = buf.byteLength;
      }
    } catch (e) {
      status = 'failed';
      console.error('attachment failed: ' + (e && e.message));
    }
  }
  await env.DB.prepare('INSERT INTO files (tg_id, ticket_id, message_id, kind, mime, file_name, size, r2_key, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(p.tg_id, tid, msgRowId, att.kind, att.mime, att.name, size, key, status, nowIso()).run();
  if (status === 'too_large') await send(env, chatId, c.T('support_too_large', { mb: maxMb }));
}

// The owner presses "Reply" on a ticket alert: the text is queued and delivered inside the window.
export async function tryOwnerReply(env, cfg, msg, chatId) {
  const map = await env.DB.prepare('SELECT ticket_id FROM owner_msgs WHERE owner_msg_id = ?').bind(msg.reply_to_message.message_id).first();
  if (!map) return false;
  const ticket = await env.DB.prepare('SELECT t.id, t.tg_id, e.experiment, e.channel FROM tickets t LEFT JOIN enrollments e ON e.id = t.enrollment_id WHERE t.id = ?')
    .bind(map.ticket_id).first();
  const c = ctxFor(cfg, ticket ? cfg.exps[ticket.experiment] : null, ticket ? ticket.channel : 'tg');
  if (!msg.text) { await send(env, chatId, c.T('owner_text_only')); return true; }
  if (!ticket) return true;
  const now = new Date();
  const nowS = now.toISOString();
  const sendAt = nextWindowStart(c.S, now);
  const ins = await env.DB.prepare("INSERT INTO outbox (tg_id, ticket_id, body, send_after, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)")
    .bind(ticket.tg_id, ticket.id, msg.text, sendAt.toISOString(), nowS).run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO ticket_messages (ticket_id, tg_id, direction, body, created_at) VALUES (?, ?, 'out', ?, ?)").bind(ticket.id, ticket.tg_id, msg.text, nowS),
    env.DB.prepare("UPDATE tickets SET status = 'in_progress', first_reply_at = COALESCE(first_reply_at, ?), last_activity_at = ? WHERE id = ?").bind(nowS, nowS, ticket.id)
  ]);
  if (windowOpen(c.S, now)) await deliverOutbox(env, cfg, 5);
  const row = await env.DB.prepare('SELECT status FROM outbox WHERE id = ?').bind(ins.meta.last_row_id).first();
  const vars = { ticket_id: ticket.id, from: c.S.quiet_start || '08:00', to: c.S.quiet_end || '20:00', time: fmtTime(sendAt, c.S.timezone) };
  await send(env, chatId, c.T(row && row.status === 'sent' ? 'owner_sent' : 'owner_queued', vars));
  return true;
}

// Sends queued replies (only inside the window of the shared settings).
export async function deliverOutbox(env, cfg, limit) {
  const S = Object.assign({}, cfg.base.settings || {});
  const now = new Date();
  if (!windowOpen(S, now)) return 0;
  const rows = await env.DB.prepare("SELECT id, tg_id, ticket_id, body FROM outbox WHERE status = 'queued' AND send_after <= ? ORDER BY id LIMIT ?")
    .bind(now.toISOString(), limit).all();
  let delivered = 0;
  for (const r of rows.results) {
    const claim = await env.DB.prepare("UPDATE outbox SET status = 'sending', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND status = 'queued'")
      .bind(nowIso(), r.id).run();
    if (claim.meta.changes !== 1) continue;
    const enr = await env.DB.prepare('SELECT e.experiment, e.channel FROM tickets t LEFT JOIN enrollments e ON e.id = t.enrollment_id WHERE t.id = ?').bind(r.ticket_id).first();
    const c = ctxFor(cfg, enr ? cfg.exps[enr.experiment] : null, enr ? enr.channel : 'tg');
    const res = await sendProactive(env, r.tg_id, c.T('reply', { ticket_id: r.ticket_id, text: r.body }), null);
    if (res === 'ok') {
      await env.DB.prepare("UPDATE outbox SET status = 'sent', sent_at = ? WHERE id = ?").bind(nowIso(), r.id).run();
      delivered++;
    } else if (res === 'blocked') {
      await env.DB.prepare("UPDATE outbox SET status = 'failed' WHERE id = ?").bind(r.id).run();
    } else {
      await env.DB.prepare("UPDATE outbox SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'queued' END WHERE id = ?").bind(r.id).run();
    }
  }
  return delivered;
}

