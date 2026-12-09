// Uploads experiments/*.json into the experiments table of D1.
//   node scripts/push-config.mjs test         -> mimeon-test (test bot)
//   node scripts/push-config.mjs production   -> mimeon (@MimeonBot)
// Add --dry-run to only validate and print the SQL. The bot picks the new config up within 60 seconds.
import { readFileSync, readdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../src/validate.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2];
const DB = { test: ['mimeon-test', []], production: ['mimeon', ['--env', 'production']] }[target];
if (!DB) { console.error('usage: node scripts/push-config.mjs test|production [--dry-run]'); process.exit(2); }
const dir = join(ROOT, 'experiments');
const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
const base = JSON.parse(readFileSync(join(dir, '_base.json'), 'utf8'));
const sq = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const now = new Date().toISOString();
let bad = 0, sql = '';
for (const f of files) {
  const c = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  if (c.code !== '_base') {
    const errs = validateConfig(c, base);
    if (errs.length) { bad++; console.error('# ' + f + ':\n  ' + errs.join('\n  ')); continue; }
  }
  sql += 'INSERT OR REPLACE INTO experiments (code, config, updated_at) VALUES (' + sq(c.code) + ', ' + sq(JSON.stringify(c)) + ', ' + sq(now) + ');\n';
  console.log('# ok ' + f + ' (' + c.code + (c.status ? ', ' + c.status : '') + ')');
}
if (bad) process.exit(1);
if (process.argv.includes('--dry-run')) { console.log(sql.slice(0, 400) + '...'); process.exit(0); }
const file = join(mkdtempSync(join(tmpdir(), 'mimeon-')), 'config.sql');
writeFileSync(file, sql);
const r = spawnSync('npx', ['--yes', 'wrangler@4', 'd1', 'execute', DB[0], '--remote', '--file', file, ...DB[1]], { cwd: ROOT, stdio: 'inherit' });
process.exit(r.status || 0);
