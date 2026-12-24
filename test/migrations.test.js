import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { seedDatabase } from '../server/seed.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT_DIR, 'server', 'migrations');

test('Fresh database migration creates expected schema and is safe to re-run', (ctx) => {
  const db = openDb(':memory:');
  ctx.after(() => db.close());

  const firstRun = migrate(db);
  assert.ok(firstRun.includes('001_init.sql'));
  assert.ok(firstRun.includes('002_notes.sql'));
  assert.ok(firstRun.includes('003_notes_content.sql'));

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name);
  for (const name of ['users', 'leads', 'notes', 'outbox', 'schema_migrations']) {
    assert.ok(tables.includes(name), `Expected table ${name} to exist`);
  }

  const noteColumns = db.prepare('PRAGMA table_info(notes)').all().map((c) => c.name);
  assert.ok(noteColumns.includes('body'));
  assert.ok(noteColumns.includes('content'));

  // Re-running migrations must be idempotent
  const secondRun = migrate(db);
  assert.deepEqual(secondRun, []);
});

test('Upgrading from 002_notes schema preserves existing notes and backfills content from body', async (ctx) => {
  const tempMigDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-src-'));
  copyFileSync(join(MIGRATIONS_DIR, '001_init.sql'), join(tempMigDir, '001_init.sql'));
  copyFileSync(join(MIGRATIONS_DIR, '002_notes.sql'), join(tempMigDir, '002_notes.sql'));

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
    rmSync(tempMigDir, { recursive: true, force: true });
  });

  // Simulate pre-003 production database
  const preMigrations = migrate(db, tempMigDir);
  assert.deepEqual(preMigrations, ['001_init.sql', '002_notes.sql']);

  db.prepare("INSERT INTO users (id, name, email, role, team) VALUES (1, 'Asha Rao', 'asha@test.example', 'admin', 'sales')").run();
  const leadId = Number(
    db.prepare("INSERT INTO leads (name, email, message, team) VALUES ('Lead One', 'lead@test.example', 'Hello', 'sales')").run()
      .lastInsertRowid
  );
  db.prepare("INSERT INTO notes (lead_id, author_id, body, created_at) VALUES (?, 1, 'Historical follow-up', '2026-12-01T10:00:00.000Z')").run(
    leadId
  );

  // Run remaining migrations (003+ from server/migrations)
  const applied = migrate(db);
  assert.ok(applied.includes('003_notes_content.sql'));

  // Re-running must do nothing
  assert.deepEqual(migrate(db), []);

  const row = db.prepare('SELECT id, lead_id, author_id, body, content, created_at FROM notes WHERE lead_id = ?').get(leadId);
  assert.equal(row.lead_id, leadId);
  assert.equal(row.author_id, 1);
  assert.equal(row.created_at, '2026-12-01T10:00:00.000Z');
  assert.equal(row.body, 'Historical follow-up');
  assert.equal(row.content, 'Historical follow-up');

  const res = await fetch(`${base}/api/leads/${leadId}`, {
    headers: { 'x-user-id': '1', connection: 'close' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.notes.length, 1);
  assert.equal(body.notes[0].text, 'Historical follow-up');
});

test('Running migrations preserves already-populated notes.content without overwriting it with body', (ctx) => {
  const tempMigDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-preserve-'));
  copyFileSync(join(MIGRATIONS_DIR, '001_init.sql'), join(tempMigDir, '001_init.sql'));
  copyFileSync(join(MIGRATIONS_DIR, '002_notes.sql'), join(tempMigDir, '002_notes.sql'));
  copyFileSync(join(MIGRATIONS_DIR, '003_notes_content.sql'), join(tempMigDir, '003_notes_content.sql'));

  const db = openDb(':memory:');
  ctx.after(() => {
    db.close();
    rmSync(tempMigDir, { recursive: true, force: true });
  });

  migrate(db, tempMigDir);
  db.prepare("INSERT INTO users (id, name, email, role, team) VALUES (1, 'Asha', 'asha@test.example', 'admin', 'sales')").run();
  const leadId = Number(
    db.prepare("INSERT INTO leads (name, email, message, team) VALUES ('Lead', 'l@test.example', 'Hi', 'sales')").run().lastInsertRowid
  );
  db.prepare("INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, 1, 'Legacy body', 'Updated formatted content')").run(
    leadId
  );

  // Apply any newer migrations from real server/migrations
  migrate(db);

  const note = db.prepare('SELECT body, content FROM notes WHERE lead_id = ?').get(leadId);
  assert.equal(note.content, 'Updated formatted content');
});

test('Seed script populates usable note content and prevents duplicate records on re-run', (ctx) => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-seed-'));
  const dbPath = join(dir, 'seed-test.db');

  ctx.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const env = { ...process.env, DB_PATH: dbPath };
  const first = spawnSync(process.execPath, ['server/seed.js'], { cwd: ROOT_DIR, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(first.status, 0, `First seed failed: ${first.stderr}`);

  const db = openDb(dbPath);
  try {
    const usersCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    const leadsCount = db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
    const totalNotes = db.prepare('SELECT COUNT(*) AS n FROM notes').get().n;
    const nullContentNotes = db.prepare('SELECT COUNT(*) AS n FROM notes WHERE content IS NULL').get().n;

    assert.equal(usersCount, 5);
    assert.equal(leadsCount, 400);
    assert.ok(totalNotes > 0);
    assert.equal(nullContentNotes, 0, `Expected all ${totalNotes} seeded notes to have content populated`);

    // Second run must not create duplicate users, leads, or notes
    const second = spawnSync(process.execPath, ['server/seed.js'], { cwd: ROOT_DIR, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(second.status, 0, `Second seed failed: ${second.stderr}`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, usersCount);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, leadsCount);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, totalNotes);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes WHERE content = body').get().n, totalNotes);
  } finally {
    db.close();
  }
});

test('seedDatabase rolls back entire transaction if seeding fails mid-way', (ctx) => {
  const db = openDb(':memory:');
  ctx.after(() => db.close());

  migrate(db);
  db.exec(`
    CREATE TRIGGER fail_note_insert
    BEFORE INSERT ON notes
    BEGIN
      SELECT RAISE(ABORT, 'simulated seed failure');
    END;
  `);

  assert.throws(() => seedDatabase(db), /simulated seed failure/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
});
