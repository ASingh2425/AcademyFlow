# AcademyFlow

Academic MCQ platform with separate instructor and student flows, scheduled tests, email verification, and proctored timed exams.

## Assessment Safeguards & Anti-Cheat

- **Identity Verification & Session Integrity:** Students sign in with a one-time email code. Sessions are strictly bound to their attempt and cannot be resumed on another device.
- **Hardware & Environment Readiness:** A readiness gate checks API health, fullscreen support and monitoring consent, plus HTTPS, camera, microphone, the local MediaPipe face model and face visibility when the instructor has camera proctoring on.
- **Different paper per student:** Optional per-student question shuffling, answer-option shuffling, and random question pools ("each student gets 20 of these 40").
- **AI Gaze & Face Tracking:** The browser continuously tracks the candidate's face. The assessment requires exactly one face looking at the screen. Looking away or having multiple people in frame triggers an alert.
- **Object Detection (Phones):** The AI proctor utilizes a vision model (EfficientDet-Lite via MediaPipe) to detect unauthorized devices (e.g., cell phones) in the camera frame.
- **Audio & Local Voice Transcription:** The system monitors audio levels and uses browser Speech Recognition to transcribe spoken words locally. Speaking aloud or talking logs transcription flags in the proctor trail.
- **Lockout Cooldown suspensions:** Critical violations (switching tabs, exiting fullscreen, or disconnecting media devices) trigger a **3-minute lockout suspension** covering the test. Lockouts are counted and timed by the server, survive page reloads, and freeze the answer sheet server-side. A **3rd infraction** submits the attempt on the server.
- **Anti-Photography measures:** 
  - An invisible Moiré pattern grid overlay is placed on the screen. If a student tries to photograph their screen, it significantly distorts the image.
  - A dynamic, moving watermark containing the candidate's name overlays the exam view to trace any leaked images.
- **Copy/Paste Prevention:** Text selection and the context menu are disabled globally during the exam to prevent copying the question or pasting answers.
- **Data Privacy:** All camera and audio analysis happens locally in the browser. Raw video and audio streams are *never* uploaded. Only timestamped proctor alerts are logged to the server.

Proctor flags are review signals, not automatic proof of misconduct. Instructors should review the context and provide accommodations when necessary.

## Coding Assessments

In addition to standard MCQs, AcademyFlow supports full-fledged coding tests:
- **Assessment Builder:** Instructors can add Coding Questions alongside MCQs, configure mark values, and provide detailed problem statements.
- **In-Browser IDE:** Candidates write code in a bundled CodeMirror 6 editor (syntax highlighting, bracket matching, folding). It works on phones and tablets and loads only for coding questions.
- **Test Cases:** Instructors can define multiple test cases consisting of STDIN inputs and expected STDOUT outputs. Test cases can be marked as visible (sample cases) or hidden.
- **Auto-Grading & Parallel Execution:** Submissions are executed in a sandboxed Piston instance (`PISTON_URL`) and graded against every test case. Student code never runs on the API server itself; see `.env.example`.
- **Language choice:** Students pick from the languages the instructor allowed for each question.

## Creator Studio Analytics

- **Cohort Visual Metrics:** Displays live summary cards (Pass Rate progress ring, cohort average score progress circle, and Proctor Integrity index) directly inside the instructor dashboard.

## Roles & URLs

| URL | Who | Purpose |
|-----|-----|---------|
| `/admin` | Instructors | Sign in with an emailed code, create tests, share links, review results |
| `/test/:testId` | Students | Sign up, verify email, take scheduled test |
| `/` | Students | Landing page that explains they need a test link |

Each instructor has their own account and sees only their own tests, submissions and students. Set `INSTRUCTOR_SIGNUP=closed` to stop new instructor sign-ups.

## Quick Start

```bash
npm install
npm run dev
```

This starts **both** the API server (`localhost:3001`) and the web app (`localhost:5173`). Without SMTP, sign-in codes are shown on screen (dev only).

### Workflow

1. Open **http://localhost:5173/admin** and sign in with your email (a code is emailed to you)
2. Click **New Assessment**: set title, schedule, questions, time limit, and optional shuffling/pools
3. Click **Copy Link** on the published test and share it with students
4. Students sign up with registration number + email, verify via code
5. Students can start only during the scheduled window
6. Abandoned attempts are auto-submitted by the server when time runs out

## Email Verification

Verification codes are sent via SMTP. Copy `.env.example` to `.env` and configure your mail provider.

**Without SMTP (dev mode):** codes are printed in the API terminal and shown on-screen to the student.

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | API + frontend together |
| `npm run dev:web` | Frontend only |
| `npm run dev:api` | API only |
| `npm run build` | Production frontend build |
| `npm test` | API integration tests on an isolated store (`TEST_MONGODB_URI=… npm test` runs them on MongoDB) |
| `npm run e2e` | Real-browser walkthrough of the instructor and student flows (run `npm run build` first) |

CI (`.github/workflows/ci.yml`) runs type-checks, the tests on both stores, a dependency audit, the build and the browser walkthrough.

## Data Storage

Production uses MongoDB with one document per record in separate collections (`instructors`, `students`, `tests`, `attempts`, `submissions`, `otps`, `assets`, `accommodations`), with unique indexes created on startup. Images are stored as separate assets, not inside tests. Without `MONGODB_URI` (development only), the same data lives in `server/data.local.json`.

**Upgrading from the old single-document store:** run once with the instructor who should own the existing tests:

```bash
MIGRATE_OWNER_EMAIL=you@school.edu node scripts/migrate-to-collections.mjs
```

The old data is left untouched. `node scripts/check-mongo.mjs` prints collection counts.

## Deploying (Netlify + Render + MongoDB Atlas)

1. **API on Render** (`render.yaml`): set `MONGODB_URI`, SMTP settings, and `PISTON_URL` if you use coding questions. `TOKEN_SECRET` is generated for you. The API refuses to start in production without Mongo or a strong `TOKEN_SECRET`.
2. **Frontend on Netlify** (`netlify.toml`): edit the `/api/*` redirect to point to your Render URL. The browser only ever talks to your Netlify domain, so session cookies are first-party (`httpOnly`, `SameSite=Lax`).
3. **Code sandbox:** self-host [Piston](https://github.com/engineer-man/piston) and set `PISTON_URL`. Student code never runs on the API server.
4. Use HTTPS (browsers only allow camera/microphone on secure pages). Netlify headers set a strict CSP with no third-party scripts, fonts or CDNs.

## Sharing on a Network

To let students on other devices connect:

```bash
npm run dev:api
npm run dev:web -- --host
```

Share links using your machine's LAN IP, e.g. `http://192.168.1.5:5173/test/...`
