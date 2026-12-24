# Engineering Work Transcript — Lead Desk Assignment

Chronological log of repository setup, architecture audit, investigation, test-driven bug reproduction, implementation, and final verification.

---

## 1. Initial Repository Setup & Verification

- **Workspace:** `c:\Users\ashis\OneDrive\Desktop\Marketing-Mojito-Lead-Desk-Assignment`
- **Source repository:** Cloned `https://github.com/devmojito/lead-desk` directly into the empty workspace root.
- **Git baseline:** Branch `main`, remote `origin` (`https://github.com/devmojito/lead-desk`), commit `5f0bd3d75225d28dbc6fd7412c431ce34c3d5b63` (`Lead Desk 1.4.0`), clean working tree.

---

## 2. Read-Only Architecture Audit (Phase 1.2 & Phase 2)

Inspected all repository files (`README.md`, `package.json`, `vite.config.js`, `server/*`, `server/migrations/*`, `web/src/*`, `test/*`, `data/`):
- **Stack:** Node.js ES modules (`>=22.13`) with built-in `node:sqlite` (`DatabaseSync`), Express 5 (`server/app.js`), React 19 + Vite 7 (`web/src/`), and `node:test` (`test/`).
- **Database schema:** `users`, `leads`, `outbox`, `notes`, and `schema_migrations`, with migrations `001`–`003` already applied in production per `README.md`.
- **Mapped all six incident areas:**
  1. `server/lib/digest.js`: missing `+05:30` on `start` and closed `<=` end boundary.
  2. `server/app.js`: in-memory `leadsToday` / `counterDay` state in `createApp()`.
  3. `server/app.js`: N+1 queries inside `GET /api/leads` (`leads.map(...)`).
  4. `server/lib/access.js` & `server/app.js`: `manager` granted `1 = 1` scope and single-lead/notes endpoints lacking `leadScope(req.user)`.
  5. `server/migrations/003_notes_content.sql` & `server/seed.js`: inverted `WHERE content IS NOT NULL` backfill leaving historical notes `NULL`, plus `seed.js` omitting `content`.
  6. `server/migrations/001_init.sql`, `server/app.js`, & `web/src/EnquiryForm.jsx`: no `UNIQUE` index on `submission_id`, `mailer.send` called before insert, and submit button left enabled while pending.
- **Baseline dependency check:** `node_modules/` was absent initially, so no baseline tests or migrations were run until setup.

---

## 3. Safe Local Development Setup (Phase 3.1)

- **Runtime verified:** Node.js `v24.16.0` (satisfies `>=22.13`), npm `11.13.0`.
- **Dependencies:** Validated `package-lock.json` (`lockfileVersion: 3`) and installed dependencies cleanly with `npm ci` (`128` packages added, `0 vulnerabilities`). Verified `express@5.3.0`, `react@19.3.1`, `react-dom@19.3.1`, `vite@7.3.8`, and `@vitejs/plugin-react@5.2.0` resolved cleanly.
- **Environment & DB safety:** Confirmed no `.env*` files and no `DB_PATH` / `PORT` environment overrides were set. Kept `data/lead-desk.db` untouched (`Test-Path data\lead-desk.db` → `False`) throughout all phases; all tests ran against isolated `:memory:` or `os.tmpdir()` databases.

---

## 4. Test-First Investigation & Fixes (Bugs 1–6)

Each bug followed a strict two-step cycle: write isolated failing regression tests first, verify reproduction, implement the minimal safe fix, and re-verify.

### Bug 1 — Daily Digest Timezone (Phases 3.2–3.3)
- **Test-first:** Created `test/digest.test.js` spawning isolated child Node processes under `TZ=UTC` and `TZ=Asia/Kolkata`. Observed `1` passed / `3` failed (`TZ=UTC` shifted `start` to `05:30 IST`, dropping `Exact Start` and `Early IST`; `TZ=Asia/Kolkata` failed half-open next-day `end`).
- **Fix:** Updated `server/lib/digest.js` (`digestWindow` and `runDigest`) to construct `start` with explicit `+05:30`, `end = new Date(start.getTime() + DAY_MS)`, and SQL `created_at >= ? AND created_at < ?`.
- **Verification:** `node --test test/digest.test.js` → `4/4` passed; `node --test test/digest.test.js test/leads.test.js` → `8/8` passed.
- **Tooling note observed:** Running `npm test` (`node --test test/` in `package.json`) failed on Windows Node.js `v24.16.0` with `Error: Cannot find module '...\test'` because `node --test` treated `test/` as a module path rather than a directory. `package.json` was intentionally left unmodified (not fixed); tests were invoked with explicit `test/*.test.js` file arguments.

### Bug 2 — Today's Leads Counter (Phases 3.4–3.5)
- **Test-first:** Created `test/stats.test.js` covering IST `[start, end)` boundaries, `POST /api/leads` reflection, two `createApp` instances sharing a temp SQLite file, and `TZ=UTC` / `TZ=Asia/Kolkata`.
- **Test hang investigation:** During initial test execution, `test/stats.test.js` failed an assertion before `await t.close()`, leaving an open `http.Server` handle on the Node event loop and hanging the runner. Resolved by terminating the hung background task (`task-104`) and adding `ctx.after(...)` teardown hooks, `server.closeAllConnections?.()`, `connection: 'close'`, `db.close()`, and `spawnSync` timeouts (`10000` ms) in `test/stats.test.js`.
- **Reproduction:** `node --test --test-timeout=10000 test/stats.test.js` → `1` passed, `4` failed (`leadsToday: 0`).
- **Fix:** Removed process-local `leadsToday` / `counterDay` in `server/app.js`, added `istDayWindow(clock())` using `+05:30` and `DAY_MS`, and updated `GET /api/stats` to query `SELECT COUNT(*) AS leadsToday FROM leads WHERE created_at >= ? AND created_at < ?`.
- **Verification:** `test/stats.test.js` → `5/5` passed; `test/digest.test.js test/leads.test.js` → `8/8` passed.

### Bug 3 — Slow Leads List / N+1 Queries (Phases 3.6–3.7)
- **Test-first:** Created `test/leads-list-perf.test.js` instrumenting `db.prepare` statement executions. Confirmed N+1 scaling: `12` queries for 5 assigned leads vs `102` queries for 50 assigned leads (`6` passed, `1` failed across `test/leads-list-perf.test.js test/leads.test.js`).
- **Fix:** Rewrote `GET /api/leads` in `server/app.js` to use a single SQL query with `LEFT JOIN users` and a grouped `notes` count subquery (`COALESCE(note_counts.notes_count, 0) AS notes_count`), keeping `leadScope`, `ORDER BY leads.created_at DESC`, and response shape intact without adding out-of-scope migrations/indexes.
- **Verification:** `test/leads-list-perf.test.js test/leads.test.js` → `7/7` passed (constant `<= 2` queries for both 5 and 50 leads); Bug 1 & 2 tests → `9/9` passed.

### Bug 4 — Team-Based Authorization (Phases 3.8–3.9)
- **Test-first:** Created `test/authorization.test.js` testing `401` unauthenticated access, `admin`/`manager`/`member` permissions across list, detail, and notes endpoints, and query/body ID tampering. Confirmed gaps (`6` passed, `4` failed across `test/authorization.test.js test/leads.test.js`).
- **Fix:** Updated `leadScope(user)` in `server/lib/access.js` so `manager` is scoped to `leads.team = ?`, `member` to `leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)`, `admin` to `1 = 1`, and unknown roles to `1 = 0`. Added `getScopedLead(user, leadId)` in `server/app.js` and enforced it on `GET /api/leads/:id` and `POST /api/leads/:id/notes` (`404` when missing or out-of-scope, `author_id` strictly from `req.user.id`).
- **Verification:** `test/authorization.test.js test/leads.test.js` → `10/10` passed; Bugs 1–3 tests → `12/12` passed.

### Bug 5 — Notes Content Migration and Seed Reliability (Phases 3.10–3.11)
- **Test-first:** Created `test/migrations.test.js` simulating fresh migrations, `002→latest` upgrades with historical notes, preservation of non-null `content`, and CLI execution of `server/seed.js` against temp `DB_PATH` files. Confirmed Bug 5 (`2` passed, `2` failed: `notes[0].text === null` on upgrade, and `399` seeded notes had `content IS NULL`).
- **Migration safety decision:** Preserved migrations `001`–`003` untouched because `README.md` specifies they are already applied in production and recorded in `schema_migrations`. Added `server/migrations/004_backfill_notes_content.sql` with `UPDATE notes SET content = body WHERE content IS NULL;` so only missing `content` is backfilled while existing `content` and historical records remain untouched.
- **Seed decision:** Updated `server/seed.js` to export `seedDatabase(db)` (run on CLI invocation), populate both `body` and `content`, preserve the `users` count duplicate guard, and wrap inserts in `BEGIN`/`COMMIT`/`ROLLBACK`. Added rollback test in `test/migrations.test.js`.
- **Verification:** `test/migrations.test.js` → `5/5` passed; Bugs 1–4 + leads tests → `22/22` passed.

### Bug 6 — Duplicate Lead Submission (Phases 3.12–3.13)
- **Test-first:** Created `test/duplicates.test.js` covering normal submission, sequential retry, concurrent `Promise.all` double-submit, distinct submissions from the same email, `null`/blank `submission_id`s, and validation failure retries. Confirmed Bug 6 (`8` passed, `2` failed: sequential and concurrent retries created a second lead `id: 2`).
- **Migration safety decision:** Created `server/migrations/005_unique_submission_id.sql` (leaving `001`–`004` untouched). Before creating partial unique index `idx_leads_submission_id ON leads(submission_id) WHERE submission_id IS NOT NULL`, the migration preserves all lead rows and clears `submission_id = NULL` on later duplicate rows so the earliest lead by `(created_at, id)` retains its `submission_id`.
- **Backend & frontend decisions:** Updated `POST /api/leads` in `server/app.js` to validate first, normalize `submission_id`, execute `INSERT ... ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING` before `mailer.send(...)`, and return `200 { id: existing.id }` on conflict without re-sending email. Added `submitting` state and `disabled={submitting}` in `web/src/EnquiryForm.jsx`. Added migration `005` duplicate-preservation and `0`-outbox validation-failure assertions in `test/duplicates.test.js`.
- **Verification:**
  - Bug 6 + leads tests (`node --test --test-timeout=10000 test/duplicates.test.js test/leads.test.js`): **11/11 passed**.
  - Bugs 1–5 regression tests (`node --test --test-timeout=10000 test/digest.test.js test/stats.test.js test/leads-list-perf.test.js test/authorization.test.js test/migrations.test.js`): **23/23 passed**.
  - `npm run build` (`vite build`): **passed** (`34 modules transformed`, built `dist/` in `1.48s`).
  - `git diff --check`: **passed** (exit code `0`).

---

## 5. Final Read-Only Audit & Deliverables (Phases 4.0–4.1)

- **Combined test suite** (`node --test --test-timeout=10000 test/leads.test.js test/digest.test.js test/stats.test.js test/leads-list-perf.test.js test/authorization.test.js test/migrations.test.js test/duplicates.test.js`): **34/34 passed** (`0` failed, `2512.2743 ms`).
- **Frontend production build (`npm run build`):** **passed** (`34 modules transformed`, `✓ built in 993ms`).
- **`git diff --check`:** **passed** (exit code `0`).
- **Known tooling issue (not fixed):** `npm test` (`node --test test/` in `package.json`) fails on Windows Node.js `v24.16.0` with `Cannot find module '...\test'`; `package.json` was kept unchanged, and tests are run by passing explicit test file paths.
- **Database safety:** `data/lead-desk.db` was never created or modified (`Test-Path data\lead-desk.db` → `False`); migrations `001`–`003` remain unmodified.
- **Documentation deliverables created:** `INCIDENTS.md` and `TRANSCRIPT.md` created in the project root without altering any code, tests, migrations, configuration, or Git history.
