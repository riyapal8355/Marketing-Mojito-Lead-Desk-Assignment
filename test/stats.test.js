import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer } from './helpers.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function startWithDb(db, clock) {
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock });
  const server = await new Promise((resolvePromise) => {
    const s = app.listen(0, () => resolvePromise(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, { method = 'GET', body } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  return {
    request,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}

test('GET /api/stats counts existing leads created today in IST and enforces [start, end) boundaries', async (ctx) => {
  // 2026-12-24 10:00:00 IST -> today IST is 2026-12-24:
  //   start = 2026-12-23T18:30:00.000Z (00:00:00.000 IST)
  //   end   = 2026-12-24T18:30:00.000Z (00:00:00.000 IST next day)
  const fixedNow = new Date('2026-12-24T10:00:00.000+05:30');
  const t = await startTestServer({ clock: () => fixedNow });
  ctx.after(async () => {
    await t.close();
    t.db.close();
  });

  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  // Before today's IST midnight (2026-12-23 23:59:59.999 IST) -> excluded
  insert.run('Before Midnight', 'before@test.example', 'Hi', 'sales', '2026-12-23T18:29:59.999Z');
  // Exactly at today's IST midnight (2026-12-24 00:00:00.000 IST) -> included
  insert.run('Exact Midnight', 'midnight@test.example', 'Hi', 'sales', '2026-12-23T18:30:00.000Z');
  // Existing lead mid-day IST (2026-12-24 09:30:00.000 IST) -> included
  insert.run('Morning Lead', 'morning@test.example', 'Hi', 'sales', '2026-12-24T04:00:00.000Z');
  // Immediately before next-day IST midnight (2026-12-24 23:59:59.999 IST) -> included
  insert.run('Before Next Midnight', 'late@test.example', 'Hi', 'sales', '2026-12-24T18:29:59.999Z');
  // Exactly at next-day IST midnight (2026-12-25 00:00:00.000 IST) -> excluded
  insert.run('Next Midnight', 'next@test.example', 'Hi', 'sales', '2026-12-24T18:30:00.000Z');

  const res = await t.request('/api/stats');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { leadsToday: 3 });
});

test('POST /api/leads updates GET /api/stats count from persistent SQLite data', async (ctx) => {
  const t = await startTestServer();
  ctx.after(async () => {
    await t.close();
    t.db.close();
  });

  const before = await t.request('/api/stats');
  assert.equal(before.status, 200);
  assert.deepEqual(before.body, { leadsToday: 0 });

  const created = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'New Lead', email: 'new@test.example', message: 'Hello' },
  });
  assert.equal(created.status, 201);

  const after = await t.request('/api/stats');
  assert.equal(after.status, 200);
  assert.deepEqual(after.body, { leadsToday: 1 });
});

test('Two app instances sharing a SQLite file return the same leadsToday count (simulating restarts/multi-instance)', async (ctx) => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-stats-'));
  const dbPath = join(dir, 'test.db');
  const db1 = openDb(dbPath);
  migrate(db1);
  const db2 = openDb(dbPath);

  const s1 = await startWithDb(db1);
  const s2 = await startWithDb(db2);

  ctx.after(async () => {
    await s1.close();
    await s2.close();
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const created = await s1.request('/api/leads', {
    method: 'POST',
    body: { name: 'Instance One', email: 'one@test.example', message: 'Hello' },
  });
  assert.equal(created.status, 201);

  const r1 = await s1.request('/api/stats');
  const r2 = await s2.request('/api/stats');
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual(r1.body, { leadsToday: 1 });
  assert.deepEqual(r2.body, { leadsToday: 1 });
});

function runStatsInTimezone(tz) {
  const script = `
    import { openDb, migrate } from './server/db.js';
    import { createApp } from './server/app.js';
    import { createMailer } from './server/lib/mailer.js';

    const db = openDb(':memory:');
    migrate(db);

    // 2026-12-24 01:00:00 IST is 2026-12-23 19:30:00Z (previous calendar day in UTC!)
    const fixedNow = new Date('2026-12-24T01:00:00.000+05:30');
    const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => fixedNow });
    const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;

    try {
      const insert = db.prepare(
        'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
      );
      // Yesterday 23:59:59.999 IST -> excluded
      insert.run('Yesterday Late', 'y@test.example', 'Hi', 'sales', '2026-12-23T18:29:59.999Z');
      // Today 00:00:00.000 IST -> included
      insert.run('Today Midnight', 'm@test.example', 'Hi', 'sales', '2026-12-23T18:30:00.000Z');
      // Today 00:30:00.000 IST -> included
      insert.run('Today Early', 'e@test.example', 'Hi', 'sales', '2026-12-23T19:00:00.000Z');
      // Next day 00:00:00.000 IST -> excluded
      insert.run('Tomorrow Midnight', 't@test.example', 'Hi', 'sales', '2026-12-24T18:30:00.000Z');

      const res = await fetch(base + '/api/stats', { headers: { connection: 'close' } });
      const body = await res.json();
      console.log(JSON.stringify({ status: res.status, body }));
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      db.close();
    }
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: ROOT_DIR,
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(res.status, 0, `Child process failed for TZ=${tz}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

for (const tz of ['UTC', 'Asia/Kolkata']) {
  test(`GET /api/stats returns accurate IST leadsToday count when TZ=${tz}`, () => {
    const out = runStatsInTimezone(tz);
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { leadsToday: 2 });
  });
}
