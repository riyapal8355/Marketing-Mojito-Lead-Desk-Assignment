import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function runDigestScenarioInTimezone(tz) {
  const script = `
    import { openDb, migrate } from './server/db.js';
    import { digestWindow, runDigest } from './server/lib/digest.js';
    import { createMailer } from './server/lib/mailer.js';

    const db = openDb(':memory:');
    migrate(db);

    // Triggered at 9:00 AM IST on 2026-12-24 -> covers 2026-12-23 in IST.
    const now = new Date('2026-12-24T09:00:00.000+05:30');
    const win = digestWindow(now);

    const insert = db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
    );

    // Just before start: 2026-12-22 23:59:59.999 IST
    insert.run('Before Start', 'before@test.example', 'Hi', 'sales', '2026-12-22T18:29:59.999Z');
    // Exactly at start: 2026-12-23 00:00:00.000 IST
    insert.run('Exact Start', 'start@test.example', 'Hi', 'sales', '2026-12-22T18:30:00.000Z');
    // Early morning IST (late night UTC): 2026-12-23 02:30:00.000 IST
    insert.run('Early IST', 'early@test.example', 'Hi', 'sales', '2026-12-22T21:00:00.000Z');
    // Late evening IST: 2026-12-23 23:30:00.000 IST
    insert.run('Late IST', 'late@test.example', 'Hi', 'sales', '2026-12-23T18:00:00.000Z');
    // Immediately before end: 2026-12-23 23:59:59.999 IST
    insert.run('Just Before End', 'before-end@test.example', 'Hi', 'sales', '2026-12-23T18:29:59.999Z');
    // Exactly at end (next-day 00:00:00.000 IST): 2026-12-24 00:00:00.000 IST
    insert.run('Exact End', 'end@test.example', 'Hi', 'sales', '2026-12-23T18:30:00.000Z');

    const mailer = createMailer(db, { delayMs: 0 });
    const result = await runDigest(db, mailer, now);

    console.log(JSON.stringify({
      ymd: win.ymd,
      start: win.start.toISOString(),
      end: win.end.toISOString(),
      count: result.count,
      names: result.leads.map((l) => l.name),
    }));
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: ROOT_DIR,
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  });

  assert.equal(res.status, 0, `Child process failed for TZ=${tz}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

for (const tz of ['UTC', 'Asia/Kolkata']) {
  test(`digestWindow returns IST half-open [start, nextDayStart) boundaries when TZ=${tz}`, () => {
    const out = runDigestScenarioInTimezone(tz);
    assert.equal(out.ymd, '2026-12-23');
    assert.equal(out.start, '2026-12-22T18:30:00.000Z');
    assert.equal(out.end, '2026-12-23T18:30:00.000Z');
  });

  test(`runDigest includes [start, end) IST records and excludes outside records when TZ=${tz}`, () => {
    const out = runDigestScenarioInTimezone(tz);
    assert.deepEqual(out.names, ['Exact Start', 'Early IST', 'Late IST', 'Just Before End']);
    assert.equal(out.count, 4);
  });
}
