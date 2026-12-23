# Incident Report — Lead Desk

This document records the root cause analysis, investigation, minimal fixes, and regression test results for all six reported production incidents in Lead Desk v1.4.0.

---

## Incident 1: Leads Missing from the Next Morning's Summary

1. **Incident title:** Daily digest start boundary missing IST timezone offset
2. **Reported behavior:** Leads that arrive late at night are missing from the next morning's summary.
3. **Root cause:** In `server/lib/digest.js`, `digestWindow()` computed the end of the reporting day with an explicit IST offset (`${ymd}T23:59:59.999+05:30`), but computed the start of the day **without** an offset (`${ymd}T00:00:00`), assuming the server clock was always in IST. Under UTC (e.g., AWS Lambda), `2026-12-22T00:00:00` parses as `2026-12-22T00:00:00.000Z` (05:30 AM IST) instead of `2026-12-21T18:30:00.000Z` (00:00:00 IST), excluding all leads created between 00:00 IST and 05:30 IST (18:30 UTC–23:59:59 UTC the previous day).
4. **How the issue was investigated:** Inspected `server/lib/digest.js` and ran `digestWindow(new Date('2026-12-23T03:30:00.000Z'))` under both local time (`IST`) and `TZ=UTC`. Under `TZ=UTC`, `start` evaluated to `2026-12-22T00:00:00.000Z` instead of `2026-12-21T18:30:00.000Z`.
5. **Files and components involved:** `server/lib/digest.js`
6. **Fix implemented:** Extracted `istDayRange(ymd)` and `istDayWindow(now)` helpers in `server/lib/digest.js` using explicit `+05:30` offsets for both `start` (`${ymd}T00:00:00.000+05:30`) and `end` (`${ymd}T23:59:59.999+05:30`), making date-window calculation completely independent of host timezone.
7. **Regression test added:** `test/incidents.test.js` — `Issue 1: digestWindow covers the full IST day regardless of host timezone` and `Issue 1: daily digest includes early-morning and late-night IST leads and excludes adjacent days`.
8. **Test execution result:** Passed under local timezone (`IST`), `TZ=UTC`, and `TZ=America/New_York`.

---

## Incident 2: Leads Today Counter Resets on the Live Site

1. **Incident title:** `leadsToday` counter stored in process memory
2. **Reported behavior:** The "Leads today" counter sometimes drops back to zero on the live site while appearing to work on a developer's laptop.
3. **Root cause:** In `server/app.js`, `leadsToday` and `counterDay` were stored in in-memory variables (`let leadsToday = 0; let counterDay = clock().toDateString();`). Production runs multiple AWS Lambda instances that freeze and shut down on idle (cold starts), so every fresh or different instance started from `0`. Additionally, `toDateString()` depended on local server timezone, and `GET /api/stats` did not reset the counter at midnight if no new lead had arrived yet.
4. **How the issue was investigated:** Inspected `server/app.js` lines 12–14, 53–57, and 62–64 alongside the production architecture notes in `README.md`.
5. **Files and components involved:** `server/app.js`, `server/lib/digest.js`
6. **Fix implemented:** Removed the in-memory `leadsToday` and `counterDay` variables. `POST /api/leads` now explicitly writes `clock().toISOString()` into `created_at` (matching SQLite's UTC ISO-8601 format in production and keeping injected test clocks consistent). `GET /api/stats` queries SQLite directly for `COUNT(*)` within `istDayWindow(clock())`.
7. **Regression test added:** `test/incidents.test.js` — `Issue 2: leadsToday counter persists across restarts and resets on next IST day` (uses a file-backed temporary SQLite database, stops instance A, starts instance B, verifies the persisted count, and advances the clock past IST midnight).
8. **Test execution result:** Passed under local timezone (`IST`), `TZ=UTC`, and `TZ=America/New_York`.

---

## Incident 3: Leads List Is Slow

1. **Incident title:** N+1 queries and missing indexes in `GET /api/leads`
2. **Reported behavior:** The leads list takes several seconds to load with a few hundred leads.
3. **Root cause:** `GET /api/leads` executed 1 query to load all leads, then looped over every lead running up to 2 additional SQLite queries per row (one `SELECT name FROM users WHERE id = ?` and one `SELECT COUNT(*) FROM notes WHERE lead_id = ?`). For 400 leads, that resulted in up to 801 sequential queries (~8 seconds at the documented ~10 ms network round-trip latency). In addition, `notes(lead_id)` and `leads(created_at)` / `leads(team, created_at)` lacked indexes.
4. **How the issue was investigated:** Inspected `GET /api/leads` in `server/app.js`, `server/seed.js` (which seeds 400 leads and 399 notes), and `PRAGMA index_list(leads)` / `PRAGMA index_list(notes)`.
5. **Files and components involved:** `server/app.js`, `server/migrations/005_indexes.sql`
6. **Fix implemented:** Replaced the N+1 loop with a single SQL query using `LEFT JOIN users` and a grouped `LEFT JOIN (SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id)`. Added optional `team` filter (always bounded by server-side `leadScope`) and optional `limit`/`offset` pagination (capped at 500) while preserving the existing array response format. Added migration `005_indexes.sql` creating `idx_notes_lead_id`, `idx_leads_created_at`, and `idx_leads_team_created_at`.
7. **Regression test added:** `test/incidents.test.js` — `Issue 3: leads list returns accurate owner_name and notes_count with sorting, filtering, pagination, and indexes`.
8. **Test execution result:** Passed (verified 400 seeded rows, sorting, `owner_name`, `notes_count`, pagination, filtering, and presence of all three indexes).

---

## Incident 4: Sales Manager Can See Accounts Team Leads

1. **Incident title:** Missing team-based authorization for managers and detail/note endpoints
2. **Reported behavior:** A sales manager can see leads belonging to the Accounts team.
3. **Root cause:** Two separate gaps in server-side authorization:
   - In `server/lib/access.js`, `leadScope(user)` returned `{ where: '1 = 1', params: [] }` for both `admin` and `manager`, granting managers unrestricted access to every team.
   - In `server/app.js`, neither `GET /api/leads/:id` nor `POST /api/leads/:id/notes` applied `leadScope(req.user)`, allowing any authenticated user to read or add notes to any lead by ID.
4. **How the issue was investigated:** Inspected `server/lib/access.js` and all routes in `server/app.js`. Confirmed `leadScope({ id: 2, role: 'manager', team: 'sales' })` returned `{ where: '1 = 1', params: [] }`.
5. **Files and components involved:** `server/lib/access.js`, `server/app.js`
6. **Fix implemented:** Updated `leadScope()` so `manager` is scoped to `leads.team = ?` with `[user.team]`. Enforced `leadScope(req.user)` in both `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404` when a lead is outside the caller's authorized scope so cross-team existence is not leaked.
7. **Regression test added:** `test/incidents.test.js` — `Issue 4: managers and members cannot access other teams leads via list, query param, detail, or notes`.
8. **Test execution result:** Passed (verified admin access, sales/accounts manager isolation, `?team=accounts` spoofing prevention, `404` on cross-team detail/note endpoints, and member-level scoping).

---

## Incident 5: Lead Notes Disappear After Database Migration

1. **Incident title:** Inverted `WHERE` clause in `003_notes_content.sql` prevented backfill
2. **Reported behavior:** After the latest database migration, the notes on every lead show up empty.
3. **Root cause:** `server/migrations/003_notes_content.sql` added the nullable `content` column and then ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`. Because every newly added `content` cell starts as `NULL`, zero rows were copied from `body`. Meanwhile `GET /api/leads/:id` reads `notes.content AS text`, returning `null` for all existing notes.
4. **How the issue was investigated:** Read `server/migrations/003_notes_content.sql` and queried the seeded `data/lead-desk.db`: all 399 notes had `content IS NULL`.
5. **Files and components involved:** `server/migrations/004_backfill_notes_content.sql`, `server/app.js` (left `003_notes_content.sql` untouched per repository migration rules)
6. **Fix implemented:** Added a new forward migration `004_backfill_notes_content.sql` running `UPDATE notes SET content = body WHERE content IS NULL;`. Updated `GET /api/leads/:id` to select `COALESCE(notes.content, notes.body) AS text` as a safe fallback for any rows inserted with only `body`.
7. **Regression test added:** `test/incidents.test.js` — `Issue 5: migration 004 backfills notes.content from notes.body and exposes notes in API` (replays `001`–`002`, inserts a note, applies buggy `003`, asserts `content` is `null`, runs `migrate()`, asserts `content` is restored and returned by `GET /api/leads/:id`).
8. **Test execution result:** Passed. Additionally verified on local `data/lead-desk.db` after `npm run migrate`: `total: 399, nullContent: 0`.

---

## Incident 6: Duplicate Leads and Duplicate Thank-You Messages

1. **Incident title:** No idempotency enforcement on `submission_id` and email sent before DB insert
2. **Reported behavior:** Some visitors receive the thank-you email twice and their lead appears twice in the list.
3. **Root cause:**
   - The `leads` table had a `submission_id` column with no `UNIQUE` index/constraint, and `POST /api/leads` never checked for existing `submission_id` values.
   - `POST /api/leads` called `await mailer.send(...)` **before** inserting the lead into SQLite, allowing concurrent duplicate requests (e.g., double-tapping Send on a slow mobile connection) to both send emails before either insert happened.
   - The React enquiry form (`web/src/EnquiryForm.jsx`) did not disable the Send button while a submission was in flight.
4. **How the issue was investigated:** Inspected `server/migrations/001_init.sql`, `POST /api/leads` in `server/app.js`, `web/src/EnquiryForm.jsx`, and `PRAGMA index_list(leads)` (confirmed zero unique indexes on `leads`).
5. **Files and components involved:** `server/migrations/006_leads_submission_id_unique.sql`, `server/app.js`, `web/src/EnquiryForm.jsx`
6. **Fix implemented:**
   - Added partial unique index `idx_leads_submission_id` on `leads(submission_id) WHERE submission_id IS NOT NULL` in `006_leads_submission_id_unique.sql`.
   - Reordered `POST /api/leads` to insert the lead synchronously into SQLite **before** calling `mailer.send(...)`. When SQLite throws `UNIQUE constraint failed` for a duplicate `submission_id`, the handler returns `200 OK` with `{ id: existing.id, duplicate: true }` without sending another email.
   - Added `submitting` state in `web/src/EnquiryForm.jsx` to disable the Send button while a request is in flight.
7. **Regression test added:** `test/incidents.test.js` — `Issue 6: sequential and concurrent duplicate submission_ids create only one lead and one email`.
8. **Test execution result:** Passed (3 concurrent identical requests produced statuses `[200, 200, 201]`, 1 lead row, and 1 outbox email; sequential retry returned `200 { duplicate: true }`; separate `submission_id` created a second lead and second email).
