import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

function instrumentDb(db) {
  let executions = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    for (const fn of ['get', 'all', 'run']) {
      const orig = stmt[fn].bind(stmt);
      stmt[fn] = (...args) => {
        executions += 1;
        return orig(...args);
      };
    }
    return stmt;
  };
  return {
    reset() {
      executions = 0;
    },
    get count() {
      return executions;
    },
  };
}

async function startInstrumentedServer(ctx) {
  const db = openDb(':memory:');
  migrate(db);
  const queries = instrumentDb(db);
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  ctx.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    db.close();
  });

  async function request(path, { method = 'GET', body, userId } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        connection: 'close',
        ...(userId ? { 'x-user-id': String(userId) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  return { db, queries, request };
}

test('GET /api/leads returns empty array when no leads exist', async (ctx) => {
  const t = await startInstrumentedServer(ctx);
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, []);
});

test('GET /api/leads returns owner_name, notes_count, expected fields, and created_at DESC order for multiple leads and notes', async (ctx) => {
  const t = await startInstrumentedServer(ctx);
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, phone, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const insertNote = t.db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)'
  );

  const l1 = insertLead.run('Oldest Lead', 'old@test.example', '9990001111', 'First', 'sales', 2, '2026-12-20T10:00:00.000Z');
  const l2 = insertLead.run('Middle Lead', 'mid@test.example', null, 'Second', 'accounts', null, '2026-12-21T10:00:00.000Z');
  const l3 = insertLead.run('Newest Lead', 'new@test.example', '9990003333', 'Third', 'sales', 1, '2026-12-22T10:00:00.000Z');

  insertNote.run(l1.lastInsertRowid, 2, 'Note 1', 'Note 1', '2026-12-20T11:00:00.000Z');
  insertNote.run(l1.lastInsertRowid, 1, 'Note 2', 'Note 2', '2026-12-20T12:00:00.000Z');
  insertNote.run(l3.lastInsertRowid, 1, 'Only Note', 'Only Note', '2026-12-22T11:00:00.000Z');

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 3);

  assert.deepEqual(
    res.body.map((r) => ({
      name: r.name,
      owner_name: r.owner_name,
      notes_count: r.notes_count,
      team: r.team,
      owner_id: r.owner_id,
    })),
    [
      { name: 'Newest Lead', owner_name: 'User 1', notes_count: 1, team: 'sales', owner_id: 1 },
      { name: 'Middle Lead', owner_name: null, notes_count: 0, team: 'accounts', owner_id: null },
      { name: 'Oldest Lead', owner_name: 'User 2', notes_count: 2, team: 'sales', owner_id: 2 },
    ]
  );
  assert.equal(typeof res.body[0].id, 'number');
  assert.equal(res.body[0].source, 'website');
  assert.equal(res.body[0].phone, '9990003333');
  assert.equal(res.body[1].phone, null);
});

test('GET /api/leads executes constant O(1) SQL queries regardless of lead count (exposes N+1 bottleneck)', async (ctx) => {
  const t = await startInstrumentedServer(ctx);
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const insertNote = t.db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)'
  );

  for (let i = 0; i < 5; i++) {
    const info = insertLead.run(`Lead ${i}`, `lead${i}@test.example`, 'Msg', 'sales', 2, `2026-12-20T10:00:0${i}.000Z`);
    insertNote.run(info.lastInsertRowid, 2, 'Note', 'Note', '2026-12-20T11:00:00.000Z');
  }

  t.queries.reset();
  const smallRes = await t.request('/api/leads', { userId: 1 });
  const smallQueryCount = t.queries.count;
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.body.length, 5);

  for (let i = 5; i < 50; i++) {
    const info = insertLead.run(`Lead ${i}`, `lead${i}@test.example`, 'Msg', 'sales', 2, `2026-12-21T10:00:${String(i).padStart(2, '0')}.000Z`);
    insertNote.run(info.lastInsertRowid, 2, 'Note', 'Note', '2026-12-21T11:00:00.000Z');
  }

  t.queries.reset();
  const largeRes = await t.request('/api/leads', { userId: 1 });
  const largeQueryCount = t.queries.count;
  assert.equal(largeRes.status, 200);
  assert.equal(largeRes.body.length, 50);

  // 1 query for requireUser + 1 query for the leads list = 2 queries total (must not scale with N).
  assert.equal(smallQueryCount, largeQueryCount, `Query count grew with N (${smallQueryCount} for 5 leads vs ${largeQueryCount} for 50 leads)`);
  assert.ok(largeQueryCount <= 2, `Expected <= 2 queries for 50 leads, got ${largeQueryCount}`);
});
