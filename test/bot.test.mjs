import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, stubTelegram, msg, cb } from './harness.mjs';
import { handleUpdate } from '../src/bot.js';
import { runCron } from '../src/cron.js';
import worker from '../src/index.js';
import { validateConfig } from '../src/validate.js';
import { readFileSync } from 'node:fs';

const U = 42, OWNER = 1000;
const kyivNoon = (daysFromNow) => { const d = new Date(Date.now() + (daysFromNow || 0) * 86400000); d.setUTCHours(10, 0, 0, 0); return d; };
const btns = (call) => (call.body.reply_markup && call.body.reply_markup.inline_keyboard || []).flat();

async function onboard(env, tg, user) {
  await handleUpdate(msg(user, '/start'), env);
  await handleUpdate(cb(user, 'ob:0:0'), env);   // welcome
  await handleUpdate(cb(user, 'ob:1:1'), env);   // android
  await handleUpdate(cb(user, 'ob:2:0'), env);   // author
}

test('configs pass validation', () => {
  const base = JSON.parse(readFileSync(new URL('../experiments/_base.json', import.meta.url)));
  const alpha = JSON.parse(readFileSync(new URL('../experiments/alpha.json', import.meta.url)));
  assert.deepEqual(validateConfig(alpha, base), []);
});

test('onboarding from config: steps, attrs, links pinned, memo, events', async () => {
  const env = makeEnv(); const tg = stubTelegram();
  await handleUpdate(msg(U, '/start'), env);
  assert.match(tg.last(U).body.text, /Mimeon|Привіт/);
  await handleUpdate(cb(U, 'ob:0:0'), env);
  assert.equal(btns(tg.last(U)).length, 2);                  // platform question
  await handleUpdate(cb(U, 'ob:0:0'), env);                  // stale double press: ignored
  await handleUpdate(cb(U, 'ob:1:1'), env);
  await handleUpdate(cb(U, 'ob:2:0'), env);
  const e = await env.DB.prepare('SELECT * FROM enrollments WHERE tg_id = ?').bind(U).first();
  assert.equal(e.status, 'active');
  assert.deepEqual(JSON.parse(e.attrs), { platform: 'android', role: 'author' });
  assert.ok(tg.some((c) => c.method === 'pinChatMessage'));
  assert.ok(tg.sent(U).some((c) => /play\.google\.com/.test(c.body.text)));
  const types = (await env.DB.prepare('SELECT type FROM events WHERE tg_id = ? ORDER BY id').bind(U).all()).results.map((r) => r.type);
  assert.deepEqual(types, ['started', 'step:welcome', 'step:platform', 'step:role', 'activated']);
  // the menu answers with the Android app button
  await handleUpdate(msg(U, '📱 Google Play'), env);
  assert.ok(/play\.google\.com/.test(tg.last(U).body.text));
});

test('entry code and channel text override, unknown code falls back to default', async () => {
  const env = makeEnv(); const tg = stubTelegram();
  const c = JSON.parse((await env.DB.prepare("SELECT config FROM experiments WHERE code = 'alpha'").first()).config);
  c.entries.lnd1 = 'landing-1';
  c.channels = { 'landing-1': { texts: { welcome: 'Вітаємо з лендингу!' } } };
  c.flag_rules = [{ when: { channel: 'landing-1' }, flags: { new_feed: true } }];
  await env.DB.prepare("UPDATE experiments SET config = ? WHERE code = 'alpha'").bind(JSON.stringify(c)).run();
  await handleUpdate(msg(7, '/start lnd1'), env);
  assert.equal(tg.last(7).body.text, 'Вітаємо з лендингу!');
  await handleUpdate(cb(7, 'ob:0:0'), env); await handleUpdate(cb(7, 'ob:1:0'), env); await handleUpdate(cb(7, 'ob:2:2'), env);
  const e = await env.DB.prepare('SELECT channel, flags FROM enrollments WHERE tg_id = 7').first();
  assert.equal(e.channel, 'landing-1');
  assert.deepEqual(JSON.parse(e.flags), { new_feed: true });
  await handleUpdate(msg(8, '/start nosuchcode'), env);
  assert.equal((await env.DB.prepare('SELECT channel FROM enrollments WHERE tg_id = 8').first()).channel, 'tg');
});

test('no active experiment: polite answer, nothing stored', async () => {
  const env = makeEnv(); const tg = stubTelegram();
  await env.DB.prepare("UPDATE experiments SET config = json_set(config, '$.status', 'closed') WHERE code = 'alpha'").run();
  await handleUpdate(msg(9, '/start'), env);
  assert.match(tg.last(9).body.text, /немає відкритого тесту/);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM enrollments').first()).n, 0);
});

test('support ticket with a file, owner reply delivered, /close', async () => {
  const env = makeEnv(); const tg = stubTelegram();
  await onboard(env, tg, U);
  await handleUpdate(msg(U, 'Повідомлення команді'), env);
  await handleUpdate(msg(U, 'Не відкривається стрічка'), env);
  const alert = tg.last(OWNER);
  assert.match(alert.body.text, /Звернення #1/);
  await handleUpdate(msg(U, undefined, { photo: [{ file_id: 'F', file_unique_id: 'UQ', file_size: 3 }], caption: 'скрін' }), env);
  const f = await env.DB.prepare('SELECT * FROM files').first();
  assert.equal(f.status, 'stored');
  assert.ok(env.FILES._map.has(f.r2_key));
  // owner replies to the alert (message id of the alert = the stub's id)
  const alertId = (await env.DB.prepare('SELECT owner_msg_id FROM owner_msgs ORDER BY owner_msg_id LIMIT 1').first()).owner_msg_id;
  tg.clear();
  await handleUpdate(msg(OWNER, 'Дякуємо, вже виправляємо', { reply_to_message: { message_id: alertId } }), env);
  const ob = await env.DB.prepare('SELECT * FROM outbox').first();
  assert.ok(ob, 'queued');
  const t = await env.DB.prepare('SELECT status, first_reply_at FROM tickets WHERE id = 1').first();
  assert.equal(t.status, 'in_progress'); assert.ok(t.first_reply_at);
  await handleUpdate(msg(OWNER, '/close 1'), env);
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id = 1').first()).status, 'closed');
});

test('survey: answers, skip, completion event; repeat entry says done', async () => {
  const env = makeEnv(); const tg = stubTelegram();
  await onboard(env, tg, U);
  await handleUpdate(msg(U, 'Фідбек'), env);
  await handleUpdate(msg(U, 'Відкрив і подивився стрічку'), env);
  await handleUpdate(msg(U, 'Онбординг пройшов швидко'), env);
  const sv = await env.DB.prepare('SELECT * FROM surveys').first();
  for (let q = 3; q <= 6; q++) await handleUpdate(cb(U, 'sv:na:' + sv.id + ':' + q), env);
  const done = await env.DB.prepare('SELECT status FROM surveys').first();
  assert.equal(done.status, 'completed');
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM answers WHERE status = 'skipped'").first()).n, 4);
  assert.ok(await env.DB.prepare("SELECT 1 FROM events WHERE type = 'survey_completed'").first());
  await handleUpdate(msg(U, 'Фідбек'), env);
  assert.match(tg.last(U).body.text, /вже|завершено|Дякуємо/i);
});

test('cron rules: day 5 nudge, day 14 invite once, reminders, mute stops them, quiet hours', async () => {
  const env = makeEnv(); const tg = stubTelegram();
  await onboard(env, tg, U);
  const shift = (days) => env.DB.prepare("UPDATE events SET at = ? WHERE type = 'activated'").bind(new Date(Date.now() - days * 86400000).toISOString()).run();
  await env.DB.prepare('UPDATE enrollments SET last_activity_at = NULL').run();
  await shift(6); tg.clear();
  await runCron(env, kyivNoon());
  assert.equal(tg.sent(U).length, 1, 'day 5 nudge');
  await runCron(env, kyivNoon());
  assert.equal(tg.sent(U).length, 1, 'only once');
  await shift(15); tg.clear();
  await runCron(env, kyivNoon());
  assert.equal(tg.sent(U).length, 1, 'invite');
  assert.equal(btns(tg.last(U))[0].callback_data, 'sv:start');
  assert.ok(await env.DB.prepare("SELECT 1 FROM events WHERE type = 'survey_invited'").first());
  // reminder 3 days after the invite
  await env.DB.prepare("UPDATE events SET at = ? WHERE type = 'survey_invited'").bind(new Date(Date.now() - 4 * 86400000).toISOString()).run();
  tg.clear(); await runCron(env, kyivNoon());
  assert.equal(tg.sent(U).length, 1, 'reminder 1');
  // muted: nothing more
  await handleUpdate(cb(U, 'pt:mute'), env);
  await env.DB.prepare("UPDATE events SET at = ? WHERE type = 'survey_invited'").bind(new Date(Date.now() - 7 * 86400000).toISOString()).run();
  await env.DB.prepare('UPDATE enrollments SET last_activity_at = NULL').run();
  tg.clear(); await runCron(env, kyivNoon());
  assert.equal(tg.sent(U).length, 0, 'muted');
  // night (23:30 Kyiv): nothing even when due
  await handleUpdate(cb(U, 'pt:unmute'), env);
  await env.DB.prepare('UPDATE enrollments SET last_activity_at = NULL').run();
  const night = kyivNoon(); night.setUTCHours(21, 30);
  tg.clear(); await runCron(env, night);
  assert.equal(tg.sent(U).length, 0, 'quiet hours');
});

test('delete my data removes everything and R2 files', async () => {
  const env = makeEnv(); const tg = stubTelegram();
  await onboard(env, tg, U);
  await handleUpdate(msg(U, 'Повідомлення команді'), env);
  await handleUpdate(msg(U, undefined, { photo: [{ file_id: 'F', file_unique_id: 'UQ', file_size: 3 }] }), env);
  assert.equal(env.FILES._map.size, 1);
  await handleUpdate(cb(U, 'pt:delyes'), env);
  for (const t of ['participants', 'enrollments', 'tickets', 'files', 'ticket_messages']) {
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM ' + t).first()).n, 0, t);
  }
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'data_deleted' AND tg_id IS NULL").first()).n, 1);
  assert.equal(env.FILES._map.size, 0);
  assert.ok(tg.sent(OWNER).some((c) => /видалив/.test(c.body.text)));
});

test('dashboard API: owner and Claude allowed, others 403, workers.dev 404, files safe', async () => {
  const env = makeEnv({ sessions: { own: { owner: true, role: 'superadmin', service: null }, cl: { owner: false, role: 'tester', service: 'claude-tester' }, an: { owner: false, role: 'tester', service: 'anty-tester' }, pp: { owner: false, role: null, service: null } } });
  const tg = stubTelegram();
  await onboard(env, tg, U);
  await handleUpdate(msg(U, 'Повідомлення команді'), env);
  await handleUpdate(msg(U, undefined, { document: { file_id: 'D', file_unique_id: 'DU', file_size: 3, mime_type: 'image/svg+xml', file_name: 'x.svg' } }), env);
  const get = (path, sess, host) => worker.fetch(new Request('https://' + (host || 'mykola.pp.ua') + '/api/mimeon' + path, { headers: sess ? { cookie: 'mk_in=1; mk_s=' + sess } : {} }), env, {});
  assert.equal((await get('/overview', null)).status, 403);
  assert.equal((await get('/overview', 'pp')).status, 403);
  assert.equal((await get('/overview', 'an')).status, 403);
  assert.equal((await get('/overview', 'own', 'mimeon-bot.hanizex.workers.dev')).status, 404);
  const ov = await (await get('/overview', 'own')).json();
  assert.equal(ov.experiment.code, 'alpha');
  assert.equal(ov.experiment.funnel.find((s) => s.event === 'activated').total, 1);
  assert.equal(ov.experiment.funnel.find((s) => s.event === 'activated').by.android, 1);
  assert.equal((await (await get('/me', 'cl')).json()).who, 'claude-tester');
  const parts = await (await get('/participants?exp=alpha', 'cl')).json();
  assert.equal(parts.rows.length, 1);
  const detail = await (await get('/participant?tg=' + U, 'own')).json();
  assert.equal(detail.enrollments[0].attrs.platform, 'android');
  const tk = await (await get('/ticket?id=1', 'own')).json();
  const file = await get('/file?id=' + tk.files[0].id, 'own');
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'application/octet-stream');
  assert.match(file.headers.get('content-disposition'), /^attachment/);
  assert.match(file.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await worker.fetch(new Request('https://mykola.pp.ua/api/mimeon/overview', { method: 'POST' }), env, {})).status, 405);
});

test('webhook needs the secret token', async () => {
  const env = makeEnv(); stubTelegram();
  const r = await worker.fetch(new Request('https://mimeon-bot.hanizex.workers.dev/', { method: 'POST', body: '{}' }), env, { waitUntil() {} });
  assert.equal(r.status, 403);
});
