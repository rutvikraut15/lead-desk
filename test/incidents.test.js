import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { digestWindow } from '../server/lib/digest.js';
import { startTestServer, addUser } from './helpers.js';

// Issue 1: Daily summary date boundaries (IST, independent of server TZ)
test('Issue 1: digestWindow covers the full IST day regardless of host timezone', () => {
  // 2026-12-23 09:00:00 IST == 2026-12-23 03:30:00 UTC
  const now = new Date('2026-12-23T03:30:00.000Z');
  const { ymd, start, end } = digestWindow(now);
  assert.equal(ymd, '2026-12-22');
  assert.equal(start.toISOString(), '2026-12-21T18:30:00.000Z'); // 2026-12-22 00:00:00.000 IST
  assert.equal(end.toISOString(), '2026-12-22T18:29:59.999Z');   // 2026-12-22 23:59:59.999 IST
});

test('Issue 1: daily digest includes early-morning and late-night IST leads and excludes adjacent days', async () => {
  const now = new Date('2026-12-23T03:30:00.000Z'); // 9:00 AM IST on Dec 23
  const t = await startTestServer({ clock: () => now });

  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  // Outside: 1 ms before 2026-12-22 00:00 IST
  insert.run('Too Early', 'early@mail.example', 'Hi', 'sales', '2026-12-21T18:29:59.999Z');
  // Inside: exactly 2026-12-22 00:00:00 IST (late night in UTC)
  insert.run('Midnight Start', 'start@mail.example', 'Hi', 'sales', '2026-12-21T18:30:00.000Z');
  // Inside: 2026-12-22 03:15:00 IST (21:45 UTC on Dec 21 - missed when start lacks +05:30 in UTC)
  insert.run('Late UTC Night', 'lateutc@mail.example', 'Hi', 'sales', '2026-12-21T21:45:00.000Z');
  // Inside: 2026-12-22 23:59:59.999 IST
  insert.run('Last Moment', 'end@mail.example', 'Hi', 'accounts', '2026-12-22T18:29:59.999Z');
  // Outside: 2026-12-23 00:00:00 IST
  insert.run('Next Day', 'next@mail.example', 'Hi', 'sales', '2026-12-22T18:30:00.000Z');

  const res = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.date, '2026-12-22');
  assert.equal(res.body.count, 3);
  assert.deepEqual(
    res.body.leads.map((l) => l.name),
    ['Midnight Start', 'Late UTC Night', 'Last Moment'],
  );
  await t.close();
});

// Issue 2: Leads today counter persists across server restarts / multiple instances
test('Issue 2: leadsToday counter persists across restarts and resets on next IST day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-stats-'));
  const dbPath = join(dir, 'test.db');
  let now = new Date('2026-12-22T10:00:00.000Z'); // 15:30 IST

  async function startInstance() {
    const db = openDb(dbPath);
    migrate(db);
    const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
      db,
      base,
      close: async () => {
        await new Promise((r) => server.close(r));
        db.close();
      },
    };
  }

  try {
    const a = await startInstance();
    await fetch(`${a.base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'One', email: 'one@mail.example', message: 'Hi' }),
    });
    await fetch(`${a.base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Two', email: 'two@mail.example', message: 'Hi' }),
    });
    let stats = await (await fetch(`${a.base}/api/stats`)).json();
    assert.equal(stats.leadsToday, 2);
    await a.close();

    // Fresh instance (simulating cold start / another Lambda copy) reads the persisted count.
    const b = await startInstance();
    stats = await (await fetch(`${b.base}/api/stats`)).json();
    assert.equal(stats.leadsToday, 2);

    // Advance clock to next IST day (2026-12-23 00:01 IST == 2026-12-22 18:31 UTC).
    now = new Date('2026-12-22T18:31:00.000Z');
    stats = await (await fetch(`${b.base}/api/stats`)).json();
    assert.equal(stats.leadsToday, 0);
    await b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Issue 3: Optimized leads list query, indexes, pagination, sorting, filtering
test('Issue 3: leads list returns accurate owner_name and notes_count with sorting, filtering, pagination, and indexes', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertNote = t.db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
  );

  const base = Date.parse('2026-12-22T12:00:00.000Z');
  for (let i = 0; i < 400; i++) {
    const team = i % 3 === 0 ? 'accounts' : 'sales';
    const ownerId = i % 2 === 0 ? (team === 'sales' ? 2 : 3) : null;
    const created = new Date(base - i * 60_000).toISOString();
    const { lastInsertRowid } = insertLead.run(`Lead ${i}`, `l${i}@mail.example`, 'Msg', team, ownerId, created);
    for (let n = 0; n < i % 3; n++) {
      insertNote.run(lastInsertRowid, ownerId ?? 1, `Note ${n}`, `Note ${n}`, created);
    }
  }

  // Verify indexes exist
  const noteIndexes = t.db.prepare('PRAGMA index_list(notes)').all().map((r) => r.name);
  const leadIndexes = t.db.prepare('PRAGMA index_list(leads)').all().map((r) => r.name);
  assert.ok(noteIndexes.includes('idx_notes_lead_id'));
  assert.ok(leadIndexes.includes('idx_leads_created_at'));
  assert.ok(leadIndexes.includes('idx_leads_team_created_at'));

  // Full list (backward-compatible array format)
  const all = await t.request('/api/leads', { userId: 1 });
  assert.equal(all.status, 200);
  assert.equal(all.body.length, 400);
  assert.equal(all.body[0].name, 'Lead 0');
  assert.equal(all.body[0].owner_name, 'User 3');
  assert.equal(all.body[0].notes_count, 0);
  assert.equal(all.body[2].name, 'Lead 2');
  assert.equal(all.body[2].notes_count, 2);

  // Pagination
  const page1 = await t.request('/api/leads?limit=5&offset=0', { userId: 1 });
  const page2 = await t.request('/api/leads?limit=5&offset=5', { userId: 1 });
  assert.equal(page1.body.length, 5);
  assert.equal(page2.body.length, 5);
  assert.equal(page1.body[0].name, 'Lead 0');
  assert.equal(page2.body[0].name, 'Lead 5');

  // Filtering
  const accountsOnly = await t.request('/api/leads?team=accounts', { userId: 1 });
  assert.ok(accountsOnly.body.length > 0);
  assert.ok(accountsOnly.body.every((l) => l.team === 'accounts'));

  await t.close();
});

// Issue 4: Server-side team-based authorization & cross-team isolation
test('Issue 4: managers and members cannot access other teams leads via list, query param, detail, or notes', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'sales' });

  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const salesLeadId = Number(insert.run('Sales Lead', 's@mail.example', 'Hi', 'sales', 4).lastInsertRowid);
  const salesOtherId = Number(insert.run('Other Sales', 'o@mail.example', 'Hi', 'sales', 5).lastInsertRowid);
  const accountsLeadId = Number(insert.run('Accounts Lead', 'a@mail.example', 'Hi', 'accounts', 3).lastInsertRowid);

  // Admin sees all
  const adminList = await t.request('/api/leads', { userId: 1 });
  assert.equal(adminList.body.length, 3);

  // Sales manager sees only sales leads (even when spoofing ?team=accounts)
  const salesMgrList = await t.request('/api/leads', { userId: 2 });
  assert.equal(salesMgrList.status, 200);
  assert.ok(salesMgrList.body.every((l) => l.team === 'sales'));
  const spoofedList = await t.request('/api/leads?team=accounts', { userId: 2 });
  assert.equal(spoofedList.status, 200);
  assert.equal(spoofedList.body.length, 0);

  // Sales manager cannot view or add notes to an accounts lead directly
  const mgrDetail = await t.request(`/api/leads/${accountsLeadId}`, { userId: 2 });
  assert.equal(mgrDetail.status, 404);
  const mgrNote = await t.request(`/api/leads/${accountsLeadId}/notes`, {
    method: 'POST',
    userId: 2,
    body: { text: 'Sneaky note' },
  });
  assert.equal(mgrNote.status, 404);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);

  // Accounts manager sees only accounts leads and cannot access sales leads
  const accMgrList = await t.request('/api/leads', { userId: 3 });
  assert.deepEqual(accMgrList.body.map((l) => l.id), [accountsLeadId]);
  assert.equal((await t.request(`/api/leads/${salesLeadId}`, { userId: 3 })).status, 404);

  // Sales member cannot access teammate's lead or accounts lead
  assert.equal((await t.request(`/api/leads/${salesLeadId}`, { userId: 4 })).status, 200);
  assert.equal((await t.request(`/api/leads/${salesOtherId}`, { userId: 4 })).status, 404);
  assert.equal((await t.request(`/api/leads/${accountsLeadId}`, { userId: 4 })).status, 404);

  await t.close();
});

// Issue 5: Existing notes survive migration backfill
test('Issue 5: migration 004 backfills notes.content from notes.body and exposes notes in API', async () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const migrationsDir = join(process.cwd(), 'server', 'migrations');

  // Apply only 001 and 002 first
  for (const file of ['001_init.sql', '002_notes.sql']) {
    db.exec(readFileSync(join(migrationsDir, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run('L', 'l@mail.example', 'M', 'sales').lastInsertRowid,
  );
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Important historical note');

  // Apply the buggy 003 migration (as already applied in production)
  db.exec(readFileSync(join(migrationsDir, '003_notes_content.sql'), 'utf8'));
  db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run('003_notes_content.sql', new Date().toISOString());
  assert.equal(db.prepare('SELECT content FROM notes WHERE lead_id = ?').get(leadId).content, null);

  // Now run the full migrator (applies 004+)
  const ran = migrate(db);
  assert.ok(ran.includes('004_backfill_notes_content.sql'));
  assert.equal(
    db.prepare('SELECT content FROM notes WHERE lead_id = ?').get(leadId).content,
    'Important historical note',
  );

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/leads/${leadId}`, { headers: { 'x-user-id': '1' } });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.notes.length, 1);
  assert.equal(body.notes[0].text, 'Important historical note');

  await new Promise((r) => server.close(r));
  db.close();
});

// Issue 6: Idempotent lead submission prevents duplicates and duplicate thank-you emails
test('Issue 6: sequential and concurrent duplicate submission_ids create only one lead and one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Repeat Visitor',
    email: 'repeat@mail.example',
    message: 'Please call me',
    submission_id: 'sub-uuid-1234',
  };

  // Concurrent double-submit
  const [r1, r2, r3] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  const statuses = [r1.status, r2.status, r3.status].sort();
  assert.deepEqual(statuses, [200, 200, 201]);
  assert.equal(r1.body.id, r2.body.id);
  assert.equal(r2.body.id, r3.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  // Sequential retry
  const r4 = await t.request('/api/leads', { method: 'POST', body: payload });
  assert.equal(r4.status, 200);
  assert.equal(r4.body.duplicate, true);
  assert.equal(r4.body.id, r1.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  // Legitimate separate enquiry with a different submission_id succeeds and sends email
  const r5 = await t.request('/api/leads', {
    method: 'POST',
    body: { ...payload, submission_id: 'sub-uuid-5678', message: 'Second legitimate enquiry' },
  });
  assert.equal(r5.status, 201);
  assert.notEqual(r5.body.id, r1.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);

  await t.close();
});
