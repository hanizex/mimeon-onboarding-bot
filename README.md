# Mimeon Bot

The Telegram bot that runs user tests of **Mimeon**, a mobile app I founded ([App Store](https://apps.apple.com/us/app/mim-network/id6755737164) · [Google Play](https://play.google.com/store/apps/details?id=com.nowords.mim)): it signs testers up, gives them the app, collects support requests with screenshots, runs the end-of-test survey and sends gentle reminders. The founder answers testers straight from Telegram and watches everything on a private dashboard.

The bot's interface and texts are in Ukrainian.

## Versions

| Version | Stack | Where |
|---|---|---|
| **v3** (Dec 2026, current) | Cloudflare Worker + D1 + R2, experiments described as data, dashboard on the owner's site | this folder |
| v2 (Oct to Dec 2026) | Cloudflare Worker, dashboard in Google Sheets via Apps Script | data archived (tables `v2_*`) |
| v1 (2026) | Google Apps Script + Google Sheets | [`v1-apps-script/`](v1-apps-script/) |

## v3: one engine, many experiments

An experiment is a JSON file in [`experiments/`](experiments/). The code only runs what the file describes:

- **Entry links** (`entries`): `t.me/MimeonBot?start=<code>` puts a person into an experiment and a channel (for example a landing page). Without a code, people join the experiment marked `default`.
- **Texts** (`texts`, `channels.<channel>.texts`): override order is channel, then experiment, then [`_base.json`](experiments/_base.json). Different acquisition channels can show different dialogs.
- **Onboarding** (`onboarding`): questions with buttons; each answer is stored as an attribute (`platform`, `role`, anything new).
- **Feature flags** (`flags`, `flag_rules`): flags for the app, set per experiment and by matching the channel or attributes; stored on the enrollment at sign-up.
- **App links** (`links`): chosen by an attribute (iOS or Android).
- **Survey** (`survey`): open questions, one per message, optional "it did not happen" button.
- **Reminder rules** (`rules`): "send text X N days after event Y, unless Z happened", run by one cron every 5 minutes, only between 08:00 and 20:00 Kyiv time.
- **Funnel** (`funnel`, `split_by`): dashboard steps counted from the event log.

Everything people do is written to an `events` table; the funnel and the rules read it. Support tickets, files, the owner's reply queue and incident alerts are shared by all experiments.

## Code

```
src/index.js     fetch (Telegram webhook, dashboard API) and scheduled (cron)
src/bot.js       entry, onboarding, menu, guide, survey, participation, delete-my-data
src/support.js   tickets, files to R2, owner alerts, owner replies through a delivery window
src/cron.js      reply queue and the reminder rules
src/owner.js     owner commands: /status /open /close /replied /incidents /resolve
src/admin.js     read-only dashboard API (site session checked on every request)
src/stats.js     funnel and counters
src/validate.js  config checks
migrations/      D1 schema (0100 archives v2, 0101 is v3)
experiments/     configs: _base.json (shared) and one file per experiment
test/            node:test scenarios on node:sqlite (no dependencies)
```

## Dashboard

`https://mykola.pp.ua/admin/mimeon/` (read-only). The site's Pages Function forwards `/api/mimeon/*` through a service binding to this Worker; the Worker asks the site account service who is signed in and allows only the owner and Claude's test account. The public `workers.dev` host refuses the dashboard API. Uploaded files are served as downloads with a sandbox CSP, except photos and videos.

## Operating

```bash
npm test                                   # scenarios
node scripts/push-config.mjs test          # experiments/*.json -> test bot D1 (validated first)
node scripts/push-config.mjs production    # -> @MimeonBot D1
npx wrangler@4 deploy --env=""             # test bot (mimeon-v2, no cron)
npx wrangler@4 deploy --env production     # @MimeonBot (mimeon-bot, cron */5)
```

Secrets (`wrangler secret put`): `BOT_TOKEN`, `TG_SECRET`, `OWNER_CHAT_ID`. Nothing secret lives in this repository; statistics live in D1.
The Cloudflare free plan allows 5 cron triggers per account and all are in use, so the Worker names stay the same: the cron slot belongs to `mimeon-bot`.

---

Built by [Mykola Kalakutskyi](https://github.com/hanizex): Senior Delivery Manager, founder of Mimeon. [mykola.pp.ua](https://mykola.pp.ua) · [LinkedIn](https://linkedin.com/in/hanizex)
