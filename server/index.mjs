import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import helmet from 'helmet'
import { createHash, createHmac, randomInt, timingSafeEqual } from 'crypto'
import { connectDB, readData, writeData, generateId } from './store.mjs'
import { emailConfigured, sendVerificationEmail } from './email.mjs'
import { normalizeLanguage, runnerMode, runTestCases, runCode } from './runner.mjs'

dotenv.config()

const app = express()
const PORT = process.env.API_PORT || 3001
const IS_PRODUCTION = process.env.NODE_ENV === 'production'
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin1234'
// Tokens are signed with their own secret, never with the admin password, so
// leaking one doesn't leak the other and the password can be rotated safely.
const TOKEN_SECRET =
  process.env.TOKEN_SECRET || createHash('sha256').update(`academyflow-dev:${ADMIN_PASSWORD}`).digest('hex')
const OTP_MAX_ATTEMPTS = 5
const OTP_RESEND_COOLDOWN_MS = 30_000
const SUBMIT_GRACE_MS = 5_000
const AUTO_FINALIZE_AFTER_MS = 30_000
if (IS_PRODUCTION) app.set('trust proxy', 1)

const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5175',
  'http://localhost:5176',
  ...(process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',').map((origin) => origin.trim()) : []),
]

app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false }))

app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true)
      cb(new Error(`CORS: origin ${origin} not allowed`))
    },
    credentials: true,
  })
)
app.use(express.json({ limit: '2mb' }))

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'academyflow-api' })
})

// ─── Rate Limiting ────────────────────────────────────────────────────────────

// Buckets are per route *and* per key. The old limiter shared one bucket of 15
// requests/min per IP across every auth route, so a whole class on the same
// campus Wi-Fi (one public IP) would lock each other out at exam start.
const rateLimitMap = new Map()
let rateLimitRequests = 0

function hitLimit(bucket, limit, windowMs) {
  const now = Date.now()
  rateLimitRequests++
  if (rateLimitRequests % 500 === 0) {
    for (const [key, value] of rateLimitMap) if (now > value.resetAt) rateLimitMap.delete(key)
  }
  let entry = rateLimitMap.get(bucket)
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs }
    rateLimitMap.set(bucket, entry)
  }
  entry.count++
  return entry.count > limit ? Math.ceil((entry.resetAt - now) / 1000) : 0
}

function rateLimit({ name, limit, windowMs = 60_000, key = (req) => req.ip || 'unknown' }) {
  return (req, res, next) => {
    const retryAfter = hitLimit(`${name}:${key(req)}`, limit, windowMs)
    if (retryAfter) {
      res.setHeader('Retry-After', retryAfter)
      return res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' })
    }
    next()
  }
}

const emailKey = (req) => String(req.body?.email || '').trim().toLowerCase() || req.ip
const authIpLimit = rateLimit({ name: 'auth-ip', limit: 300 })
const authEmailLimit = rateLimit({ name: 'auth-email', limit: 10, windowMs: 15 * 60_000, key: emailKey })
const adminLoginLimit = rateLimit({ name: 'admin-login', limit: 10, windowMs: 15 * 60_000 })
const executeLimit = rateLimit({ name: 'execute', limit: 20, key: (req) => req.studentId || req.ip })

// Every read-modify-write of the store goes through this one queue. Before,
// only some routes were serialized, so e.g. a signup racing an autosave could
// silently overwrite the other's changes (lost update).
let mutationQueue = Promise.resolve()
function withLock(fn) {
  const operation = mutationQueue.then(fn)
  mutationQueue = operation.catch(() => undefined)
  return operation
}
function serializeMutation(handler) {
  return (req, res, next) => withLock(() => handler(req, res, next)).catch(next)
}

// ─── Input Sanitization ───────────────────────────────────────────────────────

function sanitizeString(val, maxLen = 512) {
  if (typeof val !== 'string') return ''
  return val.trim().slice(0, maxLen)
}

// ─── Admin Auth (stateless HMAC — survives restarts) ─────────────────────────

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
const STUDENT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000

function generateAdminToken() {
  const payload = `adm:${Date.now()}`
  const sig = createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex')
  return `${payload}:${sig}`
}

function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') return false
  const parts = token.split(':')
  if (parts.length !== 3 || parts[0] !== 'adm') return false
  const timestamp = parseInt(parts[1], 10)
  if (isNaN(timestamp) || timestamp > Date.now() + 60_000 || Date.now() - timestamp > TOKEN_TTL_MS) return false
  const payload = `${parts[0]}:${parts[1]}`
  const expectedSig = createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex')
  const actual = Buffer.from(parts[2], 'hex')
  const expected = Buffer.from(expectedSig, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-token']
  if (!verifyAdminToken(token)) {
    return res.status(401).json({ error: 'Unauthorized. Admin token required.' })
  }
  next()
}

function generateStudentToken(studentId) {
  const timestamp = Date.now()
  const payload = `stu:${studentId}:${timestamp}`
  const signature = createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex')
  return `${payload}:${signature}`
}

function verifyStudentToken(token) {
  if (!token || typeof token !== 'string') return null
  const parts = token.split(':')
  if (parts.length !== 4 || parts[0] !== 'stu') return null
  const timestamp = Number(parts[2])
  if (!Number.isFinite(timestamp) || timestamp > Date.now() + 60_000 || Date.now() - timestamp > STUDENT_TOKEN_TTL_MS) {
    return null
  }
  const payload = `${parts[0]}:${parts[1]}:${parts[2]}`
  const expected = Buffer.from(createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex'), 'hex')
  const actual = Buffer.from(parts[3], 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? parts[1] : null
}

function requireStudent(req, res, next) {
  const studentId = verifyStudentToken(req.headers['x-student-token'])
  if (!studentId) return res.status(401).json({ error: 'Student session expired. Please sign in again.' })
  req.studentId = studentId
  next()
}

function safeEqual(a, b) {
  const digest = (value) => createHash('sha256').update(String(value)).digest()
  return timingSafeEqual(digest(a), digest(b))
}

app.post('/api/admin/login', adminLoginLimit, (req, res) => {
  const { password } = req.body
  if (typeof password !== 'string' || !password || !safeEqual(password, ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Incorrect password.' })
  }
  res.json({ token: generateAdminToken() })
})

app.post('/api/admin/logout', (_req, res) => {
  res.json({ ok: true })
})

// ─── Helpers ──────────────────────────────────────────────────────────────────

function generateCode() {
  return String(randomInt(100000, 1000000))
}

function publicTest(test) {
  return {
    ...test,
    questions: Array.isArray(test.questions)
      ? test.questions.map(({ correctIndex: _correctIndex, ...question }) => ({
          ...question,
          correctIndex: -1,
          testCases: Array.isArray(question.testCases)
            ? question.testCases.map((tc) =>
                tc.isHidden ? { isHidden: true, input: 'Hidden Test Case', expectedOutput: 'Hidden Expected Output' } : tc
              )
            : undefined,
        }))
      : [],
  }
}

// What anyone holding the link may see. Questions stay private until the
// student has a live attempt (they get the paper from /attempts), and are
// only published here for review after the window has closed.
function testForLink(test) {
  if (Date.now() > new Date(test.scheduledEnd).getTime()) return publicTest(test)
  const { questions, ...meta } = test
  return {
    ...meta,
    questions: [],
    questionCount: Array.isArray(questions) ? questions.length : 0,
    totalMarks: Array.isArray(questions) ? questions.reduce((sum, q) => sum + (q.marks ?? 1), 0) : 0,
  }
}

function attemptWithPaper(attempt, test) {
  return attempt ? { ...attempt, paper: publicTest(test) } : null
}

function studentSubmission(data, submission) {
  const test = data.tests.find((item) => item.id === submission.testId)
  if (test && Date.now() < new Date(test.scheduledEnd).getTime()) {
    const { correctAnswers: _correctAnswers, ...safe } = submission
    return safe
  }
  return submission
}

function validatedTest(input) {
  const title = sanitizeString(input?.title, 200)
  const code = sanitizeString(input?.code, 50)
  const description = sanitizeString(input?.description, 2000)
  const timeLimitMinutes = Number(input?.timeLimitMinutes)
  const scheduledStart = new Date(input?.scheduledStart)
  const scheduledEnd = new Date(input?.scheduledEnd)
  if (!title || !code) throw new Error('Test title and code are required.')
  if (!Number.isFinite(timeLimitMinutes) || timeLimitMinutes < 1 || timeLimitMinutes > 480) {
    throw new Error('Time limit must be between 1 and 480 minutes.')
  }
  if (Number.isNaN(scheduledStart.getTime()) || Number.isNaN(scheduledEnd.getTime()) || scheduledStart >= scheduledEnd) {
    throw new Error('A valid schedule with an end after the start is required.')
  }
  if (!Array.isArray(input?.questions) || input.questions.length < 1 || input.questions.length > 500) {
    throw new Error('A test must contain between 1 and 500 questions.')
  }
  const questions = input.questions.map((question, index) => {
    const text = sanitizeString(question?.text, 4000)
    if (!text) throw new Error(`Question ${index + 1} requires text.`)
    const type = question?.type === 'coding' ? 'coding' : 'mcq'
    const marks = Number(question.marks ?? 1)
    if (!Number.isFinite(marks) || marks < 1 || marks > 100) {
      throw new Error(`Question ${index + 1} marks must be between 1 and 100.`)
    }
    const imageUrl = sanitizeString(question?.imageUrl, 2 * 1024 * 1024)
    
    if (type === 'mcq') {
      const options = Array.isArray(question?.options)
        ? question.options.map((option) => sanitizeString(option, 2000))
        : []
      if (options.length !== 4 || options.some((option) => !option)) {
        throw new Error(`Question ${index + 1} requires four non-empty options.`)
      }
      if (!Number.isInteger(question.correctIndex) || question.correctIndex < 0 || question.correctIndex > 3) {
        throw new Error(`Question ${index + 1} has an invalid correct answer.`)
      }
      const optionImages = Array.isArray(question?.optionImages)
        ? question.optionImages.map((img) => sanitizeString(img, 2 * 1024 * 1024))
        : ['', '', '', '']
      return {
        id: sanitizeString(question.id, 100) || generateId('question'),
        type,
        text,
        imageUrl,
        options,
        optionImages,
        correctIndex: question.correctIndex,
        marks,
      }
    } else {
      // Coding
      const requested = Array.isArray(question?.allowedLanguages) ? question.allowedLanguages : []
      const normalized = [...new Set(requested.map(normalizeLanguage).filter(Boolean))]
      const allowedLanguages = normalized.length ? normalized : ['python', 'javascript']
      const starterCode = {}
      if (question?.starterCode && typeof question.starterCode === 'object') {
        for (const [lang, source] of Object.entries(question.starterCode)) {
          const key = normalizeLanguage(lang)
          if (key && typeof source === 'string') starterCode[key] = source.slice(0, 20000)
        }
      }
      if (!Array.isArray(question?.testCases) || question.testCases.length > 50) {
        throw new Error(`Question ${index + 1} must have between 0 and 50 test cases.`)
      }
      const testCases = question.testCases.map((tc) => ({
        input: String(tc?.input ?? '').slice(0, 100000),
        expectedOutput: String(tc?.expectedOutput ?? '').slice(0, 100000),
        isHidden: Boolean(tc?.isHidden),
      }))
      return {
        id: sanitizeString(question.id, 100) || generateId('question'),
        type,
        text,
        imageUrl,
        marks,
        allowedLanguages,
        starterCode,
        testCases,
      }
    }
  })
  const passMark = Number(input.passMark ?? 50)
  if (!Number.isFinite(passMark) || passMark < 0 || passMark > 100) {
    throw new Error('Pass mark must be between 0 and 100 percent.')
  }
  const allowMultipleAttempts = Boolean(input.allowMultipleAttempts)
  const enableAIProctoring = input.enableAIProctoring !== undefined ? Boolean(input.enableAIProctoring) : true
  return {
    id: sanitizeString(input.id, 100) || generateId('test'),
    title,
    code,
    description,
    timeLimitMinutes,
    scheduledStart: scheduledStart.toISOString(),
    scheduledEnd: scheduledEnd.toISOString(),
    questions,
    passMark,
    allowMultipleAttempts,
    enableAIProctoring,
  }
}

function findStudent(data, registrationNumber, email) {
  const reg = registrationNumber.trim().toLowerCase()
  const em = email.trim().toLowerCase()
  return data.students.find(
    (s) => s.registrationNumber.toLowerCase() === reg && s.email.toLowerCase() === em
  )
}

// ─── Tests ────────────────────────────────────────────────────────────────────

app.get('/api/tests/:id', async (req, res) => {
  const data = await readData()
  const test = data.tests.find((t) => t.id === req.params.id || t.code === req.params.id)
  if (!test) return res.status(404).json({ error: 'Test not found' })
  // Never expose questions before the attempt starts, or the answer key at all.
  res.json(testForLink(test))
})

app.get('/api/tests', requireAdmin, async (_req, res) => {
  const data = await readData()
  res.json(data.tests)
})

app.post('/api/tests', requireAdmin, serializeMutation(async (req, res) => {
  const data = await readData()
  let test
  try {
    test = validatedTest(req.body)
  } catch (error) {
    return res.status(400).json({ error: error.message })
  }
  const duplicateCode = data.tests.some(
    (item) => item.id !== test.id && item.code.toLowerCase() === test.code.toLowerCase()
  )
  if (duplicateCode) return res.status(409).json({ error: 'Test code is already in use.' })
  const idx = data.tests.findIndex((t) => t.id === test.id)
  if (idx >= 0) data.tests[idx] = test
  else data.tests.push(test)
  await writeData(data)
  res.json(test)
}))

app.delete('/api/tests/:id', requireAdmin, serializeMutation(async (req, res) => {
  const data = await readData()
  data.tests = data.tests.filter((t) => t.id !== req.params.id)
  data.attempts = data.attempts.filter((attempt) => attempt.testId !== req.params.id)
  await writeData(data)
  res.json({ ok: true })
}))

// ─── Exam Attempts ────────────────────────────────────────────────────────────

function sanitizeAnswers(answers, test) {
  if (!Array.isArray(answers) || answers.length !== test.questions.length) return null
  return answers.map((answer, index) => {
    if (answer === null) return null
    const question = test.questions[index]
    if (question?.type === 'coding') {
      if (typeof answer === 'object' && answer !== null && typeof answer.code === 'string' && typeof answer.language === 'string') {
        return {
          code: answer.code.slice(0, 100000),
          language: normalizeLanguage(answer.language) || sanitizeString(answer.language, 50),
        }
      }
      return null
    }
    const options = question?.options
    return Number.isInteger(answer) && Array.isArray(options) && answer >= 0 && answer < options.length
      ? answer
      : null
  })
}

function sanitizeProctorEvents(events) {
  return Array.isArray(events)
    ? events.slice(-1000).map((event) => ({
        timestamp: sanitizeString(event?.timestamp, 50),
        message: sanitizeString(event?.message, 500),
      })).filter((event) => event.timestamp && event.message)
    : []
}

// Proctor log is append-only from the client's point of view. Previously the
// client's array replaced the server's, so a student could wipe their own
// flags by sending `proctorEvents: []`.
const MAX_PROCTOR_EVENTS = 2000
function mergeProctorEvents(existing, incoming) {
  const merged = Array.isArray(existing) ? [...existing] : []
  const seen = new Set(merged.map((event) => `${event.timestamp}|${event.message}`))
  for (const event of sanitizeProctorEvents(incoming)) {
    if (merged.length >= MAX_PROCTOR_EVENTS) break
    const key = `${event.timestamp}|${event.message}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(event)
    }
  }
  return merged
}

function findActiveAttempt(data, testId, studentId) {
  return data.attempts.find(
    (item) => item.testId === testId && item.studentId === studentId && item.status === 'active'
  )
}

app.get('/api/attempts/:testId', requireStudent, async (req, res) => {
  const data = await readData()
  const attempt = findActiveAttempt(data, req.params.testId, req.studentId)
  const test = attempt && data.tests.find((item) => item.id === attempt.testId)
  res.json(test ? attemptWithPaper(attempt, test) : null)
})

app.post('/api/attempts/start', requireStudent, serializeMutation(async (req, res) => {
  const data = await readData()
  if (req.body.monitoringConsent !== true) {
    return res.status(400).json({ error: 'Monitoring consent is required before starting the exam.' })
  }
  const test = data.tests.find((item) => item.id === req.body.testId || item.code === req.body.testId)
  if (!test) return res.status(404).json({ error: 'Test not found.' })
  const now = new Date()
  if (now < new Date(test.scheduledStart) || now > new Date(test.scheduledEnd)) {
    return res.status(403).json({ error: 'This test is not currently within its scheduled window.' })
  }
  if (!test.allowMultipleAttempts && data.submissions.some((item) => item.testId === test.id && item.studentId === req.studentId)) {
    return res.status(409).json({ error: 'You have already attempted this test.' })
  }
  const existing = data.attempts.find(
    (item) => item.testId === test.id && item.studentId === req.studentId && item.status === 'active'
  )
  if (existing) return res.json(attemptWithPaper(existing, test))

  const startedAt = now.toISOString()
  const attempt = {
    id: generateId('attempt'),
    testId: test.id,
    studentId: req.studentId,
    startedAt,
    expiresAt: new Date(now.getTime() + (test.timeLimitMinutes + (data.students.find(
      (student) => student.id === req.studentId
    )?.extraTimeMinutes ?? 0)) * 60_000).toISOString(),
    answers: test.questions.map(() => null),
    flaggedQuestions: [],
    currentIndex: 0,
    proctorEvents: [],
    lastSavedAt: startedAt,
    monitoringConsentedAt: startedAt,
    status: 'active',
  }
  data.attempts.push(attempt)
  await writeData(data)
  res.status(201).json(attemptWithPaper(attempt, test))
}))

app.patch('/api/attempts/:id', requireStudent, serializeMutation(async (req, res) => {
  const data = await readData()
  const attempt = data.attempts.find((item) => item.id === req.params.id)
  if (!attempt) return res.status(404).json({ error: 'Exam attempt not found.' })
  if (attempt.studentId !== req.studentId) return res.status(403).json({ error: 'Student identity mismatch.' })
  if (attempt.status !== 'active') return res.status(409).json({ error: 'This exam attempt is already closed.' })
  if (Date.now() > new Date(attempt.expiresAt).getTime()) {
    return res.status(409).json({ error: 'The exam time has expired. Submit the last saved answers.' })
  }
  const test = data.tests.find((item) => item.id === attempt.testId)
  if (!test) return res.status(404).json({ error: 'Test not found.' })
  const answers = sanitizeAnswers(req.body.answers, test)
  if (!answers) return res.status(400).json({ error: 'Answers do not match this test.' })

  attempt.answers = answers
  attempt.flaggedQuestions = Array.isArray(req.body.flaggedQuestions)
    ? [...new Set(req.body.flaggedQuestions.filter(
        (index) => Number.isInteger(index) && index >= 0 && index < test.questions.length
      ))]
    : attempt.flaggedQuestions
  attempt.currentIndex = Number.isInteger(req.body.currentIndex)
    ? Math.max(0, Math.min(req.body.currentIndex, test.questions.length - 1))
    : attempt.currentIndex
  attempt.proctorEvents = mergeProctorEvents(attempt.proctorEvents, req.body.proctorEvents)
  attempt.lastSavedAt = new Date().toISOString()
  await writeData(data)
  res.json(attempt)
}))

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function sendHttpError(res, next, error) {
  if (error instanceof HttpError) return res.status(error.status).json({ error: error.message })
  return next(error)
}

function questionAllows(question, lang) {
  const allowed = (question.allowedLanguages?.length ? question.allowedLanguages : ['python', 'javascript'])
    .map(normalizeLanguage)
  return allowed.includes(lang)
}

// ─── Code execution (students, during their own live attempt only) ───────────

app.post('/api/execute', requireStudent, executeLimit, async (req, res, next) => {
  try {
    const { language, code, stdin, testId, questionId } = req.body
    if (typeof code !== 'string' || !code.trim()) throw new HttpError(400, 'Code is required.')
    if (code.length > 100000) throw new HttpError(413, 'Code is too large.')
    const lang = normalizeLanguage(language)
    if (!lang) throw new HttpError(400, `Unsupported language: ${language}`)
    if (runnerMode() === 'disabled') {
      throw new HttpError(503, 'Code execution is not configured on this server. Ask your instructor.')
    }

    const data = await readData()
    const test = data.tests.find((t) => t.id === testId || t.code === testId)
    if (!test) throw new HttpError(404, 'Test not found.')
    // Without this, anyone with a student account could run code on any test at any
    // time, and probe hidden test cases before the exam even opened.
    const attempt = findActiveAttempt(data, test.id, req.studentId)
    if (!attempt || Date.now() > new Date(attempt.expiresAt).getTime()) {
      throw new HttpError(403, 'Code can only be run during your active attempt.')
    }

    if (questionId) {
      const question = test.questions.find((q) => q.id === questionId && q.type === 'coding')
      if (!question) throw new HttpError(404, 'Question not found.')
      if (!questionAllows(question, lang)) throw new HttpError(400, `${lang} is not allowed for this question.`)
      const testCases = question.testCases || []
      const results = await runTestCases(lang, code, testCases)
      const hidden = results.filter((r) => r.isHidden)
      const passedHidden = hidden.filter((r) => r.passed).length
      const totalPassed = results.filter((r) => r.passed).length
      const maxMarks = question.marks ?? 1
      const earned = testCases.length ? (totalPassed / testCases.length) * maxMarks : 0
      return res.json({
        publicResults: results.filter((r) => !r.isHidden).map((r) => ({ passed: r.passed, output: r.output })),
        hiddenStats: { passed: passedHidden, total: hidden.length, allPassed: passedHidden === hidden.length },
        earnedMarks: Math.round(earned * 100) / 100,
        maxMarks,
      })
    }

    const result = await runCode(lang, code, String(stdin ?? '').slice(0, 100000))
    res.json({ run: { stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr } })
  } catch (error) {
    if (!(error instanceof HttpError)) return res.status(502).json({ error: `Code execution failed: ${error.message}` })
    sendHttpError(res, next, error)
  }
})

// ─── Grading & submission ─────────────────────────────────────────────────────

async function gradeAnswers(test, answers) {
  return Promise.all(
    test.questions.map(async (question, index) => {
      const answer = answers[index]
      const marks = question.marks ?? 1
      if (question.type === 'coding') {
        const lang = normalizeLanguage(answer?.language)
        const testCases = question.testCases || []
        if (!answer || !lang || !questionAllows(question, lang) || !answer.code.trim() || !testCases.length) return 0
        const results = await runTestCases(lang, answer.code, testCases)
        const passed = results.filter((r) => r.passed).length
        return Math.round((passed / testCases.length) * marks * 100) / 100
      }
      return answer === question.correctIndex ? marks : 0
    })
  )
}

// Grades OUTSIDE the store lock (coding questions can take many seconds) and
// then commits under the lock after re-checking state. Before, grading ran
// inside the global lock, so one coding submission froze autosave and
// submissions for every other student on the server.
// `body` is null for server-side auto-finalization of expired attempts.
async function finalizeAttempt(attemptId, studentId, body) {
  const snapshot = await readData()
  const attempt = snapshot.attempts.find((item) => item.id === attemptId)
  if (!attempt || (studentId && attempt.studentId !== studentId) || (body?.testId && body.testId !== attempt.testId)) {
    throw new HttpError(400, 'A valid server-issued exam attempt is required.')
  }
  if (attempt.status !== 'active') throw new HttpError(409, 'This exam attempt is already closed.')
  const test = snapshot.tests.find((item) => item.id === attempt.testId)
  if (!test) throw new HttpError(404, 'Test not found.')
  const onTime = Boolean(body) && Date.now() <= new Date(attempt.expiresAt).getTime() + SUBMIT_GRACE_MS
  const answers = sanitizeAnswers(onTime ? body.answers : attempt.answers, test)
  if (!answers) throw new HttpError(400, 'Answers do not match this test.')

  const grades = await gradeAnswers(test, answers)

  return withLock(async () => {
    const data = await readData()
    const live = data.attempts.find((item) => item.id === attemptId)
    if (!live || live.status !== 'active') throw new HttpError(409, 'This exam attempt is already closed.')
    const student = data.students.find((item) => item.id === live.studentId)
    if (!student?.verified) throw new HttpError(401, 'Verified student account required.')
    if (!test.allowMultipleAttempts && data.submissions.some((s) => s.testId === test.id && s.studentId === student.id)) {
      throw new HttpError(409, 'You have already attempted this test.')
    }
    const now = new Date()
    let proctorEvents = mergeProctorEvents(live.proctorEvents, body?.proctorEvents)
    if (!body) {
      proctorEvents = mergeProctorEvents(proctorEvents, [{
        timestamp: now.toISOString(),
        message: 'AUTO-SUBMIT (server): time expired without a submission; graded from last autosave.',
      }])
    }
    const submission = {
      id: generateId('sub'),
      testId: test.id,
      testTitle: test.title,
      studentId: student.id,
      candidateName: student.fullName,
      registrationNumber: student.registrationNumber,
      email: student.email,
      answers,
      correctAnswers: test.questions.map((question) => question.correctIndex ?? null),
      questionScores: grades,
      score: Math.round(grades.reduce((a, b) => a + b, 0) * 100) / 100,
      totalQuestions: test.questions.length,
      totalMarks: test.questions.reduce((total, question) => total + (question.marks ?? 1), 0),
      durationSeconds: Math.max(0, Math.min(
        Math.floor((now.getTime() - new Date(live.startedAt).getTime()) / 1000),
        Math.floor((new Date(live.expiresAt).getTime() - new Date(live.startedAt).getTime()) / 1000)
      )),
      submittedAt: now.toISOString(),
      proctorEvents,
      autoSubmitted: !body,
      active: true,
    }
    data.submissions.push(submission)
    live.status = 'submitted'
    live.answers = answers
    live.proctorEvents = proctorEvents
    live.lastSavedAt = submission.submittedAt
    await writeData(data)
    return { data, submission }
  })
}

let sweeping = false
async function finalizeExpiredAttempts() {
  if (sweeping) return
  sweeping = true
  try {
    const data = await readData()
    const cutoff = Date.now() - AUTO_FINALIZE_AFTER_MS
    const expired = data.attempts.filter(
      (attempt) => attempt.status === 'active' && new Date(attempt.expiresAt).getTime() < cutoff
    )
    for (const attempt of expired) {
      try {
        await finalizeAttempt(attempt.id, null, null)
        console.log(`Auto-submitted expired attempt ${attempt.id}`)
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 409)) {
          console.error(`Auto-submit failed for ${attempt.id}:`, error.message)
        }
      }
    }
  } catch (error) {
    console.error('Expired-attempt sweep failed:', error.message)
  } finally {
    sweeping = false
  }
}

// ─── Submissions ──────────────────────────────────────────────────────────────

app.get('/api/submissions', requireAdmin, async (req, res) => {
  const data = await readData()
  const { testId, studentId } = req.query
  let subs = data.submissions
  if (testId) subs = subs.filter((s) => s.testId === testId)
  if (studentId) subs = subs.filter((s) => s.studentId === studentId)
  res.json(subs)
})

app.get('/api/submissions/student', requireStudent, async (req, res) => {
  const data = await readData()
  const { testId, studentId } = req.query
  if (!studentId) return res.status(400).json({ error: 'studentId required' })
  if (studentId !== req.studentId) return res.status(403).json({ error: 'Student identity mismatch.' })
  let subs = data.submissions.filter((s) => s.studentId === studentId)
  if (testId) subs = subs.filter((s) => s.testId === testId)
  res.json(subs.map((submission) => studentSubmission(data, submission)))
})

app.post('/api/submissions', requireStudent, async (req, res, next) => {
  try {
    if (req.body.studentId && req.body.studentId !== req.studentId) {
      throw new HttpError(403, 'Student identity mismatch.')
    }
    const { data, submission } = await finalizeAttempt(String(req.body.attemptId || ''), req.studentId, req.body)
    res.json(studentSubmission(data, submission))
  } catch (error) {
    sendHttpError(res, next, error)
  }
})

app.delete('/api/submissions/:id', requireAdmin, serializeMutation(async (req, res) => {
  const data = await readData()
  const exists = data.submissions.find((s) => s.id === req.params.id)
  if (!exists) return res.status(404).json({ error: 'Submission not found' })
  data.submissions = data.submissions.filter((s) => s.id !== req.params.id)
  await writeData(data)
  res.json({ ok: true })
}))

// ─── Students ─────────────────────────────────────────────────────────────────

app.get('/api/students', requireAdmin, async (_req, res) => {
  const data = await readData()
  const safe = data.students.map(({ id, fullName, registrationNumber, email, verified, createdAt, extraTimeMinutes }) => ({
    id, fullName, registrationNumber, email, verified, createdAt, extraTimeMinutes: extraTimeMinutes ?? 0,
  }))
  res.json(safe)
})

app.patch('/api/students/:id/accommodations', requireAdmin, serializeMutation(async (req, res) => {
  const data = await readData()
  const student = data.students.find((item) => item.id === req.params.id)
  if (!student) return res.status(404).json({ error: 'Student not found.' })
  const extraTimeMinutes = Number(req.body.extraTimeMinutes)
  if (!Number.isInteger(extraTimeMinutes) || extraTimeMinutes < 0 || extraTimeMinutes > 240) {
    return res.status(400).json({ error: 'Extra time must be a whole number from 0 to 240 minutes.' })
  }
  student.extraTimeMinutes = extraTimeMinutes
  await writeData(data)
  res.json({
    id: student.id,
    fullName: student.fullName,
    registrationNumber: student.registrationNumber,
    email: student.email,
    verified: student.verified,
    createdAt: student.createdAt,
    extraTimeMinutes,
  })
}))

app.delete('/api/students/:id', requireAdmin, serializeMutation(async (req, res) => {
  const data = await readData()
  const exists = data.students.find((s) => s.id === req.params.id)
  if (!exists) return res.status(404).json({ error: 'Student not found' })
  data.students = data.students.filter((s) => s.id !== req.params.id)
  data.attempts = data.attempts.filter((attempt) => attempt.studentId !== req.params.id)
  data.submissions = data.submissions.filter((s) => s.studentId !== req.params.id)
  data.pendingVerifications = data.pendingVerifications.filter((p) => p.studentId !== req.params.id)
  await writeData(data)
  res.json({ ok: true })
}))

// ─── Auth ─────────────────────────────────────────────────────────────────────
//
// One-time codes: stored hashed, expire in 15 minutes, max 5 wrong guesses per
// code, 30s cooldown between sends per email. Codes are only ever returned in
// the HTTP response outside production (dev convenience); in production the
// server refuses to send codes at all if SMTP is not configured, instead of
// silently showing every code to whoever asks.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function hashCode(code) {
  return createHmac('sha256', TOKEN_SECRET).update(`otp:${code}`).digest('hex')
}

function ensureEmailAvailable() {
  if (IS_PRODUCTION && !emailConfigured()) {
    throw new HttpError(503, 'Email delivery is not configured. Please contact your instructor.')
  }
}

// Must be called inside withLock.
function issueCode(data, student, extra = {}) {
  const email = student.email.toLowerCase()
  const previous = data.pendingVerifications.find((p) => p.email === email)
  if (previous?.createdAt && Date.now() - new Date(previous.createdAt).getTime() < OTP_RESEND_COOLDOWN_MS) {
    throw new HttpError(429, 'A code was just sent. Please wait 30 seconds before requesting another.')
  }
  const code = generateCode()
  data.pendingVerifications = data.pendingVerifications.filter((p) => p.email !== email)
  data.pendingVerifications.push({
    email,
    codeHash: hashCode(code),
    expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    createdAt: new Date().toISOString(),
    attempts: 0,
    studentId: student.id,
    ...extra,
  })
  return code
}

async function deliverCode(email, code) {
  try {
    const result = await sendVerificationEmail(email, code)
    return IS_PRODUCTION ? { sent: result.sent } : result
  } catch (error) {
    console.error('Email send failed:', error.message)
    throw new HttpError(502, 'Could not send the verification email. Please try again shortly.')
  }
}

app.post('/api/auth/signup', authIpLimit, authEmailLimit, async (req, res, next) => {
  try {
    ensureEmailAvailable()
    const fullName = sanitizeString(req.body.fullName, 100)
    const reg = sanitizeString(req.body.registrationNumber, 50)
    const em = sanitizeString(req.body.email, 200).toLowerCase()
    if (!fullName || !reg || !em) {
      throw new HttpError(400, 'Full name, registration number, and email are required.')
    }
    if (!EMAIL_RE.test(em)) throw new HttpError(400, 'Please enter a valid email address.')

    const { student, code } = await withLock(async () => {
      const data = await readData()
      const regTaken = data.students.find((s) => s.registrationNumber.toLowerCase() === reg.toLowerCase())
      if (regTaken && regTaken.email.toLowerCase() !== em) {
        throw new HttpError(409, 'Registration number already in use.')
      }
      const emailTaken = data.students.find((s) => s.email.toLowerCase() === em)
      if (emailTaken && emailTaken.registrationNumber.toLowerCase() !== reg.toLowerCase()) {
        throw new HttpError(409, 'Email already registered with a different registration number.')
      }
      let student = findStudent(data, reg, em)
      let extra = {}
      if (!student) {
        student = {
          id: generateId('student'),
          fullName,
          registrationNumber: reg,
          email: em,
          verified: false,
          createdAt: new Date().toISOString(),
        }
        data.students.push(student)
      } else if (student.fullName !== fullName) {
        // Don't let an unverified caller rename an existing account; apply on verify.
        extra = { pendingFullName: fullName }
      }
      const code = issueCode(data, student, extra)
      await writeData(data)
      return { student, code }
    })

    const delivery = await deliverCode(em, code)
    res.json({
      message: delivery.sent
        ? 'Verification code sent to your email.'
        : 'SMTP not configured — use the code shown below (dev mode).',
      studentId: student.id,
      requiresVerification: !student.verified,
      devCode: delivery.devCode,
    })
  } catch (error) {
    sendHttpError(res, next, error)
  }
})

app.post('/api/auth/verify', authIpLimit, async (req, res, next) => {
  try {
    const em = sanitizeString(req.body.email, 200).toLowerCase()
    const code = sanitizeString(req.body.code, 10)
    if (!em || !code) throw new HttpError(400, 'Email and verification code are required.')

    const student = await withLock(async () => {
      const data = await readData()
      const pending = data.pendingVerifications.find((p) => p.email === em)
      if (!pending) throw new HttpError(400, 'No pending verification. Please request a new code.')
      if (new Date(pending.expiresAt) < new Date()) {
        throw new HttpError(400, 'Verification code expired. Request a new one.')
      }
      if ((pending.attempts ?? 0) >= OTP_MAX_ATTEMPTS) {
        throw new HttpError(429, 'Too many incorrect codes. Please request a new code.')
      }
      const expected = pending.codeHash ?? (pending.code ? hashCode(pending.code) : '')
      if (!safeEqual(hashCode(code), expected)) {
        pending.attempts = (pending.attempts ?? 0) + 1
        await writeData(data)
        const left = OTP_MAX_ATTEMPTS - pending.attempts
        throw new HttpError(400, left > 0
          ? `Invalid verification code. ${left} attempt${left === 1 ? '' : 's'} left.`
          : 'Too many incorrect codes. Please request a new code.')
      }
      const student = data.students.find((s) => s.id === pending.studentId)
      if (!student) throw new HttpError(404, 'Student not found.')
      student.verified = true
      if (pending.pendingFullName) student.fullName = pending.pendingFullName
      data.pendingVerifications = data.pendingVerifications.filter((p) => p.email !== em)
      await writeData(data)
      return student
    })

    res.json({
      student: {
        id: student.id,
        fullName: student.fullName,
        registrationNumber: student.registrationNumber,
        email: student.email,
        verified: true,
        sessionToken: generateStudentToken(student.id),
      },
    })
  } catch (error) {
    sendHttpError(res, next, error)
  }
})

// Shared by /resend and /login (both just send a fresh code to a known account).
function sendCodeToExisting(messages) {
  return async (req, res, next) => {
    try {
      ensureEmailAvailable()
      const reg = sanitizeString(req.body.registrationNumber, 50)
      const em = sanitizeString(req.body.email, 200)
      const { student, code } = await withLock(async () => {
        const data = await readData()
        const student = reg && em ? findStudent(data, reg, em) : null
        if (!student) throw new HttpError(404, 'Account not found. Please sign up first.')
        const code = issueCode(data, student)
        await writeData(data)
        return { student, code }
      })
      const delivery = await deliverCode(student.email.toLowerCase(), code)
      res.json({ requiresVerification: true, message: messages(student, delivery), devCode: delivery.devCode })
    } catch (error) {
      sendHttpError(res, next, error)
    }
  }
}

app.post('/api/auth/resend', authIpLimit, authEmailLimit, sendCodeToExisting(
  (_student, delivery) => (delivery.sent ? 'New code sent.' : 'SMTP not configured — dev code below.')
))

app.post('/api/auth/login', authIpLimit, authEmailLimit, sendCodeToExisting(
  (student) => (student.verified
    ? 'A sign-in code has been sent to your email.'
    : 'Email not verified. A verification code has been sent.')
))

app.use((error, _req, res, _next) => {
  console.error('Request failed:', error.message)
  if (error.message?.startsWith('CORS:')) {
    return res.status(403).json({ error: 'Origin not allowed.' })
  }
  res.status(500).json({ error: 'Internal server error.' })
})

// ─── Start ────────────────────────────────────────────────────────────────────

async function start() {
  if (IS_PRODUCTION) {
    if (ADMIN_PASSWORD === 'admin1234' || ADMIN_PASSWORD.length < 12) {
      throw new Error('ADMIN_PASSWORD must be changed (12+ characters) before starting in production.')
    }
    if (!process.env.TOKEN_SECRET || process.env.TOKEN_SECRET.length < 32) {
      throw new Error('TOKEN_SECRET (32+ random characters) is required in production.')
    }
  }
  const mongoConnected = await connectDB()
  if (IS_PRODUCTION && !mongoConnected && process.env.DATA_STORE !== 'local') {
    throw new Error('MongoDB connection failed in production; refusing to fall back to a local JSON file.')
  }
  const sweepEvery = Number(process.env.SWEEP_INTERVAL_MS || 60_000)
  setInterval(finalizeExpiredAttempts, sweepEvery).unref()
  app.listen(PORT, () => {
    console.log(`AcademyFlow API running on http://localhost:${PORT}`)
    console.log(`Admin password: ${ADMIN_PASSWORD === 'admin1234' ? '⚠️  Using default! Set ADMIN_PASSWORD in .env' : '✓ Custom password set'}`)
    console.log(`Storage: ${mongoConnected ? '✓ MongoDB connected' : '⚠️  Using local data.json'}`)
    console.log(`Code runner: ${runnerMode()}${runnerMode() === 'disabled' ? ' (set PISTON_URL to enable coding questions)' : ''}`)
  })
}

start().catch((error) => {
  console.error('AcademyFlow API failed to start:', error.message)
  process.exitCode = 1
})
