# Incidents Report — Lead Desk (`v1.4.0`)

This document details all six production defects investigated, reproduced with regression tests, and fixed in the Lead Desk codebase.

---

## 1. Daily Digest Timezone

### Description
The daily lead summary email (`POST /api/internal/digest`) is scheduled to run at 9:00 AM IST and summarize leads from the previous India Standard Time (IST, `UTC+05:30`) calendar day.

### Original Incorrect Behavior
When running in a `UTC` runtime environment (such as AWS Lambda or CI containers), leads created between `00:00:00 IST` and `05:29:59.999 IST` (which fall between `18:30:00Z` and `23:59:59.999Z` of the previous UTC date) were omitted from the daily summary email. Additionally, the window used a closed `<= 23:59:59.999+05:30` end boundary instead of a half-open `[start, nextDayStart)` interval.

### Root Cause
In `server/lib/digest.js`, `digestWindow(now)` constructed `start` without a timezone offset:
```js
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```
Because `start` omitted `+05:30`, JavaScript parsed it in the host OS local timezone (`UTC` on Lambda instead of IST), shifting `start` to `00:00:00.000Z` (`05:30 AM IST`). Meanwhile `runDigest()` used `created_at >= ? AND created_at <= ?`.

### Files Involved
- `server/lib/digest.js`
- `test/digest.test.js` (new regression suite)

### Implemented Fix
In `server/lib/digest.js`:
- Added `DAY_MS = 24 * 60 * 60 * 1000`.
- Updated `digestWindow(now)` to compute `start = new Date(\`${ymd}T00:00:00.000+05:30\`)` and `end = new Date(start.getTime() + DAY_MS)` (`00:00:00.000+05:30` on the following day).
- Updated `runDigest()` to query the half-open interval `created_at >= ? AND created_at < ?` using `start.toISOString()` and `end.toISOString()`.

### Regression Tests Added
`test/digest.test.js` spawns isolated Node.js child processes with `TZ=UTC` and `TZ=Asia/Kolkata` to verify:
- `digestWindow()` start (`00:00:00.000+05:30`) and next-day end (`00:00:00.000+05:30`) boundaries in both timezones.
- `runDigest()` includes records at exact `start` and `23:59:59.999 IST` (as well as `02:30 IST` and `23:30 IST`), while excluding records before `start` and at exact `end`.

### Exact Verification Results
- **Before fix (`node --test test/digest.test.js`):** `4` tests — `1` passed, `3` failed (`TZ=UTC` shifted `start` to `2026-12-23T00:00:00.000Z` and dropped `Exact Start` and `Early IST`; `TZ=Asia/Kolkata` failed half-open `end` check).
- **After fix (`node --test test/digest.test.js`):** `4/4` passed (`0` failed).

### Remaining Limitations
- `digestWindow()` and `runDigest()` are verified directly; the `POST /api/internal/digest` Express wrapper in `server/app.js` was not tested over HTTP.
- String range comparisons on `created_at` assume timestamps are stored in UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`), matching `001_init.sql` and `server/seed.js`.

---

## 2. Today's Leads Counter

### Description
The dashboard (`GET /api/stats`) displays `leadsToday`, representing the number of leads received during the current IST calendar day.

### Original Incorrect Behavior
- Returning `leadsToday` reset to `0` on server restarts or AWS Lambda cold starts.
- Concurrent Lambda instances returned different counts depending on which container served `POST /api/leads` vs `GET /api/stats`.
- Pre-existing leads in SQLite were never included in `leadsToday`.
- Day rollover used `clock().toDateString()` in the process local timezone rather than IST.

### Root Cause
`server/app.js` maintained `let leadsToday = 0` and `let counterDay = clock().toDateString()` in process memory, incrementing `leadsToday` inside `POST /api/leads` and returning it directly in `GET /api/stats` without querying SQLite.

### Files Involved
- `server/app.js`
- `test/stats.test.js` (new regression suite)

### Implemented Fix
In `server/app.js`:
- Removed the in-memory `leadsToday` and `counterDay` variables and the counter logic in `POST /api/leads`.
- Added `istDayWindow(now = new Date())` using `IST_OFFSET_MS` and `DAY_MS` to compute today's IST `[start, end)` boundaries independently of the host timezone.
- Updated `GET /api/stats` to execute:
  ```sql
  SELECT COUNT(*) AS leadsToday FROM leads WHERE created_at >= ? AND created_at < ?
  ```
  using `start.toISOString()` and `end.toISOString()`, preserving the `{ leadsToday: number }` response shape.

### Regression Tests Added
`test/stats.test.js` verifies:
- Pre-existing leads created today in IST are counted, with `[start, end)` boundary inclusion/exclusion around IST midnight.
- `POST /api/leads` updates the persisted `/api/stats` count immediately.
- Two separate `createApp` instances sharing a temporary SQLite database file return identical `leadsToday` counts.
- Results remain accurate in isolated child processes with `TZ=UTC` and `TZ=Asia/Kolkata` (including `01:00 IST`, when UTC is still on the previous calendar date).

### Exact Verification Results
- **Before fix (`node --test --test-timeout=10000 test/stats.test.js`):** `5` tests — `1` passed, `4` failed (`leadsToday` returned `0` for pre-existing rows, cross-instance reads, and `TZ=UTC`/`TZ=Asia/Kolkata` checks).
- **After fix (`node --test --test-timeout=10000 test/stats.test.js`):** `5/5` passed (`0` failed).

### Remaining Limitations
- No secondary index on `leads(created_at)` was added (kept out of scope), so `COUNT(*)` performs a range scan over `leads`.
- `GET /api/stats` remains unauthenticated per original application design.

---

## 3. N+1 Queries in Leads List

### Description
`GET /api/leads` powers the leads table (`LeadList.jsx`), returning lead fields together with `owner_name` and `notes_count` ordered by `created_at DESC`.

### Original Incorrect Behavior
Loading the leads list executed linear `O(N)` sequential SQL queries (`1` query for leads + up to `2` queries per lead inside `leads.map(...)`), causing severe latency in production where each hosted SQLite query incurs a ~10 ms network round trip.

### Root Cause
In `server/app.js`, `GET /api/leads` fetched all matching rows from `leads`, then iterated with `leads.map((lead) => ...)` running:
- `SELECT name FROM users WHERE id = ?` (when `lead.owner_id` was set)
- `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?` (for every lead)
For `N` assigned leads, the handler plus `requireUser` executed `2 + 2N` SQL statements (`12` for 5 leads, `102` for 50 leads).

### Files Involved
- `server/app.js`
- `test/leads-list-perf.test.js` (new regression suite)

### Implemented Fix
Replaced the `leads.map(...)` per-lead query loop in `GET /api/leads` (`server/app.js`) with a single SQL query:
```sql
SELECT
  leads.*,
  users.name AS owner_name,
  COALESCE(note_counts.notes_count, 0) AS notes_count
FROM leads
LEFT JOIN users ON users.id = leads.owner_id
LEFT JOIN (
  SELECT lead_id, COUNT(*) AS notes_count
  FROM notes
  GROUP BY lead_id
) AS note_counts ON note_counts.lead_id = leads.id
WHERE ${scope.where}
ORDER BY leads.created_at DESC
```
This preserves `leadScope(req.user)`, `ORDER BY leads.created_at DESC`, `owner_name: null` for unassigned leads, numeric `notes_count`, and empty array `[]` responses.

### Regression Tests Added
`test/leads-list-perf.test.js` instruments `db.prepare` statement executions (`.get`, `.all`, `.run`) and verifies:
- Empty database returns `200 []`.
- Multiple leads and notes return accurate `owner_name` (including `null`), `notes_count`, fields/types, and `created_at DESC` ordering.
- Query execution count remains constant `O(1)` (`<= 2` queries total, equal between 5 leads and 50 leads).

### Exact Verification Results
- **Before fix (`node --test --test-timeout=10000 test/leads-list-perf.test.js test/leads.test.js`):** `7` tests — `6` passed, `1` failed (`Query count grew with N (12 for 5 leads vs 102 for 50 leads)`).
- **After fix (`node --test --test-timeout=10000 test/leads-list-perf.test.js test/leads.test.js`):** `7/7` passed (`0` failed; `<= 2` queries for both 5 and 50 leads).

### Remaining Limitations
- No database indexes or pagination were added as part of this fix (excluded by scope); `GET /api/leads` still returns all matching rows in one response.

---

## 4. Team-Based Authorization

### Description
Lead access follows role and team rules documented in `server/lib/access.js`:
- `admin`: all leads across all teams
- `manager`: all leads within their own `team`
- `member`: leads within their own `team` assigned to them (`owner_id = user.id`) or unassigned (`owner_id IS NULL`)

### Original Incorrect Behavior
- Managers (`sales` or `accounts`) could list leads from both teams via `GET /api/leads`.
- Any authenticated `member` or `manager` could read any lead and its notes via `GET /api/leads/:id` and add notes to any lead via `POST /api/leads/:id/notes` regardless of team or ownership.

### Root Cause
1. In `server/lib/access.js`, `leadScope(user)` returned `{ where: '1 = 1', params: [] }` for both `admin` and `manager`.
2. In `server/app.js`, `GET /api/leads/:id` and `POST /api/leads/:id/notes` checked `requireUser` and queried `leads` by `id` alone without applying `leadScope(req.user)`.

### Files Involved
- `server/lib/access.js`
- `server/app.js`
- `test/authorization.test.js` (new regression suite)

### Implemented Fix
- In `server/lib/access.js`, separated `admin` (`1 = 1`), `manager` (`leads.team = ?` with `[user.team]`), `member` (`leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)` with `[user.team, user.id]`), and added a safe `1 = 0` fallback for unrecognized roles.
- In `server/app.js`, added `getScopedLead(user, leadId)` (validating `Number.isInteger(id)` and querying `SELECT * FROM leads WHERE id = ? AND (${scope.where})`) and enforced it in both `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404 { error: 'Lead not found' }` for missing or unauthorized leads while keeping `author_id` strictly set to `req.user.id`.

### Regression Tests Added
`test/authorization.test.js` verifies:
- Unauthenticated requests (`undefined`, `''`, non-numeric, unknown user ID) return `401` on `GET /api/leads`, `GET /api/leads/:id`, and `POST /api/leads/:id/notes`.
- Members can view and note only their own or unassigned leads in their own team, and are denied (`403`/`404`, no leaked `notes`, no note inserted) on other-team or peer-assigned leads.
- Managers can view and note all leads in their own team, and are denied on other-team leads.
- Admins retain full access across both teams.
- User-supplied query parameters (`?team=...&owner_id=...&role=...`) and body fields (`author_id`, `team`) cannot bypass scope or spoof note authorship.

### Exact Verification Results
- **Before fix (`node --test --test-timeout=10000 test/authorization.test.js test/leads.test.js`):** `10` tests — `6` passed, `4` failed (cross-team detail read returned `200`, cross-team note post returned `201`, manager list leaked other team's leads).
- **After fix (`node --test --test-timeout=10000 test/authorization.test.js test/leads.test.js`):** `10/10` passed (`0` failed).

### Remaining Limitations
- Authentication relies on the `x-user-id` request header as designed for local/demo usage in `README.md`.
- Out-of-scope lead lookups return `404` rather than `403` to apply `leadScope` directly in the SQL lookup and avoid cross-team ID enumeration.

---

## 5. Notes Content Migration and Seed Reliability

### Description
Migration `003_notes_content.sql` introduced a `content` column on `notes` to replace `body`, and `GET /api/leads/:id` reads `notes.content AS text`.

### Original Incorrect Behavior
- Pre-migration historical notes showed blank (`null`) note text in `GET /api/leads/:id` and `LeadDetail.jsx`.
- All 399 notes inserted by `server/seed.js` also had `content = NULL` and rendered blank.
- `server/seed.js` performed multi-table inserts without a database transaction.

### Root Cause
1. `server/migrations/003_notes_content.sql` (already applied in production per `README.md`) ran:
   ```sql
   ALTER TABLE notes ADD COLUMN content TEXT;
   UPDATE notes SET content = body WHERE content IS NOT NULL;
   ```
   Because `ADD COLUMN` sets existing rows to `NULL`, `WHERE content IS NOT NULL` updated `0` rows.
2. `server/seed.js` inserted into `(lead_id, author_id, body, created_at)` without `content`, outside a transaction.

### Files Involved
- `server/migrations/004_backfill_notes_content.sql` (new)
- `server/seed.js`
- `test/migrations.test.js` (new regression suite)

### Implemented Fix
- Kept migrations `001`–`003` completely unmodified.
- Created `server/migrations/004_backfill_notes_content.sql`:
  ```sql
  UPDATE notes
  SET content = body
  WHERE content IS NULL;
  ```
  Backfills only rows with `content IS NULL` without overwriting any already-populated `content`, preserving all IDs, relationships, and timestamps inside `migrate()`'s transaction.
- Updated `server/seed.js` to export `seedDatabase(db)` (executed on CLI invocation), populate both `body` and `content`, wrap seeding in `BEGIN`/`COMMIT`/`ROLLBACK`, and preserve the `SELECT COUNT(*) AS n FROM users` guard against duplicate seeding.

### Regression Tests Added
`test/migrations.test.js` verifies using isolated `:memory:` and `os.tmpdir()` databases:
- Fresh schema migration and re-run idempotency.
- Upgrading from `001`+`002` preserves notes, relationships, and timestamps while backfilling `content` from `body` and returning `text` via `GET /api/leads/:id`.
- Existing non-null `notes.content` is never overwritten by migration `004`.
- `server/seed.js` populates `content = body` on all seeded notes and does not duplicate records on re-run.
- `seedDatabase(db)` rolls back all inserted users, leads, and notes if an insert fails mid-way.

### Exact Verification Results
- **Before fix (`node --test --test-timeout=10000 test/migrations.test.js`):** `4` tests — `2` passed, `2` failed (`notes[0].text` was `null` on upgrade; `399` seeded notes had `content IS NULL`).
- **After fix (`node --test --test-timeout=10000 test/migrations.test.js`):** `5/5` passed (`0` failed).

### Remaining Limitations
- `seedDatabase(db)` skips seeding only when `users` is non-empty; if public leads were inserted into an unseeded database (`users = 0`, `leads > 0`), running the seed script would still insert users and 400 sample leads alongside those leads.

---

## 6. Duplicate Lead Submission

### Description
The enquiry form (`web/src/EnquiryForm.jsx`) sends a per-submission `submission_id` (`crypto.randomUUID()`) to `POST /api/leads`, which creates a lead and sends a confirmation email.

### Original Incorrect Behavior
Double-tapping `Send` on slow mobile connections or retrying a request with the same `submission_id` created duplicate `leads` rows and sent duplicate confirmation emails.

### Root Cause
1. `server/migrations/001_init.sql` defined `submission_id TEXT` with no uniqueness constraint or index.
2. `server/app.js` (`POST /api/leads`) called `await mailer.send(...)` before `INSERT INTO leads`, and inserted unconditionally without deduplicating on `submission_id`.
3. `web/src/EnquiryForm.jsx` did not disable `<button type="submit">Send</button>` while a submission was in flight.

### Files Involved
- `server/migrations/005_unique_submission_id.sql` (new)
- `server/app.js`
- `web/src/EnquiryForm.jsx`
- `test/duplicates.test.js` (new regression suite)

### Implemented Fix
- Created `server/migrations/005_unique_submission_id.sql`:
  - Preserves all existing lead rows while clearing `submission_id = NULL` on later duplicate rows (retaining the earliest row's `submission_id` by `(created_at, id)`).
  - Creates partial unique index `idx_leads_submission_id ON leads(submission_id) WHERE submission_id IS NOT NULL`.
- Updated `POST /api/leads` in `server/app.js`:
  - Validates payload first (`400` with no insert and no email).
  - Normalizes `submission_id` (trims strings; treats blank/non-string values as `null`).
  - Executes `INSERT INTO leads (...) VALUES (...) ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING` before `mailer.send(...)`.
  - If `result.changes === 0`, queries `SELECT id FROM leads WHERE submission_id = ?` and returns `200 { id: existing.id }` without sending another email.
  - Sends the confirmation email and returns `201 { id }` only when `result.changes === 1`.
- Updated `web/src/EnquiryForm.jsx`:
  - Added `submitting` state, early return guard in `submit()`, `disabled={submitting}` on the submit button, and `finally { setSubmitting(false); }` restoration while preserving `submissionId` on failure for safe retries.

### Regression Tests Added
`test/duplicates.test.js` verifies:
- Normal submission creates 1 lead and 1 outbox email (`201`).
- Sequential retry with the same `submission_id` returns the original `id` without extra leads or emails.
- Concurrent `Promise.all` submissions with the same `submission_id` create exactly 1 lead and 1 email.
- Different legitimate submissions from the same email with distinct `submission_id`s create separate leads.
- Multiple submissions with omitted, `null`, empty, or whitespace `submission_id` create separate leads.
- A `400` validation failure creates 0 leads and 0 emails and does not consume `submission_id`.
- Migration `005` preserves all leads, clears duplicate `submission_id`s on later rows, is idempotent on re-run, and enforces uniqueness.

### Exact Verification Results
- **Before fix (`node --test --test-timeout=10000 test/duplicates.test.js test/leads.test.js`):** `10` tests — `8` passed, `2` failed (sequential retry and concurrent double-submit produced `id: 2` instead of `1`).
- **After fix (`node --test --test-timeout=10000 test/duplicates.test.js test/leads.test.js`):** `11/11` passed (`0` failed).

### Remaining Limitations
- Frontend button-disabling in `web/src/EnquiryForm.jsx` was verified by code inspection and `npm run build` (`vite build`), not an automated browser/DOM test.
- Because the database insert runs before `mailer.send(...)` to guarantee email deduplication under concurrency, a transient failure in `mailer.send` after a successful insert would save the lead without sending the confirmation email.
