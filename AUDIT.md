# AcademyFlow audit (December 2026)

A review of the whole codebase (server, client and deploy config), with exploits reproduced against a local server before fixing.
Severity scale: **Critical** means an attacker takes over the server or every exam. **High** means one exam's integrity or one student's data is at risk. **Medium** means bugs real users will hit.

## Fixed in this change

| # | Severity | Problem | Fix |
|---|----------|---------|-----|
| 1 | Critical | **Remote code execution.** `/api/execute` and grading fell back to running student code with `python`/`node` *on the API server* whenever Piston failed. The public emkc Piston API is now whitelist-only, so in practice every run went local. Reproduced: a student account printed `ADMIN_PASSWORD` and ran shell commands as root. | Removed in-process execution. New `server/runner.mjs` sends code only to a sandbox (`PISTON_URL`, self-hosted). A local runner exists for dev/tests only, behind `ALLOW_UNSAFE_LOCAL_EXEC=true`, and it is hard-disabled when `NODE_ENV=production`. |
| 2 | Critical | **Admin password doubled as the token-signing key.** Anyone who learned it (e.g. via #1) could mint admin tokens that keep working even after logout. | Separate `TOKEN_SECRET` (required in prod, 32+ chars). Admin password compared in constant time. |
| 3 | Critical | **Login codes exposed in production.** If SMTP was missing or misconfigured, `devCode` was returned in the API response, so anyone could sign in as any student. | `devCode` is never returned in production. Without SMTP, production refuses to send codes (503). |
| 4 | High | **Questions leaked before the exam.** `GET /api/tests/:id` returned the full paper to anyone with the link, with no login and at any time. | The link only shows metadata (title, time, count) until the window closes. The paper is delivered with a server-issued attempt. |
| 5 | High | **OTP brute force.** There was no per-code attempt limit, so 6-digit codes could be guessed across IPs. | Max 5 wrong guesses per code, then the code is burned. Codes are stored hashed. 30s resend cooldown per email. |
| 6 | High | **Students could wipe their own proctor flags** by autosaving `proctorEvents: []`. | Proctor log is append-only on the server (also capped so it can't be flooded). |
| 7 | High | **Hidden test cases could be probed** at any time, by any student, for any test. | `/execute` only works during the caller's own live attempt, only for the question's allowed languages, and is rate-limited per student. |
| 8 | High | **Campus lockout.** One shared bucket of 15 req/min per IP for all auth routes. A class on one Wi-Fi (one public IP) would lock each other out at exam start. | Per-route buckets: generous per-IP limits plus strict per-email limits. |
| 9 | Medium | **One coding submission froze the whole server.** Grading ran inside the global write lock, so every other student's autosave and submit queued behind it. | Grade outside the lock, then commit under the lock after re-checking state. Concurrency cap on sandbox calls. |
| 10 | Medium | **Lost updates.** Signup, verify, test edits and admin deletes weren't serialized with autosaves, so concurrent requests overwrote each other. | Every read-modify-write goes through one lock. |
| 11 | Medium | **Abandoned exams vanished.** If a student closed the tab, the attempt stayed "active" forever and the instructor never saw a result. | Server sweeper auto-submits expired attempts from the last autosave and marks them `autoSubmitted`. |
| 12 | Medium | **Correct JS answers marked wrong.** Local runs used `.js` inside a `"type": "module"` package, so `require(...)` solutions crashed. Output compare also failed on CRLF/trailing spaces. | `.cjs` for local Node runs. Judge-style output normalization. |
| 13 | Medium | **Students couldn't choose a language.** Instructors could allow several, but the editor was locked to the first. Questions whose test cases were all hidden had no Run button. | Language picker (swaps starter code if untouched). Run button always available. |
| 14 | Medium | **Monaco editor blocked in production.** It loads from jsDelivr, but the Netlify CSP only allowed `'self'`, so students got the 7s "slow editor" fallback. | CSP allows jsDelivr scripts/styles/fonts and blob workers. |
| 15 | Medium | **Deploy breakage.** `package-lock.json` was out of sync (`npm ci` failed). There were 9 known vulnerable deps (2 critical). | Lockfile synced. Deps patched to 0 known vulnerabilities. |
| 16 | Medium | Signup could rename an existing account before email verification. | Name change is applied only after verify. |
| 17 | Low | Production silently fell back to a local JSON file if Mongo was down. The Render disk was mounted over the `server/` code folder. | Production refuses to start without Mongo. Disk removed (Mongo is the store). |
| 18 | Low | "Score x / totalQuestions" on the student page used question count instead of marks. | Uses `totalMarks`. |

Regression tests for every item above are in `scripts/smoke-test.mjs` (`npm test`). I confirmed the new tests fail against the old server.

## Round 2: shipping blockers (all done)

| # | Item | What changed |
|---|------|--------------|
| 1 | **Storage model** | Separate collections, one document per record, unique indexes, atomic updates. No 16 MB cap and no in-process lock, so several API instances can run. Images moved to an `assets` collection and are uploaded on their own. Migration script for v1 data. |
| 2 | **Instructor accounts & multi-tenancy** | Email one-time-code accounts (shared admin password removed). Every instructor query is scoped to their own tests. Extra-time accommodations are per instructor and can be granted by email before the exam. |
| 3 | **Shuffling & pools** | Per-student question order, option order and random question pools. Answers are stored in the original order, so grading and review are unaffected. |
| 4 | **Server-side proctoring** | Infractions and lockouts are counted on the server and survive reloads. Answers are frozen during a lockout. The 3rd infraction submits on the server. |
| 5 | **Sessions** | `httpOnly` `SameSite=Lax` cookies plus a required custom header (CSRF). Same-site through a Netlify `/api` proxy. |
| 7 | **Operations** | GitHub Actions CI: type-check, API tests on local store and real MongoDB, dependency audit, build, real-browser walkthrough. |
| 8 | **Frontend weight** | Route-level code splitting. Monaco (loaded from a CDN) replaced by bundled CodeMirror 6, which works on mobile and is about 220 KB gzipped, loaded only for coding questions. Face model loads on demand. Self-hosted font. CSP has no third-party hosts. Main bundle down from 156 KB to 88 KB gzipped. |

Bugs found and fixed along the way by the browser walkthrough:
- The API rejected same-site requests through the proxy (CORS). Production logins would have failed.
- Answers clicked just before a lockout could be lost. Autosave is now flushed before an infraction and never postponed more than 5 seconds.
- The lockout "Resume" button was clickable at 0:00 for the first second, so the cooldown could be skipped.
- With camera proctoring turned off, students were still blocked by camera and face checks.
- Submit had no retry. It now retries, and the server treats repeated submits of the same attempt as the same submission.
- Test-save errors (e.g. code already taken) failed silently in the builder.

## Deploy checklist for this version

1. MongoDB Atlas connection string in `MONGODB_URI` (required).
2. SMTP settings (required: production never shows codes on screen).
3. `TOKEN_SECRET` (Render generates it).
4. Edit the Render URL in the `/api/*` redirect in `netlify.toml`.
5. Optional: self-hosted Piston for coding questions (`PISTON_URL`).
6. If upgrading existing data: `MIGRATE_OWNER_EMAIL=you@school.edu node scripts/migrate-to-collections.mjs`.

## Still open

- **Product features (#6 of the original list):** more question types (multi-select, numeric, short answer), practice mode, per-question analytics, CSV/Sheets export, manual regrade for code, LMS / Google Classroom integration, accessibility pass, Hindi and other languages.
- **Privacy & retention policy** for proctoring data (DPDP Act / GDPR), plus a way for an instructor to delete old exam data in bulk.
- **Observability:** error tracking (e.g. Sentry), structured logs, Atlas backups.
- **Rate limits are per API instance** (in memory). Fine for a few instances; move to Redis if you scale out widely.
- **Code runner capacity:** one Piston box limits how many students can run code at once. Load-test before a large coding exam.
