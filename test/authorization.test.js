import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

async function setupAuthFixture(ctx) {
  const db = openDb(':memory:');
  migrate(db);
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
        ...(userId !== undefined ? { 'x-user-id': String(userId) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  // Users mirroring README roles/teams
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'accounts' });
  addUser(db, { id: 6, role: 'member', team: 'sales' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const insertNote = db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)'
  );

  const salesMine = Number(
    insertLead.run('Sales Own', 's1@test.example', 'Sales own msg', 'sales', 4, '2026-12-24T01:00:00.000Z').lastInsertRowid
  );
  const salesOtherMember = Number(
    insertLead.run('Sales Peer', 's2@test.example', 'Sales peer msg', 'sales', 6, '2026-12-24T02:00:00.000Z').lastInsertRowid
  );
  const salesUnassigned = Number(
    insertLead.run('Sales Unassigned', 's3@test.example', 'Sales open msg', 'sales', null, '2026-12-24T03:00:00.000Z').lastInsertRowid
  );
  const accountsOwned = Number(
    insertLead.run('Accounts Owned', 'a1@test.example', 'Accounts secret', 'accounts', 5, '2026-12-24T04:00:00.000Z').lastInsertRowid
  );
  const accountsUnassigned = Number(
    insertLead.run('Accounts Unassigned', 'a2@test.example', 'Accounts open', 'accounts', null, '2026-12-24T05:00:00.000Z').lastInsertRowid
  );

  insertNote.run(accountsOwned, 5, 'Confidential accounts note', 'Confidential accounts note', '2026-12-24T04:30:00.000Z');
  insertNote.run(salesOtherMember, 6, 'Peer private follow-up', 'Peer private follow-up', '2026-12-24T02:30:00.000Z');
  insertNote.run(salesMine, 4, 'My own follow-up', 'My own follow-up', '2026-12-24T01:30:00.000Z');

  return {
    db,
    request,
    leads: { salesMine, salesOtherMember, salesUnassigned, accountsOwned, accountsUnassigned },
  };
}

test('Unauthenticated requests are rejected with 401 across lead and note endpoints', async (ctx) => {
  const { request, leads } = await setupAuthFixture(ctx);

  for (const userId of [undefined, '', 'not-a-number', 9999]) {
    const listRes = await request('/api/leads', { userId });
    assert.equal(listRes.status, 401);

    const detailRes = await request(`/api/leads/${leads.salesMine}`, { userId });
    assert.equal(detailRes.status, 401);

    const noteRes = await request(`/api/leads/${leads.salesMine}/notes`, {
      method: 'POST',
      body: { text: 'Unauthorized note' },
      userId,
    });
    assert.equal(noteRes.status, 401);
  }
});

test('Team member can list and access only own or unassigned leads in their team (not other team or peer leads)', async (ctx) => {
  const { request, leads } = await setupAuthFixture(ctx);

  // Sales member (id=4) list
  const listRes = await request('/api/leads', { userId: 4 });
  assert.equal(listRes.status, 200);
  assert.deepEqual(
    listRes.body.map((l) => l.id),
    [leads.salesUnassigned, leads.salesMine]
  );

  // Legitimate detail access
  const ownDetail = await request(`/api/leads/${leads.salesMine}`, { userId: 4 });
  assert.equal(ownDetail.status, 200);
  assert.equal(ownDetail.body.notes.length, 1);
  assert.equal(ownDetail.body.notes[0].text, 'My own follow-up');

  const unassignedDetail = await request(`/api/leads/${leads.salesUnassigned}`, { userId: 4 });
  assert.equal(unassignedDetail.status, 200);

  // Denied detail + notes access on another team's lead
  const otherTeamOwned = await request(`/api/leads/${leads.accountsOwned}`, { userId: 4 });
  assert.ok([403, 404].includes(otherTeamOwned.status), `Expected 403 or 404, got ${otherTeamOwned.status}`);
  assert.equal(otherTeamOwned.body?.notes, undefined);

  const otherTeamUnassigned = await request(`/api/leads/${leads.accountsUnassigned}`, { userId: 4 });
  assert.ok([403, 404].includes(otherTeamUnassigned.status), `Expected 403 or 404, got ${otherTeamUnassigned.status}`);

  // Denied detail + notes access on same-team lead assigned to another member
  const peerDetail = await request(`/api/leads/${leads.salesOtherMember}`, { userId: 4 });
  assert.ok([403, 404].includes(peerDetail.status), `Expected 403 or 404, got ${peerDetail.status}`);
  assert.equal(peerDetail.body?.notes, undefined);
});

test('Team member cannot add notes to another team lead or another member assigned lead, but can add to own/unassigned', async (ctx) => {
  const { db, request, leads } = await setupAuthFixture(ctx);

  // Allowed: own lead and unassigned same-team lead
  const okOwn = await request(`/api/leads/${leads.salesMine}/notes`, {
    method: 'POST',
    userId: 4,
    body: { text: 'Valid own note' },
  });
  assert.equal(okOwn.status, 201);

  const okOpen = await request(`/api/leads/${leads.salesUnassigned}/notes`, {
    method: 'POST',
    userId: 4,
    body: { text: 'Valid unassigned note' },
  });
  assert.equal(okOpen.status, 201);

  // Forbidden: other team lead (owned & unassigned) and peer-owned lead
  for (const targetId of [leads.accountsOwned, leads.accountsUnassigned, leads.salesOtherMember]) {
    const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(targetId).n;
    const res = await request(`/api/leads/${targetId}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'Cross-boundary note' },
    });
    assert.ok([403, 404].includes(res.status), `Expected 403 or 404 for lead ${targetId}, got ${res.status}`);
    const afterCount = db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(targetId).n;
    assert.equal(afterCount, beforeCount);
  }
});

test('Manager can access and note all leads in their own team, but cannot access or note another team leads', async (ctx) => {
  const { db, request, leads } = await setupAuthFixture(ctx);

  // Sales manager (id=2) list should contain all 3 sales leads and 0 accounts leads
  const salesList = await request('/api/leads', { userId: 2 });
  assert.equal(salesList.status, 200);
  assert.deepEqual(
    salesList.body.map((l) => l.id),
    [leads.salesUnassigned, leads.salesOtherMember, leads.salesMine]
  );

  // Accounts manager (id=3) list should contain only the 2 accounts leads
  const accountsList = await request('/api/leads', { userId: 3 });
  assert.equal(accountsList.status, 200);
  assert.deepEqual(
    accountsList.body.map((l) => l.id),
    [leads.accountsUnassigned, leads.accountsOwned]
  );

  // Sales manager can view & note peer-assigned lead in sales
  const peerInTeam = await request(`/api/leads/${leads.salesOtherMember}`, { userId: 2 });
  assert.equal(peerInTeam.status, 200);
  const noteInTeam = await request(`/api/leads/${leads.salesOtherMember}/notes`, {
    method: 'POST',
    userId: 2,
    body: { text: 'Manager coaching note' },
  });
  assert.equal(noteInTeam.status, 201);

  // Sales manager cannot view or note accounts leads
  const crossTeamDetail = await request(`/api/leads/${leads.accountsOwned}`, { userId: 2 });
  assert.ok([403, 404].includes(crossTeamDetail.status), `Expected 403 or 404, got ${crossTeamDetail.status}`);
  assert.equal(crossTeamDetail.body?.notes, undefined);

  const beforeCrossNotes = db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(leads.accountsOwned).n;
  const crossTeamNote = await request(`/api/leads/${leads.accountsOwned}/notes`, {
    method: 'POST',
    userId: 2,
    body: { text: 'Unauthorized manager note' },
  });
  assert.ok([403, 404].includes(crossTeamNote.status), `Expected 403 or 404, got ${crossTeamNote.status}`);
  const afterCrossNotes = db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(leads.accountsOwned).n;
  assert.equal(afterCrossNotes, beforeCrossNotes);
});

test('Admin retains access to all leads across both teams', async (ctx) => {
  const { request, leads } = await setupAuthFixture(ctx);

  const listRes = await request('/api/leads', { userId: 1 });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.length, 5);

  const accDetail = await request(`/api/leads/${leads.accountsOwned}`, { userId: 1 });
  assert.equal(accDetail.status, 200);
  assert.equal(accDetail.body.notes.length, 1);

  const accNote = await request(`/api/leads/${leads.accountsOwned}/notes`, {
    method: 'POST',
    userId: 1,
    body: { text: 'Admin review' },
  });
  assert.equal(accNote.status, 201);
});

test('User-supplied query or body IDs cannot bypass authorization or spoof note author', async (ctx) => {
  const { db, request, leads } = await setupAuthFixture(ctx);

  // Query parameters on /api/leads cannot widen member scope to accounts or another owner
  const tamperedList = await request('/api/leads?team=accounts&owner_id=5&role=admin', { userId: 4 });
  assert.equal(tamperedList.status, 200);
  assert.deepEqual(
    tamperedList.body.map((l) => l.id),
    [leads.salesUnassigned, leads.salesMine]
  );

  // Body author_id cannot spoof note author
  const noteRes = await request(`/api/leads/${leads.salesMine}/notes`, {
    method: 'POST',
    userId: 4,
    body: { text: 'Checked author', author_id: 1, team: 'accounts' },
  });
  assert.equal(noteRes.status, 201);
  const inserted = db.prepare('SELECT author_id FROM notes WHERE id = ?').get(noteRes.body.id);
  assert.equal(inserted.author_id, 4);

  // Supplying another team lead ID with extra body fields still fails
  const bypassNote = await request(`/api/leads/${leads.accountsOwned}/notes`, {
    method: 'POST',
    userId: 4,
    body: { text: 'Bypass attempt', author_id: 1, team: 'accounts' },
  });
  assert.ok([403, 404].includes(bypassNote.status), `Expected 403 or 404, got ${bypassNote.status}`);
});
