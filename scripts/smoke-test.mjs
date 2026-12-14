// End-to-end API tests against a real server process with an isolated local store.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'academyflow-test-'))
const dataPath = path.join(temporaryDirectory, 'data.json')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const iso = (ms) => new Date(ms).toISOString()
const now = Date.now()
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

// Run against MongoDB when TEST_MONGODB_URI is set (CI does both), else a local file.
const mongoUri = process.env.TEST_MONGODB_URI || ''
const mongoDbName = `academyflow_test_${process.pid}`
const storeEnv = mongoUri
  ? { MONGODB_URI: mongoUri, MONGODB_DB: mongoDbName, DATA_STORE: '' }
  : { MONGODB_URI: '', DATA_STORE: 'local', DATA_PATH: dataPath }
Object.assign(process.env, storeEnv)
const store = await import('../server/store.mjs')
await store.connectStore()

// Seed: an attempt that expired an hour ago and was never submitted.
const hourAgo = now - 3_600_000
await store.db.instructors.insertOne({ id: 'instructor-seed', email: 'seed-teacher@example.test', name: 'Seed Teacher' })
await store.db.tests.insertOne({
  id: 'sweep-test', code: 'SWEEP', codeLower: 'sweep', ownerId: 'instructor-seed', title: 'Sweep', description: '',
  timeLimitMinutes: 10, scheduledStart: iso(hourAgo - 600_000), scheduledEnd: iso(now + 600_000), passMark: 50,
  questions: [{ id: 'q1', type: 'mcq', text: 'Pick B', options: ['A', 'B', 'C', 'D'], correctIndex: 1, marks: 2 }],
})
await store.db.attempts.insertOne({
  id: 'attempt-abandoned', testId: 'sweep-test', studentId: 'student-seeded',
  startedAt: iso(hourAgo - 600_000), expiresAt: iso(hourAgo), answers: [1], flaggedQuestions: [],
  currentIndex: 0, proctorEvents: [], status: 'active',
})
await store.db.students.insertOne({ id: 'student-seeded', fullName: 'Seeded', registrationNumber: 'SEED-1', email: 'seed@example.test', verified: true })
await store.closeStore()

const port = 3199
const baseUrl = `http://127.0.0.1:${port}/api`
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: projectRoot,
  env: {
    ...process.env,
    API_PORT: String(port),
    ...storeEnv,
    EMAIL_MODE: 'console',
    NODE_ENV: 'test',
    TOKEN_SECRET: 'smoke-test-token-secret',
    ALLOW_UNSAFE_LOCAL_EXEC: 'true',
    PISTON_URL: '',
    SWEEP_INTERVAL_MS: '200',
    LOCKOUT_MS: '1500',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (chunk) => { serverLog += String(chunk) })
server.stderr.on('data', (chunk) => { serverLog += String(chunk) })

// A tiny browser: keeps cookies and sends the CSRF header like the real client.
function browser() {
  const jar = new Map()
  return async function call(pathname, { method = 'GET', body, headers = {}, csrf = true } = {}) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(csrf && method !== 'GET' ? { 'x-academyflow': '1' } : {}),
        ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';')
      const [name, ...value] = pair.split('=')
      if (attrs.some((a) => a.trim() === 'Max-Age=0')) jar.delete(name.trim())
      else jar.set(name.trim(), value.join('='))
    }
    const type = response.headers.get('content-type') || ''
    const data = type.includes('json') ? await response.json() : await response.arrayBuffer()
    return { status: response.status, body: data, headers: response.headers }
  }
}

async function waitForServer() {
  for (let i = 0; i < 50; i += 1) {
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) return
    } catch { /* starting */ }
    await sleep(100)
  }
  throw new Error(`API did not start.\n${serverLog}`)
}

async function signInInstructor(call, email, name) {
  const requested = await call('/instructor/request-code', { method: 'POST', body: { email } })
  assert.equal(requested.status, 200, JSON.stringify(requested.body))
  const verified = await call('/instructor/verify', { method: 'POST', body: { email, code: requested.body.devCode, name } })
  assert.equal(verified.status, 200, JSON.stringify(verified.body))
  return { requested, instructor: verified.body.instructor }
}

async function signInStudent(call, fullName, registrationNumber, email) {
  const signup = await call('/auth/signup', { method: 'POST', body: { fullName, registrationNumber, email } })
  assert.equal(signup.status, 200, JSON.stringify(signup.body))
  const verified = await call('/auth/verify', { method: 'POST', body: { email, code: signup.body.devCode } })
  assert.equal(verified.status, 200, JSON.stringify(verified.body))
  return verified.body.student
}

const mcq = (id, text, correctIndex, marks = 1) => ({
  id, type: 'mcq', text, options: ['opt-a', 'opt-b', 'opt-c', 'opt-d'].map((o) => `${id}:${o}`), correctIndex, marks,
})
const schedule = { timeLimitMinutes: 10, scheduledStart: iso(now - 60_000), scheduledEnd: iso(now + 600_000) }

try {
  await waitForServer()
  const anon = browser()
  const health = await anon('/health')
  assert.deepEqual(health.body, { ok: true, service: 'academyflow-api' })
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await anon('/tests')).status, 401)
  assert.equal((await anon('/auth/logout', { method: 'POST', csrf: false })).status, 403, 'Writes need the CSRF header')
  const proxied = await anon('/auth/logout', { method: 'POST', headers: { Origin: 'https://my-site.netlify.app' } })
  assert.equal(proxied.status, 200, 'Same-site requests through the /api proxy must not be rejected by CORS')
  assert.equal(proxied.headers.get('access-control-allow-origin'), null, 'Unknown origins get no CORS grant')

  // ── Instructor accounts & tenancy ───────────────────────────────────────
  const teacherA = browser()
  const teacherB = browser()
  const noName = await teacherA('/instructor/request-code', { method: 'POST', body: { email: 'a@school.test' } })
  assert.equal(noName.body.isNewAccount, true)
  const missingName = await teacherA('/instructor/verify', { method: 'POST', body: { email: 'a@school.test', code: noName.body.devCode } })
  assert.equal(missingName.status, 400, 'New instructors must give a name')
  const okA = await teacherA('/instructor/verify', { method: 'POST', body: { email: 'a@school.test', code: noName.body.devCode, name: 'Teacher A' } })
  assert.equal(okA.status, 200)
  assert.match(okA.headers.get('set-cookie'), /HttpOnly/, 'Session must be an httpOnly cookie')
  assert.equal((await teacherA('/instructor/me')).body.instructor.name, 'Teacher A')
  await signInInstructor(teacherB, 'b@school.test', 'Teacher B')

  const upload = await teacherA('/assets', { method: 'POST', body: { dataUrl: PNG } })
  assert.equal(upload.status, 201)
  const image = await anon(upload.body.url.replace('/api', ''))
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.equal((await teacherA('/assets', { method: 'POST', body: { dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' } })).status, 400,
    'SVG uploads must be refused')

  const created = await teacherA('/tests', { method: 'POST', body: {
    id: 'smoke-test', code: 'SMOKE', title: 'Smoke Test', description: 'Integration test', passMark: 50, ...schedule,
    questions: [{ ...mcq('q1', 'Choose B', 1, 2), imageUrl: PNG }],
  } })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.match(created.body.questions[0].imageUrl, /^\/api\/assets\//, 'Inline images must move out of the test document')

  assert.equal((await teacherB('/tests')).body.length, 0, 'Instructors only see their own tests')
  assert.equal((await teacherB('/tests/smoke-test', { method: 'DELETE' })).status, 404)
  assert.equal((await teacherB('/submissions?testId=smoke-test')).status, 404)
  assert.equal((await teacherB('/tests', { method: 'POST', body: { ...created.body, title: 'Hijack' } })).status, 404,
    "Instructors can't overwrite someone else's test")
  const clash = await teacherB('/tests', { method: 'POST', body: { code: 'smoke', title: 'Other', ...schedule, questions: [mcq('x', 'x', 0)] } })
  assert.equal(clash.status, 409, 'Test codes are unique')

  // ── Student flow ───────────────────────────────────────────────────────
  const student = browser()
  const me = await signInStudent(student, 'Smoke Student', 'SMOKE-001', 'smoke@example.test')
  assert.equal((await student('/auth/me')).body.student.id, me.id)

  const grant = await teacherA('/students/accommodations', { method: 'POST', body: { email: 'smoke@example.test', extraTimeMinutes: 15 } })
  assert.equal(grant.status, 200)
  assert.equal(grant.body.extraTimeMinutes, 15)

  const link = await anon('/tests/SMOKE')
  assert.equal(link.body.questions.length, 0, 'Questions must not be visible from the link before an attempt starts')
  assert.equal(link.body.questionCount, 1)
  assert.equal(link.body.ownerId, undefined)

  const [attempt, concurrent] = await Promise.all([
    student('/attempts/start', { method: 'POST', body: { testId: 'smoke-test', monitoringConsent: true } }),
    student('/attempts/start', { method: 'POST', body: { testId: 'smoke-test', monitoringConsent: true } }),
  ])
  assert.deepEqual([attempt.status, concurrent.status].sort(), [200, 201])
  assert.equal(concurrent.body.id, attempt.body.id, 'Concurrent starts must reuse one attempt')
  assert.equal(attempt.body.paper.questions.length, 1)
  assert.equal(attempt.body.paper.questions[0].correctIndex, -1, 'Answer key must stay private')
  assert.equal(attempt.body.questionOrder, undefined)
  assert.equal(Math.round((Date.parse(attempt.body.expiresAt) - Date.parse(attempt.body.startedAt)) / 60_000), 25,
    'Accommodation must extend server-owned time')

  const flag = { timestamp: iso(Date.now()), message: 'Exam tab hidden or switched' }
  await student(`/attempts/${attempt.body.id}`, { method: 'PATCH', body: { answers: [0], proctorEvents: [flag] } })
  const saved = await student(`/attempts/${attempt.body.id}`, { method: 'PATCH', body: { answers: [1], flaggedQuestions: [0], currentIndex: 0, proctorEvents: [] } })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body.answers, [1])
  assert.equal(saved.body.proctorEvents.length, 1, 'Students must not be able to erase proctor flags')

  const submitBody = { attemptId: attempt.body.id, testId: 'smoke-test', studentId: me.id, answers: [1], score: 999, proctorEvents: [] }
  const submission = await student('/submissions', { method: 'POST', body: submitBody })
  assert.equal(submission.status, 200, JSON.stringify(submission.body))
  assert.equal(submission.body.score, 2, 'Server must calculate the score')
  assert.equal(submission.body.correctAnswers, undefined, 'Answer review must stay locked while the test is open')
  const retry = await student('/submissions', { method: 'POST', body: submitBody })
  assert.equal(retry.body.id, submission.body.id, 'Re-submitting the same attempt is idempotent')
  assert.equal((await student('/attempts/start', { method: 'POST', body: { testId: 'smoke-test', monitoringConsent: true } })).status, 409)

  const adminView = await teacherA('/submissions?testId=smoke-test')
  assert.deepEqual(adminView.body[0].correctAnswers, [1], 'Instructors retain the answer key')
  const rosterA = await teacherA('/students')
  assert.equal(rosterA.body.find((s) => s.id === me.id)?.extraTimeMinutes, 15)
  assert.equal((await teacherB('/students')).body.length, 0, "Instructors don't see other instructors' students")

  // ── Shuffling and question pools ───────────────────────────────────────
  const pool = Array.from({ length: 10 }, (_, i) => mcq(`p${i}`, `Pool question ${i}`, i % 4))
  const shuffledTest = await teacherA('/tests', { method: 'POST', body: {
    id: 'shuffle-test', code: 'SHUF', title: 'Shuffle', ...schedule, questions: pool,
    shuffleQuestions: true, shuffleOptions: true, questionsPerAttempt: 5,
  } })
  assert.equal(shuffledTest.status, 200, JSON.stringify(shuffledTest.body))
  const shuffleAttempt = await student('/attempts/start', { method: 'POST', body: { testId: 'shuffle-test', monitoringConsent: true } })
  const paper = shuffleAttempt.body.paper.questions
  assert.equal(paper.length, 5, 'Pool must draw questionsPerAttempt questions')
  // Answer every presented question correctly in *display* positions.
  const displayAnswers = paper.map((q) => {
    const original = pool.find((p) => p.id === q.id)
    return q.options.indexOf(original.options[original.correctIndex])
  })
  const echoed = await student(`/attempts/${shuffleAttempt.body.id}`, { method: 'PATCH', body: { answers: displayAnswers } })
  assert.deepEqual(echoed.body.answers, displayAnswers, 'Autosave must round-trip in display order')
  const shuffleResult = await student('/submissions', { method: 'POST', body: { attemptId: shuffleAttempt.body.id, answers: displayAnswers } })
  assert.equal(shuffleResult.body.score, 5, `Shuffled answers must be graded correctly: ${JSON.stringify(shuffleResult.body)}`)
  assert.equal(shuffleResult.body.totalMarks, 5)
  assert.equal(shuffleResult.body.presentedQuestions.length, 5)

  // ── Server-side lockouts ───────────────────────────────────────────────
  await teacherA('/tests', { method: 'POST', body: { id: 'lock-test', code: 'LOCK', title: 'Lock', ...schedule, questions: [mcq('l1', 'x', 2)] } })
  const lockAttempt = await student('/attempts/start', { method: 'POST', body: { testId: 'lock-test', monitoringConsent: true } })
  const first = await student(`/attempts/${lockAttempt.body.id}/infraction`, { method: 'POST', body: { reason: 'Fullscreen exited' } })
  assert.equal(first.body.infractions, 1)
  assert.ok(Date.parse(first.body.lockoutUntil) > Date.now())
  const duplicate = await student(`/attempts/${lockAttempt.body.id}/infraction`, { method: 'POST', body: { reason: 'again' } })
  assert.equal(duplicate.body.infractions, 1, 'Triggers during a lockout must not stack')
  const frozen = await student(`/attempts/${lockAttempt.body.id}`, { method: 'PATCH', body: { answers: [2] } })
  assert.deepEqual(frozen.body.answers, [null], 'Answers are frozen during a lockout')
  const resumed = await student('/attempts/lock-test')
  assert.equal(resumed.body.infractions, 1, 'Lockout state survives a page reload')
  await sleep(1600)
  await student(`/attempts/${lockAttempt.body.id}/infraction`, { method: 'POST', body: { reason: 'Fullscreen exited' } })
  await sleep(1600)
  const third = await student(`/attempts/${lockAttempt.body.id}/infraction`, { method: 'POST', body: { reason: 'Fullscreen exited' } })
  assert.equal(third.body.autoSubmitted, true, 'Third infraction must auto-submit')
  assert.equal(third.body.submission.infractions, 3)

  // ── Coding questions ───────────────────────────────────────────────────
  const codingTest = await teacherA('/tests', { method: 'POST', body: {
    id: 'code-test', code: 'CODE', title: 'Code', ...schedule,
    questions: [{
      id: 'sum', type: 'coding', text: 'Add two numbers', marks: 4, allowedLanguages: ['python', 'javascript'],
      testCases: [
        { input: '2 3', expectedOutput: '5', isHidden: false },
        { input: '10 20\r\n', expectedOutput: '30\n', isHidden: true },
      ],
    }],
  } })
  assert.equal(codingTest.status, 200)
  const jsSolution = "const [a,b]=require('fs').readFileSync(0,'utf8').trim().split(/\\s+/).map(Number);console.log(a+b)"
  const early = await student('/execute', { method: 'POST', body: { language: 'javascript', code: jsSolution, testId: 'code-test', questionId: 'sum' } })
  assert.equal(early.status, 403, 'Code must not run without a live attempt')
  const codingAttempt = await student('/attempts/start', { method: 'POST', body: { testId: 'code-test', monitoringConsent: true } })
  const run = await student('/execute', { method: 'POST', body: { language: 'javascript', code: jsSolution, testId: 'code-test', questionId: 'sum' } })
  assert.equal(run.body.earnedMarks, 4, JSON.stringify(run.body))
  assert.equal(run.body.publicResults.length, 1, 'Hidden case output must not be returned')
  const freeRun = await student('/execute', { method: 'POST', body: { language: 'python', code: 'a, b = map(int, input().split())\nprint(a * b)', stdin: '6 7', testId: 'code-test' } })
  assert.equal(freeRun.body.run.stdout.trim(), '42')
  assert.equal((await student('/execute', { method: 'POST', body: { language: 'java', code: 'class Main{}', testId: 'code-test', questionId: 'sum' } })).status, 400)
  const codingSubmission = await student('/submissions', { method: 'POST', body: { attemptId: codingAttempt.body.id, answers: [{ code: jsSolution, language: 'javascript' }] } })
  assert.equal(codingSubmission.body.score, 4)

  // ── OTP brute force, cooldown, rename protection ───────────────────────
  const login = await anon('/auth/login', { method: 'POST', body: { registrationNumber: 'SMOKE-001', email: 'smoke@example.test' } })
  assert.equal(login.status, 200)
  const wrong = login.body.devCode === '000000' ? '111111' : '000000'
  const guesses = await Promise.all(Array.from({ length: 8 }, () =>
    anon('/auth/verify', { method: 'POST', body: { email: 'smoke@example.test', code: wrong } })))
  assert.equal(guesses.filter((g) => g.status === 400).length, 5, 'Parallel guesses must not exceed 5')
  const locked = await anon('/auth/verify', { method: 'POST', body: { email: 'smoke@example.test', code: login.body.devCode } })
  assert.equal(locked.status, 429, 'Code must be burned after 5 wrong guesses')
  const spam = await anon('/auth/login', { method: 'POST', body: { registrationNumber: 'SMOKE-001', email: 'smoke@example.test' } })
  assert.equal(spam.status, 429, 'Resend cooldown must apply')
  await anon('/auth/signup', { method: 'POST', body: { fullName: 'Hijacked Name', registrationNumber: 'SEED-1', email: 'seed@example.test' } })

  // ── Abandoned attempts are auto-submitted by the server ─────────────────
  const seedTeacher = browser()
  const seedCode = await seedTeacher('/instructor/request-code', { method: 'POST', body: { email: 'seed-teacher@example.test' } })
  assert.equal(seedCode.body.isNewAccount, false)
  await seedTeacher('/instructor/verify', { method: 'POST', body: { email: 'seed-teacher@example.test', code: seedCode.body.devCode } })
  const swept = await seedTeacher('/submissions?testId=sweep-test')
  assert.equal(swept.body.length, 1, 'Expired attempts must be finalized server-side')
  assert.equal(swept.body[0].autoSubmitted, true)
  assert.equal(swept.body[0].score, 2)
  assert.equal(swept.body[0].candidateName, 'Seeded', 'Unverified sign-up must not rename an account')

  // ── Logout clears the session ───────────────────────────────────────────
  await student('/auth/logout', { method: 'POST' })
  assert.equal((await student('/auth/me')).status, 401)

  const model = await stat(path.join(projectRoot, 'public', 'models', 'blaze_face_short_range.tflite'))
  assert.ok(model.size > 200_000, 'Face detector model asset is missing or incomplete')
} catch (error) {
  console.error(serverLog.split('\n').slice(-20).join('\n'))
  throw error
} finally {
  server.kill('SIGTERM')
  await new Promise((resolve) => server.once('exit', resolve))
  if (mongoUri) {
    const { MongoClient } = await import('mongodb')
    const client = new MongoClient(mongoUri)
    await client.connect()
    await client.db(mongoDbName).dropDatabase()
    await client.close()
  }
}

// ── Migration from the old single-document format ─────────────────────────
try {
  const oldPath = path.join(temporaryDirectory, 'old.json')
  const newPath = path.join(temporaryDirectory, 'migrated.json')
  await writeFile(oldPath, JSON.stringify({
    tests: [{ id: 't1', code: 'OLD', title: 'Old', questions: [{ id: 'q', text: 'x', options: ['a', 'b', 'c', 'd'], correctIndex: 0, imageUrl: PNG }] }],
    students: [{ id: 's1', fullName: 'Old Student', registrationNumber: 'R1', email: 'Old@Example.test', verified: true, extraTimeMinutes: 10 }],
    attempts: [], submissions: [{ id: 'sub1', testId: 't1', studentId: 's1', score: 1 }], pendingVerifications: [],
  }))
  const migrate = spawnSync(process.execPath, ['scripts/migrate-to-collections.mjs'], {
    cwd: projectRoot,
    env: { ...process.env, MIGRATE_OWNER_EMAIL: 'owner@school.test', OLD_DATA_PATH: oldPath, DATA_STORE: 'local', DATA_PATH: newPath, MONGODB_URI: '' },
    encoding: 'utf-8',
  })
  assert.equal(migrate.status, 0, migrate.stderr)
  const migrated = JSON.parse(await readFile(newPath, 'utf-8')).collections
  assert.equal(migrated.instructors[0].email, 'owner@school.test')
  assert.equal(migrated.tests[0].ownerId, migrated.instructors[0].id)
  assert.match(migrated.tests[0].questions[0].imageUrl, /^\/api\/assets\//)
  assert.equal(migrated.assets.length, 1)
  assert.equal(migrated.students[0].email, 'old@example.test')
  assert.equal(migrated.accommodations[0].extraTimeMinutes, 10)
  assert.equal(migrated.submissions[0].attemptId, 'legacy-sub1')
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true })
}

console.log(`Integration tests passed (${mongoUri ? 'MongoDB' : 'local store'}): ` + 'instructor accounts & tenancy, cookie sessions + CSRF, image assets, private questions, '
  + 'attempts, append-only proctor log, shuffling & pools, server-side lockouts, coding sandbox gate & grading, '
  + 'idempotent submit, auto-submit, OTP limits, and v1→v2 migration.')
