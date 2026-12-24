import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT_DIR, 'server', 'migrations');

async function startDuplicatesServer(ctx, { delayMs = 20 } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  const app = createApp({ db, mailer: createMailer(db, { delayMs }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  ctx.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    db.close();
  });

  async function request(path, { method = 'POST', body } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        connection: 'close',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  return { db, request };
}

test('Normal lead submission creates one lead and one confirmation email', async (ctx) => {
  const { db, request } = await startDuplicatesServer(ctx);

  const res = await request('/api/leads', {
    body: {
      name: 'Aarav Kapoor',
      email: 'aarav@mail.example',
      phone: '9812345678',
      message: 'Need a website redesign quote.',
      team: 'sales',
      submission_id: 'sub-normal-1',
    },
  });

  assert.equal(res.status, 201);
  assert.equal(typeof res.body.id, 'number');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
});

test('Sequential retry with the same submission_id is idempotent (no duplicate lead or email)', async (ctx) => {
  const { db, request } = await startDuplicatesServer(ctx);
  const payload = {
    name: 'Diya Nair',
    email: 'diya@mail.example',
    message: 'Interested in SEO services.',
    team: 'sales',
    submission_id: 'sub-retry-1',
  };

  const first = await request('/api/leads', { body: payload });
  assert.equal(first.status, 201);

  const second = await request('/api/leads', { body: payload });
  assert.ok([200, 201].includes(second.status), `Expected 200 or 201 on replay, got ${second.status}`);
  assert.equal(second.body.id, first.body.id);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
});

test('Concurrent double-submit with the same submission_id creates only one lead and one email', async (ctx) => {
  const { db, request } = await startDuplicatesServer(ctx, { delayMs: 25 });
  const payload = {
    name: 'Rohan Joshi',
    email: 'rohan@mail.example',
    message: 'Slow mobile double tap.',
    team: 'accounts',
    submission_id: 'sub-concurrent-1',
  };

  const [r1, r2, r3] = await Promise.all([
    request('/api/leads', { body: payload }),
    request('/api/leads', { body: payload }),
    request('/api/leads', { body: payload }),
  ]);

  for (const r of [r1, r2, r3]) {
    assert.ok([200, 201].includes(r.status), `Expected 200 or 201, got ${r.status}`);
    assert.equal(typeof r.body.id, 'number');
  }
  assert.equal(r2.body.id, r1.body.id);
  assert.equal(r3.body.id, r1.body.id);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
});

test('Different legitimate submissions from the same email with distinct submission_ids are not treated as duplicates', async (ctx) => {
  const { db, request } = await startDuplicatesServer(ctx);

  const first = await request('/api/leads', {
    body: {
      name: 'Sara Desai',
      email: 'sara@mail.example',
      message: 'First enquiry about branding.',
      team: 'sales',
      submission_id: 'sub-sara-1',
    },
  });
  const second = await request('/api/leads', {
    body: {
      name: 'Sara Desai',
      email: 'sara@mail.example',
      message: 'Second enquiry about billing.',
      team: 'accounts',
      submission_id: 'sub-sara-2',
    },
  });

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.notEqual(second.body.id, first.body.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
});

test('Multiple submissions without submission_id (null or blank) are allowed as distinct leads', async (ctx) => {
  const { db, request } = await startDuplicatesServer(ctx);

  const r1 = await request('/api/leads', {
    body: { name: 'Client A', email: 'same@mail.example', message: 'First message' },
  });
  const r2 = await request('/api/leads', {
    body: { name: 'Client A', email: 'same@mail.example', message: 'Second message', submission_id: null },
  });
  const r3 = await request('/api/leads', {
    body: { name: 'Client A', email: 'same@mail.example', message: 'Third message', submission_id: '' },
  });
  const r4 = await request('/api/leads', {
    body: { name: 'Client A', email: 'same@mail.example', message: 'Fourth message', submission_id: '   ' },
  });

  for (const r of [r1, r2, r3, r4]) {
    assert.equal(r.status, 201);
  }
  assert.equal(new Set([r1.body.id, r2.body.id, r3.body.id, r4.body.id]).size, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);
});

test('Failed validation does not block a later valid submission using the same submission_id', async (ctx) => {
  const { db, request } = await startDuplicatesServer(ctx);

  const invalid = await request('/api/leads', {
    body: {
      name: 'Vikram Bose',
      email: 'invalid-email',
      message: 'Please call me.',
      submission_id: 'sub-retry-after-400',
    },
  });
  assert.equal(invalid.status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);

  const valid = await request('/api/leads', {
    body: {
      name: 'Vikram Bose',
      email: 'vikram@mail.example',
      message: 'Please call me.',
      submission_id: 'sub-retry-after-400',
    },
  });
  assert.equal(valid.status, 201);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
});

test('Migration 005 preserves all leads, clears duplicate submission_id on later rows, and enforces uniqueness', async (ctx) => {
  const preMigDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig005-'));
  for (const file of [
    '001_init.sql',
    '002_notes.sql',
    '003_notes_content.sql',
    '004_backfill_notes_content.sql',
  ]) {
    copyFileSync(join(MIGRATIONS_DIR, file), join(preMigDir, file));
  }

  const db = openDb(':memory:');
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  ctx.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    db.close();
    rmSync(preMigDir, { recursive: true, force: true });
  });

  migrate(db, preMigDir);

  const insert = db.prepare(
    'INSERT INTO leads (name, email, message, team, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const firstId = Number(insert.run('Earliest', 'e@test.example', 'First', 'sales', 'legacy-dup-1', '2026-12-20T10:00:00.000Z').lastInsertRowid);
  const dupId = Number(insert.run('Duplicate', 'd@test.example', 'Dup', 'sales', 'legacy-dup-1', '2026-12-20T10:00:01.000Z').lastInsertRowid);
  const nullId1 = Number(insert.run('Null One', 'n1@test.example', 'N1', 'sales', null, '2026-12-20T10:00:02.000Z').lastInsertRowid);
  const nullId2 = Number(insert.run('Null Two', 'n2@test.example', 'N2', 'sales', null, '2026-12-20T10:00:03.000Z').lastInsertRowid);

  const applied = migrate(db);
  assert.deepEqual(applied, ['005_unique_submission_id.sql']);
  assert.deepEqual(migrate(db), []);

  // All 4 leads remain preserved
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(firstId).submission_id, 'legacy-dup-1');
  assert.equal(db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(dupId).submission_id, null);
  assert.equal(db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(nullId1).submission_id, null);
  assert.equal(db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(nullId2).submission_id, null);

  // Subsequent API submission with legacy-dup-1 replays the earliest lead id without creating another lead or email
  const replay = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({
      name: 'Earliest',
      email: 'e@test.example',
      message: 'First',
      submission_id: 'legacy-dup-1',
    }),
  });
  assert.ok([200, 201].includes(replay.status));
  const replayBody = await replay.json();
  assert.equal(replayBody.id, firstId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);
});
