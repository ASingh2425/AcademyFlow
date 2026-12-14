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

## Deploy checklist for this version

1. Set `TOKEN_SECRET` on the API (Render's `generateValue` handles it), and use an `ADMIN_PASSWORD` of 12+ characters.
2. Set `MONGODB_URI`. Production no longer starts without it.
3. Configure SMTP. Production no longer shows codes on screen.
4. For coding questions, self-host Piston (Docker) somewhere the API can reach and set `PISTON_URL`. Without it, MCQ tests work and code runs return a clear 503.
5. Everyone is logged out once, because tokens now use the new secret.

## Still open: what stands between this and "millions of users"

In priority order:

1. **Storage model (the biggest blocker).** The whole database is one Mongo document that is read and rewritten on every request. Mongo caps a document at 16 MB, and question images are stored inline as base64 (up to 2 MB each), so a handful of tests with images, or a few thousand submissions, will hit the cap and every write will fail. It also forces a single API instance (the lock is in-process). Move to real collections (`tests`, `attempts`, `submissions`, `students`) with indexes and atomic per-document updates. Put images in object storage (S3/R2/Cloudinary).
2. **Real instructor accounts and multi-tenancy.** Right now there is one shared admin password and every instructor sees every test and student. Add instructor accounts (email + OTP or Google sign-in) and organisations/classes, and scope all queries by owner.
3. **Question shuffling and question banks.** Every student gets the same questions in the same order, which makes answer-sharing trivial. Add per-student shuffling of questions and options, and random draws from a pool.
4. **Proctoring is client-side and advisory.** Lockout counts reset on page refresh, and events are self-reported by the browser. Keep it framed as review signals (as the README already says), and move infraction counting and lockouts to the server.
5. **Session storage.** Student tokens live in `localStorage`, where any XSS can read them. Move them to `httpOnly` `SameSite` cookies.
6. **Things people love in exam tools:** more question types (multi-select, numeric, short answer), practice mode with instant feedback, per-question analytics for instructors, CSV/Sheets export, partial-credit and manual regrade for code, LMS/Google Classroom integration, mobile-friendly exam view, accessibility (screen reader and keyboard-only, which strict proctoring currently fights), and i18n.
7. **Operations:** CI (GitHub Actions running `npm ci && npm test && npm run build`), error tracking, structured logs, backups, and a privacy and data-retention policy for proctoring data (India's DPDP Act and GDPR, if you go abroad).
8. **Frontend weight.** The main bundle is 530 KB. Code-split the admin dashboard and the exam view, and self-host Monaco instead of using the CDN.
