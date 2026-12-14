import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'academyflow-test-'))
const dataPath = path.join(temporaryDirectory, 'data.json')
// Seed an attempt that expired an hour ago and was never submitted (student closed the tab).
const hourAgo = Date.now() - 3_600_000
await writeFile(dataPath, JSON.stringify({
  tests: [{
    id: 'sweep-test', code: 'SWEEP', title: 'Sweep', description: '', timeLimitMinutes: 10,
    scheduledStart: new Date(hourAgo - 600_000).toISOString(), scheduledEnd: new Date(Date.now() + 600_000).toISOString(),
    questions: [{ id: 'q1', type: 'mcq', text: 'Pick B', options: ['A', 'B', 'C', 'D'], correctIndex: 1, marks: 2 }],
    passMark: 50,
  }],
  attempts: [{
    id: 'attempt-abandoned', testId: 'sweep-test', studentId: 'student-seeded',
    startedAt: new Date(hourAgo - 600_000).toISOString(), expiresAt: new Date(hourAgo).toISOString(),
    answers: [1], flaggedQuestions: [], currentIndex: 0, proctorEvents: [], status: 'active',
  }],
  submissions: [],
  students: [{ id: 'student-seeded', fullName: 'Seeded', registrationNumber: 'SEED-1', email: 'seed@example.test', verified: true }],
  pendingVerifications: [],
}))

const port = 3199
const baseUrl = `http://127.0.0.1:${port}/api`
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: projectRoot,
  env: {
    ...process.env,
    API_PORT: String(port),
    ADMIN_PASSWORD: 'smoke-test-password',
    DATA_STORE: 'local',
    DATA_PATH: dataPath,
    EMAIL_MODE: 'console',
    NODE_ENV: 'test',
    TOKEN_SECRET: 'smoke-test-token-secret',
    ALLOW_UNSAFE_LOCAL_EXEC: 'true',
    PISTON_URL: '',
    SWEEP_INTERVAL_MS: '200',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let stderr = ''
server.stderr.on('data', (chunk) => { stderr += String(chunk) })

async function waitForServer() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.ok) return
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`API did not start. ${stderr}`)
}

async function request(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, options)
  const body = await response.json().catch(() => ({}))
  return { response, body }
}

function jsonOptions(method, body, token, tokenHeader = 'x-student-token') {
  return {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { [tokenHeader]: token } : {}),
    },
    body: JSON.stringify(body),
  }
}

try {
  await waitForServer()
  const health = await request('/health')
  assert.deepEqual(health.body, { ok: true, service: 'academyflow-api' })
  assert.equal(health.response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await request('/tests')).response.status, 401)
  assert.equal((await request('/submissions/student?studentId=fake')).response.status, 401)

  const adminLogin = await request('/admin/login', jsonOptions('POST', { password: 'smoke-test-password' }))
  assert.equal(adminLogin.response.status, 200)
  const now = Date.now()
  const testPayload = {
    id: 'smoke-test', code: 'SMOKE', title: 'Smoke Test', description: 'Integration test',
    timeLimitMinutes: 10,
    scheduledStart: new Date(now - 60_000).toISOString(),
    scheduledEnd: new Date(now + 600_000).toISOString(),
    questions: [{ id: 'q1', text: 'Choose B', options: ['A', 'B', 'C', 'D'], correctIndex: 1, marks: 2 }],
    passMark: 50,
  }
  const createdTest = await request('/tests', jsonOptions('POST', testPayload, adminLogin.body.token, 'x-admin-token'))
  assert.equal(createdTest.response.status, 200)

  const signup = await request('/auth/signup', jsonOptions('POST', {
    fullName: 'Smoke Student', registrationNumber: 'SMOKE-001', email: 'smoke@example.test',
  }))
  assert.equal(signup.response.status, 200)
  assert.match(signup.body.devCode, /^\d{6}$/)
  const verification = await request('/auth/verify', jsonOptions('POST', {
    email: 'smoke@example.test', code: signup.body.devCode,
  }))
  assert.equal(verification.response.status, 200)
  const student = verification.body.student
  assert.ok(student.sessionToken)

  const accommodation = await request(`/students/${student.id}/accommodations`, jsonOptions(
    'PATCH', { extraTimeMinutes: 15 }, adminLogin.body.token, 'x-admin-token'
  ))
  assert.equal(accommodation.response.status, 200)
  assert.equal(accommodation.body.extraTimeMinutes, 15)

  const publicTest = await request('/tests/smoke-test')
  assert.equal(publicTest.body.questions.length, 0, 'Questions must not be visible from the link before an attempt starts')
  assert.equal(publicTest.body.questionCount, 1)

  const [attempt, concurrentAttempt] = await Promise.all([
    request('/attempts/start', jsonOptions('POST', {
      testId: 'smoke-test', monitoringConsent: true,
    }, student.sessionToken)),
    request('/attempts/start', jsonOptions('POST', {
      testId: 'smoke-test', monitoringConsent: true,
    }, student.sessionToken)),
  ])
  assert.deepEqual([attempt.response.status, concurrentAttempt.response.status].sort(), [200, 201])
  assert.equal(concurrentAttempt.body.id, attempt.body.id, 'Concurrent starts must reuse one attempt')
  assert.equal(attempt.body.answers.length, 1)
  assert.equal(attempt.body.paper.questions.length, 1, 'Attempt must deliver the question paper')
  assert.equal(attempt.body.paper.questions[0].correctIndex, -1, 'Answer key must stay private')
  const allowedMinutes = Math.round(
    (new Date(attempt.body.expiresAt).getTime() - new Date(attempt.body.startedAt).getTime()) / 60_000
  )
  assert.equal(allowedMinutes, 25, 'Student accommodation must extend server-owned time')
  const flag = { timestamp: new Date().toISOString(), message: 'Exam tab hidden or switched' }
  await request(`/attempts/${attempt.body.id}`, jsonOptions('PATCH', {
    answers: [0], flaggedQuestions: [], currentIndex: 0, proctorEvents: [flag],
  }, student.sessionToken))
  const saved = await request(`/attempts/${attempt.body.id}`, jsonOptions('PATCH', {
    answers: [1], flaggedQuestions: [0], currentIndex: 0, proctorEvents: [],
  }, student.sessionToken))
  assert.equal(saved.response.status, 200)
  assert.deepEqual(saved.body.answers, [1])
  assert.equal(saved.body.proctorEvents.length, 1, 'Students must not be able to erase proctor flags')

  const submission = await request('/submissions', jsonOptions('POST', {
    attemptId: attempt.body.id,
    testId: 'smoke-test', studentId: student.id, answers: [1], score: 999,
    durationSeconds: 999999, proctorEvents: [],
  }, student.sessionToken))
  assert.equal(submission.response.status, 200)
  assert.equal(submission.body.score, 2, 'Server must calculate the score')
  assert.equal(submission.body.totalMarks, 2)
  assert.equal(submission.body.correctAnswers, undefined, 'Answer review must stay locked while the test is open')
  const adminSubmissions = await request('/submissions', {
    headers: { 'x-admin-token': adminLogin.body.token },
  })
  assert.deepEqual(adminSubmissions.body[0].correctAnswers, [1], 'Admins retain the answer key')

  const duplicate = await request('/submissions', jsonOptions('POST', {
    attemptId: attempt.body.id, testId: 'smoke-test', studentId: student.id, answers: [1], proctorEvents: [],
  }, student.sessionToken))
  assert.equal(duplicate.response.status, 409)

  // ── Coding questions: sandbox gate, grading, output normalisation ─────────
  const codingTest = await request('/tests', jsonOptions('POST', {
    id: 'code-test', code: 'CODE', title: 'Code', description: '', timeLimitMinutes: 10,
    scheduledStart: new Date(now - 60_000).toISOString(), scheduledEnd: new Date(now + 600_000).toISOString(),
    questions: [{
      id: 'sum', type: 'coding', text: 'Add two numbers', marks: 4, allowedLanguages: ['python', 'javascript'],
      testCases: [
        { input: '2 3', expectedOutput: '5', isHidden: false },
        { input: '10 20\r\n', expectedOutput: '30\n', isHidden: true },
      ],
    }],
  }, adminLogin.body.token, 'x-admin-token'))
  assert.equal(codingTest.response.status, 200)
  const jsSolution = "const [a,b]=require('fs').readFileSync(0,'utf8').trim().split(/\\s+/).map(Number);console.log(a+b)"
  const earlyRun = await request('/execute', jsonOptions('POST', {
    language: 'javascript', code: jsSolution, testId: 'code-test', questionId: 'sum',
  }, student.sessionToken))
  assert.equal(earlyRun.response.status, 403, 'Code must not run without a live attempt')
  const codingAttempt = await request('/attempts/start', jsonOptions('POST', { testId: 'code-test', monitoringConsent: true }, student.sessionToken))
  const run = await request('/execute', jsonOptions('POST', {
    language: 'javascript', code: jsSolution, testId: 'code-test', questionId: 'sum',
  }, student.sessionToken))
  assert.equal(run.response.status, 200, JSON.stringify(run.body))
  assert.equal(run.body.earnedMarks, 4, `CommonJS solutions must run and CRLF output must match: ${JSON.stringify(run.body)}`)
  assert.equal(run.body.publicResults.length, 1, 'Hidden case output must not be returned')
  const freeRun = await request('/execute', jsonOptions('POST', {
    language: 'python', code: 'a, b = map(int, input().split())\nprint(a * b)', stdin: '6 7', testId: 'code-test',
  }, student.sessionToken))
  assert.equal(freeRun.body.run.stdout.trim(), '42')
  const badLang = await request('/execute', jsonOptions('POST', {
    language: 'java', code: 'class Main{}', testId: 'code-test', questionId: 'sum',
  }, student.sessionToken))
  assert.equal(badLang.response.status, 400, 'Languages not allowed by the question must be rejected')
  const codingSubmission = await request('/submissions', jsonOptions('POST', {
    attemptId: codingAttempt.body.id, testId: 'code-test', studentId: student.id,
    answers: [{ code: jsSolution, language: 'javascript' }], proctorEvents: [],
  }, student.sessionToken))
  assert.equal(codingSubmission.response.status, 200, JSON.stringify(codingSubmission.body))
  assert.equal(codingSubmission.body.score, 4)

  // ── Tokens are not signed with the admin password ───────────────────────
  const { createHmac } = await import('node:crypto')
  const forgedPayload = `adm:${Date.now()}`
  const forged = `${forgedPayload}:${createHmac('sha256', 'smoke-test-password').update(forgedPayload).digest('hex')}`
  assert.equal((await request('/students', { headers: { 'x-admin-token': forged } })).response.status, 401,
    'Knowing the admin password must not let you mint tokens')

  // ── OTP brute force + resend cooldown ───────────────────────────────────
  const login = await request('/auth/login', jsonOptions('POST', { registrationNumber: 'SMOKE-001', email: 'smoke@example.test' }))
  assert.equal(login.response.status, 200)
  const wrong = login.body.devCode === '000000' ? '111111' : '000000'
  for (let i = 0; i < 5; i += 1) {
    const guess = await request('/auth/verify', jsonOptions('POST', { email: 'smoke@example.test', code: wrong }))
    assert.equal(guess.response.status, 400)
  }
  const locked = await request('/auth/verify', jsonOptions('POST', { email: 'smoke@example.test', code: login.body.devCode }))
  assert.equal(locked.response.status, 429, 'Code must be burned after 5 wrong guesses')
  const spam = await request('/auth/login', jsonOptions('POST', { registrationNumber: 'SMOKE-001', email: 'smoke@example.test' }))
  assert.equal(spam.response.status, 429, 'Resend cooldown must apply')

  // ── Signup cannot rename an existing account before verification ────────
  await request('/auth/signup', jsonOptions('POST', { fullName: 'Hijacked Name', registrationNumber: 'SEED-1', email: 'seed@example.test' }))
  const roster = await request('/students', { headers: { 'x-admin-token': adminLogin.body.token } })
  assert.equal(roster.body.find((s) => s.id === 'student-seeded').fullName, 'Seeded')

  // ── Abandoned attempts are auto-submitted by the server ─────────────────
  const swept = await request('/submissions?testId=sweep-test', { headers: { 'x-admin-token': adminLogin.body.token } })
  assert.equal(swept.body.length, 1, 'Expired attempts must be finalized server-side')
  assert.equal(swept.body[0].autoSubmitted, true)
  assert.equal(swept.body[0].score, 2)

  const model = await stat(path.join(projectRoot, 'public', 'models', 'blaze_face_short_range.tflite'))
  assert.ok(model.size > 200_000, 'Face detector model asset is missing or incomplete')
  console.log('Integration tests passed: auth, OTP lockout, private questions, attempts, append-only proctor log, coding sandbox gate & grading, auto-submit, scoring, duplicate blocking, and ML asset.')
} finally {
  server.kill('SIGTERM')
  await new Promise((resolve) => server.once('exit', resolve))
  await rm(temporaryDirectory, { recursive: true, force: true })
}
