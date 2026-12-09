// Mimeon bot v3 (Cloudflare Worker). Telegram webhook (POST /), cron every 5 minutes, and the read-only dashboard API
// behind mykola.pp.ua/api/mimeon/* (service binding only; refused on the public workers.dev host).

import { handleUpdate } from './bot.js';
import { runCron } from './cron.js';
import { adminRoute } from './admin.js';
import { reportIncident } from './lib.js';

const stack = (e) => (e && e.stack ? e.stack : String(e));

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/mimeon/')) {
      if (url.hostname.endsWith('.workers.dev')) return new Response('not found', { status: 404 });
      try { return await adminRoute(request, env, url); }
      catch (e) {
        console.error('admin failed: ' + stack(e));
        return new Response(JSON.stringify({ error: 'internal' }), { status: 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
      }
    }
    if (request.method !== 'POST') return Response.json({ ok: true, service: 'mimeon', version: 3 });
    if (!env.TG_SECRET || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TG_SECRET) {
      return new Response('forbidden', { status: 403 });
    }
    let update;
    try { update = await request.json(); } catch (e) { return new Response('bad request', { status: 400 }); }
    ctx.waitUntil(handleUpdate(update, env).catch((e) => {
      console.error('handle failed: ' + stack(e));
      return reportIncident(env, 'worker', 'handle_failed', stack(e));
    }));
    return new Response('ok');
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env).catch((e) => {
      console.error('cron failed: ' + stack(e));
      return reportIncident(env, 'cron', 'run_failed', stack(e));
    }));
  }
};
