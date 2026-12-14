import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import helmet from 'helmet'
import { createHash, createHmac, randomInt, timingSafeEqual } from 'crypto'
import { connectStore, db, generateId, isDuplicateKey } from './store.mjs'
import { emailConfigured, sendVerificationEmail } from './email.mjs'
import { normalizeLanguage, runnerMode, runTestCases, runCode } from './runner.mjs'

dotenv.config()

// ─── Configuration ────────────────────────────────────────────────────────────

const app = express()
const PORT = process.env.API_PORT || process.env.PORT || 3001
const IS_PRODUCTION = process.env.NODE_ENV === 'production'
const TOKEN_SECRET = process.env.TOKEN_SECRET || 'academyflow-dev-only-token-secret'
// Number of reverse proxies in front of the API (Netlify proxy + Render = 2),
// so req.ip is the real student, not the proxy. Rate limits depend on this.
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS ?? (IS_PRODUCTION ? 2 : 0))
const INSTRUCTOR_SIGNUP = process.env.INSTRUCTOR_SIGNUP === 'closed' ? 'closed' : 'open'

const STUDENT_SESSION_MS = 12 * 60 * 60 * 1000
const INSTRUCTOR_SESSION_MS = 7 * 24 * 60 * 60 * 1000
const OTP_TTL_MS = 15 * 60 * 1000
const OTP_MAX_ATTEMPTS = 5
const OTP_RESEND_COOLDOWN_MS = 30_000
const SUBMIT_GRACE_MS = 5_000
const AUTO_FINALIZE_AFTER_MS = 30_000
const GRADING_STALE_MS = 5 * 60_000
const LOCKOUT_MS = Number(process.env.LOCKOUT_MS || 3 * 60_000)
const MAX_INFRACTIONS = 3
const MAX_PROCTOR_EVENTS = 2000
const MAX_ASSET_BYTES = 5 * 1024 * 1024

const STUDENT_COOKIE = 'af_student'
const INSTRUCTOR_COOKIE = 'af_instructor'

if (TRUST_PROXY_HOPS > 0) app.set('trust proxy', TRUST_PROXY_HOPS)

const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:4173',
  ...(process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',').map((origin) => origin.trim()) : []),
]

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    this.extra = extra
  }
}

const iso = (ms) => new Date(ms).toISOString()

// ─── Middleware ───────────────────────────────────────────────────────────────

app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } }))
app.use(
  cors({
    // Unknown origins get no CORS headers (so browsers block cross-site reads and
    // preflighted writes) but are not rejected outright: same-site requests that
    // arrive through the Netlify /api proxy carry the site's own Origin.
    origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.includes(origin)),
    credentials: true,
  })
)

// CSRF defence for cookie sessions: every state-changing request must carry a
// custom header. Browsers can't add one cross-site without a CORS preflight,
// and the preflight is refused for origins not in ALLOWED_ORIGINS.
app.use('/api', (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  if (req.get('x-academyflow') !== '1') return next(new HttpError(403, 'Missing request header.'))
  next()
})

app.use('/api/assets', express.json({ limit: '8mb' }))
app.use(express.json({ limit: '2mb' }))

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'academyflow-api' })
})

// ─── Rate limiting (per instance) ─────────────────────────────────────────────

const rateLimitMap = new Map()
let rateLimitRequests = 0

function hitLimit(bucket, limit, windowMs) {
  const now = Date.now()
  if (++rateLimitRequests % 500 === 0) {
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
const executeLimit = rateLimit({ name: 'execute', limit: 20, key: (req) => req.studentId || req.ip })
const uploadLimit = rateLimit({ name: 'upload', limit: 60, key: (req) => req.instructorId || req.ip })

// ─── Sessions (signed tokens in httpOnly cookies) ─────────────────────────────

function sign(payload) {
  return createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex')
}

function safeEqual(a, b) {
  const digest = (value) => createHash('sha256').update(String(value)).digest()
  return timingSafeEqual(digest(a), digest(b))
}

function issueToken(kind, subjectId, ttlMs) {
  const payload = `${kind}.${subjectId}.${Date.now() + ttlMs}`
  return `${payload}.${sign(payload)}`
}

function verifyToken(token, kind) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== kind) return null
  const [, subjectId, expires, signature] = parts
  if (!(Number(expires) > Date.now())) return null
  return safeEqual(signature, sign(`${kind}.${subjectId}.${expires}`)) ? subjectId : null
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim())
      } catch {
        return null
      }
    }
  }
  return null
}

function setCookie(res, name, value, maxAgeMs) {
  res.append(
    'Set-Cookie',
    `${name}=${encodeURIComponent(value)}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${IS_PRODUCTION ? '; Secure' : ''}`
  )
}

function clearCookie(res, name) {
  res.append('Set-Cookie', `${name}=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0${IS_PRODUCTION ? '; Secure' : ''}`)
}

function requireStudent(req, _res, next) {
  const studentId = verifyToken(readCookie(req, STUDENT_COOKIE), 'stu')
  if (!studentId) return next(new HttpError(401, 'Student session expired. Please sign in again.'))
  req.studentId = studentId
  next()
}

function requireInstructor(req, _res, next) {
  const instructorId = verifyToken(readCookie(req, INSTRUCTOR_COOKIE), 'ins')
  if (!instructorId) return next(new HttpError(401, 'Please sign in to the Creator Studio.'))
  req.instructorId = instructorId
  next()
}

// ─── Validation helpers ───────────────────────────────────────────────────────

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/=]+)$/
const IMAGE_REF_RE = /^(\/api\/assets\/[\w-]+|https:\/\/[^\s"'<>]+)$/

function sanitizeString(val, maxLen = 512) {
  if (typeof val !== 'string') return ''
  return val.trim().slice(0, maxLen)
}

function sanitizeEmail(val) {
  return sanitizeString(val, 200).toLowerCase()
}

function sanitizeImage(val) {
  const value = sanitizeString(val, 8 * 1024 * 1024)
  return IMAGE_DATA_URL_RE.test(value) || IMAGE_REF_RE.test(value) ? value : ''
}

function generateCode() {
  return String(randomInt(100000, 1000000))
}

function shuffled(items) {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1)
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

function validatedTest(input) {
  const title = sanitizeString(input?.title, 200)
  const code = sanitizeString(input?.code, 50)
  const description = sanitizeString(input?.description, 2000)
  const timeLimitMinutes = Number(input?.timeLimitMinutes)
  const scheduledStart = new Date(input?.scheduledStart)
  const scheduledEnd = new Date(input?.scheduledEnd)
  if (!title || !code) throw new HttpError(400, 'Test title and code are required.')
  if (!/^[\w-]+$/.test(code)) throw new HttpError(400, 'Test code may only contain letters, numbers, - and _.')
  if (!Number.isFinite(timeLimitMinutes) || timeLimitMinutes < 1 || timeLimitMinutes > 480) {
    throw new HttpError(400, 'Time limit must be between 1 and 480 minutes.')
  }
  if (Number.isNaN(scheduledStart.getTime()) || Number.isNaN(scheduledEnd.getTime()) || scheduledStart >= scheduledEnd) {
    throw new HttpError(400, 'A valid schedule with an end after the start is required.')
  }
  if (!Array.isArray(input?.questions) || input.questions.length < 1 || input.questions.length > 500) {
    throw new HttpError(400, 'A test must contain between 1 and 500 questions.')
  }
  const questions = input.questions.map((question, index) => {
    const text = sanitizeString(question?.text, 4000)
    if (!text) throw new HttpError(400, `Question ${index + 1} requires text.`)
    const type = question?.type === 'coding' ? 'coding' : 'mcq'
    const marks = Number(question.marks ?? 1)
    if (!Number.isFinite(marks) || marks < 1 || marks > 100) {
      throw new HttpError(400, `Question ${index + 1} marks must be between 1 and 100.`)
    }
    const id = sanitizeString(question.id, 100) || generateId('question')
    const imageUrl = sanitizeImage(question?.imageUrl)

    if (type === 'mcq') {
      const options = Array.isArray(question?.options) ? question.options.map((option) => sanitizeString(option, 2000)) : []
      if (options.length !== 4 || options.some((option) => !option)) {
        throw new HttpError(400, `Question ${index + 1} requires four non-empty options.`)
      }
      if (!Number.isInteger(question.correctIndex) || question.correctIndex < 0 || question.correctIndex > 3) {
        throw new HttpError(400, `Question ${index + 1} has an invalid correct answer.`)
      }
      const optionImages = [0, 1, 2, 3].map((i) => sanitizeImage(question?.optionImages?.[i]))
      return { id, type, text, imageUrl, options, optionImages, correctIndex: question.correctIndex, marks }
    }

    const requested = Array.isArray(question?.allowedLanguages) ? question.allowedLanguages : []
    const normalized = [...new Set(requested.map(normalizeLanguage).filter(Boolean))]
    const starterCode = {}
    if (question?.starterCode && typeof question.starterCode === 'object') {
      for (const [lang, source] of Object.entries(question.starterCode)) {
        const key = normalizeLanguage(lang)
        if (key && typeof source === 'string') starterCode[key] = source.slice(0, 20000)
      }
    }
    if (!Array.isArray(question?.testCases) || question.testCases.length > 50) {
      throw new HttpError(400, `Question ${index + 1} must have between 0 and 50 test cases.`)
    }
    const testCases = question.testCases.map((tc) => ({
      input: String(tc?.input ?? '').slice(0, 100000),
      expectedOutput: String(tc?.expectedOutput ?? '').slice(0, 100000),
      isHidden: Boolean(tc?.isHidden),
    }))
    return {
      id, type, text, imageUrl, marks,
      allowedLanguages: normalized.length ? normalized : ['python', 'javascript'],
      starterCode,
      testCases,
    }
  })
  if (new Set(questions.map((q) => q.id)).size !== questions.length) {
    throw new HttpError(400, 'Question ids must be unique.')
  }
  const passMark = Number(input.passMark ?? 50)
  if (!Number.isFinite(passMark) || passMark < 0 || passMark > 100) {
    throw new HttpError(400, 'Pass mark must be between 0 and 100 percent.')
  }
  let questionsPerAttempt = null
  if (input.questionsPerAttempt !== undefined && input.questionsPerAttempt !== null && input.questionsPerAttempt !== '') {
    questionsPerAttempt = Number(input.questionsPerAttempt)
    if (!Number.isInteger(questionsPerAttempt) || questionsPerAttempt < 1 || questionsPerAttempt > questions.length) {
      throw new HttpError(400, `Questions per attempt must be between 1 and ${questions.length}.`)
    }
    if (questionsPerAttempt === questions.length) questionsPerAttempt = null
  }
  return {
    id: sanitizeString(input.id, 100) || generateId('test'),
    title,
    code,
    codeLower: code.toLowerCase(),
    description,
    timeLimitMinutes,
    scheduledStart: scheduledStart.toISOString(),
    scheduledEnd: scheduledEnd.toISOString(),
    questions,
    passMark,
    allowMultipleAttempts: Boolean(input.allowMultipleAttempts),
    enableAIProctoring: input.enableAIProctoring !== undefined ? Boolean(input.enableAIProctoring) : true,
    shuffleQuestions: Boolean(input.shuffleQuestions),
    shuffleOptions: Boolean(input.shuffleOptions),
    questionsPerAttempt,
  }
}

// ─── Images (assets) ──────────────────────────────────────────────────────────
//
// Images used to be stored inline as base64 inside tests, which made test
// documents huge. They now live in their own collection and tests reference
// them by URL.

async function storeImage(dataUrl, ownerId) {
  const match = IMAGE_DATA_URL_RE.exec(dataUrl)
  if (!match) throw new HttpError(400, 'Only PNG, JPEG, GIF or WebP images are supported.')
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.length > MAX_ASSET_BYTES) throw new HttpError(413, 'Images must be 5 MB or smaller.')
  const id = generateId('asset')
  await db.assets.insertOne({
    id,
    ownerId,
    mime: `image/${match[1] === 'jpg' ? 'jpeg' : match[1]}`,
    size: bytes.length,
    data: match[2],
    createdAt: new Date().toISOString(),
  })
  return `/api/assets/${id}`
}

async function externalizeImages(test, ownerId) {
  const convert = async (value) => (value?.startsWith('data:') ? storeImage(value, ownerId) : value)
  for (const question of test.questions) {
    question.imageUrl = await convert(question.imageUrl)
    if (question.optionImages) question.optionImages = await Promise.all(question.optionImages.map(convert))
  }
  return test
}

app.post('/api/assets', requireInstructor, uploadLimit, async (req, res) => {
  const url = await storeImage(String(req.body?.dataUrl || ''), req.instructorId)
  res.status(201).json({ url })
})

app.get('/api/assets/:id', async (req, res) => {
  const asset = await db.assets.findOne({ id: req.params.id })
  if (!asset) throw new HttpError(404, 'Image not found.')
  res.setHeader('Content-Type', asset.mime)
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  res.setHeader('Content-Security-Policy', "default-src 'none'")
  res.send(Buffer.from(asset.data, 'base64'))
})

// ─── Views of tests, papers and submissions ───────────────────────────────────

function stripInternal(test) {
  const { codeLower: _codeLower, ownerId: _ownerId, ...rest } = test
  return rest
}

function publicQuestion(question) {
  const { correctIndex: _correctIndex, ...rest } = question
  return {
    ...rest,
    correctIndex: -1,
    testCases: Array.isArray(question.testCases)
      ? question.testCases.map((tc) =>
          tc.isHidden ? { isHidden: true, input: 'Hidden Test Case', expectedOutput: 'Hidden Expected Output' } : tc
        )
      : undefined,
  }
}

function publicTest(test) {
  return { ...stripInternal(test), questions: (test.questions || []).map(publicQuestion) }
}

// What anyone holding the link may see. Questions stay private until the
// student has a live attempt, and are published only after the window closes.
function testForLink(test) {
  if (Date.now() > new Date(test.scheduledEnd).getTime()) return publicTest(test)
  const { questions, ...meta } = stripInternal(test)
  const perAttempt = test.questionsPerAttempt ?? questions.length
  return {
    ...meta,
    questions: [],
    questionCount: perAttempt,
    totalMarks: test.questionsPerAttempt ? null : questions.reduce((sum, q) => sum + (q.marks ?? 1), 0),
  }
}

function questionOrderOf(attempt, test) {
  return Array.isArray(attempt.questionOrder) ? attempt.questionOrder : test.questions.map((_, i) => i)
}

// The paper a student sees: their own question order and option order.
function buildPaper(test, attempt) {
  const optionOrders = attempt.optionOrders || {}
  return {
    ...publicTest({ ...test, questions: [] }),
    questions: questionOrderOf(attempt, test).map((canonicalIndex) => {
      const question = publicQuestion(test.questions[canonicalIndex])
      const order = optionOrders[canonicalIndex]
      if (question.type === 'coding' || !order) return question
      return {
        ...question,
        options: order.map((k) => question.options[k]),
        optionImages: order.map((k) => question.optionImages?.[k] ?? ''),
      }
    }),
  }
}

// Answers are stored in canonical (instructor) order so grading and review
// never have to know about shuffling. These convert to/from what the student saw.
function toDisplayAnswers(attempt, test) {
  const optionOrders = attempt.optionOrders || {}
  return questionOrderOf(attempt, test).map((canonicalIndex) => {
    const answer = attempt.answers?.[canonicalIndex] ?? null
    const order = optionOrders[canonicalIndex]
    return Number.isInteger(answer) && order ? order.indexOf(answer) : answer
  })
}

function toCanonicalAnswers(displayAnswers, attempt, test) {
  const order = questionOrderOf(attempt, test)
  if (!Array.isArray(displayAnswers) || displayAnswers.length !== order.length) return null
  const optionOrders = attempt.optionOrders || {}
  const canonical = test.questions.map(() => null)
  displayAnswers.forEach((answer, displayIndex) => {
    const canonicalIndex = order[displayIndex]
    const optionOrder = optionOrders[canonicalIndex]
    canonical[canonicalIndex] =
      Number.isInteger(answer) && optionOrder ? (optionOrder[answer] ?? null) : answer
  })
  return canonical
}

function attemptView(attempt, test) {
  if (!attempt) return null
  const { questionOrder: _qo, optionOrders: _oo, gradingStartedAt: _g, ...rest } = attempt
  return {
    ...rest,
    infractions: attempt.infractions ?? 0,
    lockoutUntil: attempt.lockoutUntil ?? null,
    answers: toDisplayAnswers(attempt, test),
    paper: buildPaper(test, attempt),
  }
}

function studentSubmissionView(submission, test) {
  if (test && Date.now() < new Date(test.scheduledEnd).getTime()) {
    const { correctAnswers: _correctAnswers, questionScores: _scores, ...safe } = submission
    return safe
  }
  return submission
}

function sanitizeAnswers(answers, test) {
  if (!Array.isArray(answers) || answers.length !== test.questions.length) return null
  return answers.map((answer, index) => {
    if (answer === null || answer === undefined) return null
    const question = test.questions[index]
    if (question?.type === 'coding') {
      if (typeof answer === 'object' && typeof answer.code === 'string' && typeof answer.language === 'string') {
        return {
          code: answer.code.slice(0, 100000),
          language: normalizeLanguage(answer.language) || sanitizeString(answer.language, 50),
        }
      }
      return null
    }
    const options = question?.options
    return Number.isInteger(answer) && Array.isArray(options) && answer >= 0 && answer < options.length ? answer : null
  })
}

function sanitizeProctorEvents(events) {
  return Array.isArray(events)
    ? events
        .slice(-MAX_PROCTOR_EVENTS)
        .map((event) => ({
          timestamp: sanitizeString(event?.timestamp, 50),
          message: sanitizeString(event?.message, 500),
        }))
        .filter((event) => event.timestamp && event.message)
    : []
}

// Proctor log is append-only: returns only events the server hasn't seen.
function newProctorEvents(existing, incoming) {
  const current = Array.isArray(existing) ? existing : []
  const seen = new Set(current.map((event) => `${event.timestamp}|${event.message}`))
  const fresh = []
  for (const event of sanitizeProctorEvents(incoming)) {
    if (current.length + fresh.length >= MAX_PROCTOR_EVENTS) break
    const key = `${event.timestamp}|${event.message}`
    if (!seen.has(key)) {
      seen.add(key)
      fresh.push(event)
    }
  }
  return fresh
}

async function findTestByIdOrCode(idOrCode) {
  const value = String(idOrCode || '')
  return (await db.tests.findOne({ id: value })) ?? (await db.tests.findOne({ codeLower: value.toLowerCase() }))
}

async function ownedTest(instructorId, testId) {
  const test = await db.tests.findOne({ id: String(testId || ''), ownerId: instructorId })
  if (!test) throw new HttpError(404, 'Test not found.')
  return test
}

async function ownedTestIds(instructorId) {
  return (await db.tests.find({ ownerId: instructorId }, { projection: { questions: 0 } })).map((test) => test.id)
}

// ─── One-time codes (students and instructors) ────────────────────────────────

function hashCode(key, code) {
  return createHmac('sha256', TOKEN_SECRET).update(`otp:${key}:${code}`).digest('hex')
}

function ensureEmailAvailable() {
  if (IS_PRODUCTION && !emailConfigured()) {
    throw new HttpError(503, 'Email delivery is not configured. Please contact support.')
  }
}

async function issueOtp(kind, email, extra = {}) {
  const key = `${kind}:${email}`
  const existing = await db.otps.findOne({ key })
  if (existing && Date.now() - Date.parse(existing.createdAt) < OTP_RESEND_COOLDOWN_MS) {
    throw new HttpError(429, 'A code was just sent. Please wait 30 seconds before requesting another.')
  }
  const code = generateCode()
  const now = Date.now()
  await db.otps.deleteOne({ key })
  try {
    await db.otps.insertOne({
      key,
      kind,
      email,
      codeHash: hashCode(key, code),
      attempts: 0,
      createdAt: iso(now),
      expiresAt: iso(now + OTP_TTL_MS),
      expireAt: new Date(now + OTP_TTL_MS),
      ...extra,
    })
  } catch (error) {
    if (isDuplicateKey(error)) throw new HttpError(429, 'A code was just sent. Please wait 30 seconds.')
    throw error
  }
  return code
}

// Every guess first reserves one of the 5 attempts atomically, so parallel
// guessing can't exceed the limit. A correct code is deleted so it can't be reused.
async function consumeOtp(kind, email, code) {
  const key = `${kind}:${email}`
  const reserved = await db.otps.findOneAndUpdate(
    { key, attempts: { $lt: OTP_MAX_ATTEMPTS }, expiresAt: { $gt: iso(Date.now()) } },
    { $inc: { attempts: 1 } }
  )
  if (!reserved) {
    const otp = await db.otps.findOne({ key })
    if (!otp) throw new HttpError(400, 'No pending code. Please request a new one.')
    if (otp.expiresAt <= iso(Date.now())) throw new HttpError(400, 'This code has expired. Please request a new one.')
    throw new HttpError(429, 'Too many incorrect codes. Please request a new one.')
  }
  if (!safeEqual(hashCode(key, code), reserved.codeHash)) {
    const left = OTP_MAX_ATTEMPTS - reserved.attempts
    throw new HttpError(400, left > 0
      ? `Invalid code. ${left} attempt${left === 1 ? '' : 's'} left.`
      : 'Too many incorrect codes. Please request a new one.')
  }
  const { deletedCount } = await db.otps.deleteOne({ key, codeHash: reserved.codeHash })
  if (!deletedCount) throw new HttpError(400, 'This code was already used. Please request a new one.')
  return reserved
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

function studentProfile(student) {
  return {
    id: student.id,
    fullName: student.fullName,
    registrationNumber: student.registrationNumber,
    email: student.email,
    verified: Boolean(student.verified),
  }
}

function instructorProfile(instructor) {
  return { id: instructor.id, email: instructor.email, name: instructor.name, createdAt: instructor.createdAt }
}

// ─── Student auth ─────────────────────────────────────────────────────────────

app.post('/api/auth/signup', authIpLimit, authEmailLimit, async (req, res) => {
  ensureEmailAvailable()
  const fullName = sanitizeString(req.body.fullName, 100)
  const registrationNumber = sanitizeString(req.body.registrationNumber, 50)
  const email = sanitizeEmail(req.body.email)
  if (!fullName || !registrationNumber || !email) {
    throw new HttpError(400, 'Full name, registration number, and email are required.')
  }
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Please enter a valid email address.')

  let student = await db.students.findOne({ email })
  if (student && student.registrationNumber.toLowerCase() !== registrationNumber.toLowerCase()) {
    throw new HttpError(409, 'This email is already registered with a different registration number.')
  }
  if (!student) {
    student = { id: generateId('student'), fullName, registrationNumber, email, verified: false, createdAt: iso(Date.now()) }
    try {
      await db.students.insertOne(student)
    } catch (error) {
      if (!isDuplicateKey(error)) throw error
      student = await db.students.findOne({ email })
    }
  }
  // Don't let an unverified caller rename an existing account; applied on verify.
  const extra = { studentId: student.id, ...(student.fullName !== fullName ? { pendingFullName: fullName } : {}) }
  const code = await issueOtp('student', email, extra)
  const delivery = await deliverCode(email, code)
  res.json({
    message: delivery.sent ? 'Verification code sent to your email.' : 'SMTP not configured — use the code shown below (dev mode).',
    studentId: student.id,
    requiresVerification: true,
    devCode: delivery.devCode,
  })
})

async function sendStudentCode(req, res, messageFor) {
  ensureEmailAvailable()
  const email = sanitizeEmail(req.body.email)
  const registrationNumber = sanitizeString(req.body.registrationNumber, 50)
  const student = email ? await db.students.findOne({ email }) : null
  if (!student || student.registrationNumber.toLowerCase() !== registrationNumber.toLowerCase()) {
    throw new HttpError(404, 'Account not found. Please sign up first.')
  }
  const code = await issueOtp('student', email, { studentId: student.id })
  const delivery = await deliverCode(email, code)
  res.json({ requiresVerification: true, message: messageFor(student, delivery), devCode: delivery.devCode })
}

app.post('/api/auth/login', authIpLimit, authEmailLimit, (req, res) =>
  sendStudentCode(req, res, (student) =>
    student.verified ? 'A sign-in code has been sent to your email.' : 'Email not verified. A verification code has been sent.'
  )
)

app.post('/api/auth/resend', authIpLimit, authEmailLimit, (req, res) =>
  sendStudentCode(req, res, (_student, delivery) => (delivery.sent ? 'New code sent.' : 'SMTP not configured — dev code below.'))
)

app.post('/api/auth/verify', authIpLimit, async (req, res) => {
  const email = sanitizeEmail(req.body.email)
  const code = sanitizeString(req.body.code, 10)
  if (!email || !code) throw new HttpError(400, 'Email and verification code are required.')
  const otp = await consumeOtp('student', email, code)
  const student = await db.students.findOneAndUpdate(
    { id: otp.studentId },
    { $set: { verified: true, ...(otp.pendingFullName ? { fullName: otp.pendingFullName } : {}) } }
  )
  if (!student) throw new HttpError(404, 'Student not found.')
  setCookie(res, STUDENT_COOKIE, issueToken('stu', student.id, STUDENT_SESSION_MS), STUDENT_SESSION_MS)
  res.json({ student: studentProfile(student) })
})

app.get('/api/auth/me', requireStudent, async (req, res) => {
  const student = await db.students.findOne({ id: req.studentId })
  if (!student) throw new HttpError(401, 'Student session expired. Please sign in again.')
  res.json({ student: studentProfile(student) })
})

app.post('/api/auth/logout', (_req, res) => {
  clearCookie(res, STUDENT_COOKIE)
  res.json({ ok: true })
})

// ─── Instructor auth ──────────────────────────────────────────────────────────

app.post('/api/instructor/request-code', authIpLimit, authEmailLimit, async (req, res) => {
  ensureEmailAvailable()
  const email = sanitizeEmail(req.body.email)
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Please enter a valid email address.')
  const existing = await db.instructors.findOne({ email })
  if (!existing && INSTRUCTOR_SIGNUP === 'closed') {
    throw new HttpError(403, 'Instructor sign-up is invite-only on this server.')
  }
  const code = await issueOtp('instructor', email)
  const delivery = await deliverCode(email, code)
  res.json({
    isNewAccount: !existing,
    message: delivery.sent ? 'We emailed you a sign-in code.' : 'SMTP not configured — use the code shown below (dev mode).',
    devCode: delivery.devCode,
  })
})

app.post('/api/instructor/verify', authIpLimit, async (req, res) => {
  const email = sanitizeEmail(req.body.email)
  const code = sanitizeString(req.body.code, 10)
  const name = sanitizeString(req.body.name, 100)
  if (!email || !code) throw new HttpError(400, 'Email and code are required.')
  let instructor = await db.instructors.findOne({ email })
  if (!instructor) {
    if (INSTRUCTOR_SIGNUP === 'closed') throw new HttpError(403, 'Instructor sign-up is invite-only on this server.')
    if (!name) throw new HttpError(400, 'Please enter your name to create your account.')
  }
  await consumeOtp('instructor', email, code)
  if (!instructor) {
    instructor = { id: generateId('instructor'), email, name, createdAt: iso(Date.now()) }
    try {
      await db.instructors.insertOne(instructor)
    } catch (error) {
      if (!isDuplicateKey(error)) throw error
      instructor = await db.instructors.findOne({ email })
    }
  }
  setCookie(res, INSTRUCTOR_COOKIE, issueToken('ins', instructor.id, INSTRUCTOR_SESSION_MS), INSTRUCTOR_SESSION_MS)
  res.json({ instructor: instructorProfile(instructor) })
})

app.get('/api/instructor/me', requireInstructor, async (req, res) => {
  const instructor = await db.instructors.findOne({ id: req.instructorId })
  if (!instructor) throw new HttpError(401, 'Please sign in to the Creator Studio.')
  res.json({ instructor: instructorProfile(instructor) })
})

app.post('/api/instructor/logout', (_req, res) => {
  clearCookie(res, INSTRUCTOR_COOKIE)
  res.json({ ok: true })
})

// ─── Tests ────────────────────────────────────────────────────────────────────

app.get('/api/tests/:id', async (req, res) => {
  const test = await findTestByIdOrCode(req.params.id)
  if (!test) throw new HttpError(404, 'Test not found')
  res.json(testForLink(test))
})

app.get('/api/tests', requireInstructor, async (req, res) => {
  const tests = await db.tests.find({ ownerId: req.instructorId }, { sort: { createdAt: -1 } })
  res.json(tests.map(stripInternal))
})

app.post('/api/tests', requireInstructor, async (req, res) => {
  const test = validatedTest(req.body)
  const existing = await db.tests.findOne({ id: test.id })
  if (existing && existing.ownerId !== req.instructorId) throw new HttpError(404, 'Test not found.')

  if (existing) {
    // Shuffled attempts store question positions, so the question list can't
    // change under students who are mid-exam.
    const live = await db.attempts.countDocuments({ testId: test.id, status: { $in: ['active', 'grading'] } })
    const sameQuestions = existing.questions.map((q) => q.id).join('|') === test.questions.map((q) => q.id).join('|')
    if (live > 0 && !sameQuestions) {
      throw new HttpError(409, 'Students are taking this test right now. You can edit question text, but not add, remove or reorder questions until they finish.')
    }
  }

  await externalizeImages(test, req.instructorId)
  const now = iso(Date.now())
  const doc = { ...test, ownerId: req.instructorId, createdAt: existing?.createdAt ?? now, updatedAt: now }
  try {
    if (existing) await db.tests.updateOne({ id: test.id, ownerId: req.instructorId }, { $set: doc })
    else await db.tests.insertOne(doc)
  } catch (error) {
    if (isDuplicateKey(error)) throw new HttpError(409, 'That test code is already in use. Pick another.')
    throw error
  }
  res.json(stripInternal(doc))
})

app.delete('/api/tests/:id', requireInstructor, async (req, res) => {
  const test = await ownedTest(req.instructorId, req.params.id)
  await db.tests.deleteOne({ id: test.id, ownerId: req.instructorId })
  await db.attempts.deleteMany({ testId: test.id })
  res.json({ ok: true })
})

// ─── Exam attempts ────────────────────────────────────────────────────────────

app.get('/api/attempts/:testId', requireStudent, async (req, res) => {
  const test = await findTestByIdOrCode(req.params.testId)
  if (!test) return res.json(null)
  const attempt = await db.attempts.findOne({ testId: test.id, studentId: req.studentId, status: 'active' })
  res.json(attemptView(attempt, test))
})

app.post('/api/attempts/start', requireStudent, async (req, res) => {
  if (req.body.monitoringConsent !== true) {
    throw new HttpError(400, 'Monitoring consent is required before starting the exam.')
  }
  const test = await findTestByIdOrCode(req.body.testId)
  if (!test) throw new HttpError(404, 'Test not found.')
  const now = Date.now()
  if (now < Date.parse(test.scheduledStart) || now > Date.parse(test.scheduledEnd)) {
    throw new HttpError(403, 'This test is not currently within its scheduled window.')
  }
  if (!test.allowMultipleAttempts && (await db.submissions.countDocuments({ testId: test.id, studentId: req.studentId })) > 0) {
    throw new HttpError(409, 'You have already attempted this test.')
  }
  const existing = await db.attempts.findOne({ testId: test.id, studentId: req.studentId, status: { $in: ['active', 'grading'] } })
  if (existing?.status === 'grading') throw new HttpError(409, 'Your previous attempt is being graded. Try again in a moment.')
  if (existing) return res.json(attemptView(existing, test))

  // Per-student question pool, question order and option order.
  const all = test.questions.map((_, i) => i)
  let questionOrder = test.questionsPerAttempt ? shuffled(all).slice(0, test.questionsPerAttempt) : all
  questionOrder = test.shuffleQuestions ? shuffled(questionOrder) : [...questionOrder].sort((a, b) => a - b)
  const optionOrders = {}
  if (test.shuffleOptions) {
    for (const index of questionOrder) {
      if (test.questions[index].type !== 'coding') optionOrders[index] = shuffled([0, 1, 2, 3])
    }
  }
  const accommodation = await db.accommodations.findOne({ instructorId: test.ownerId, studentId: req.studentId })
  const startedAt = iso(now)
  const attempt = {
    id: generateId('attempt'),
    testId: test.id,
    studentId: req.studentId,
    startedAt,
    expiresAt: iso(now + (test.timeLimitMinutes + (accommodation?.extraTimeMinutes ?? 0)) * 60_000),
    answers: test.questions.map(() => null),
    questionOrder,
    optionOrders,
    flaggedQuestions: [],
    currentIndex: 0,
    proctorEvents: [],
    infractions: 0,
    lockoutUntil: null,
    lastSavedAt: startedAt,
    monitoringConsentedAt: startedAt,
    status: 'active',
  }
  try {
    await db.attempts.insertOne(attempt)
  } catch (error) {
    if (!isDuplicateKey(error)) throw error
    // A concurrent request created it first: return that one.
    const winner = await db.attempts.findOne({ testId: test.id, studentId: req.studentId, status: 'active' })
    return res.json(attemptView(winner, test))
  }
  res.status(201).json(attemptView(attempt, test))
})

async function loadOwnAttempt(attemptId, studentId) {
  const attempt = await db.attempts.findOne({ id: String(attemptId || '') })
  if (!attempt) throw new HttpError(404, 'Exam attempt not found.')
  if (attempt.studentId !== studentId) throw new HttpError(403, 'Student identity mismatch.')
  const test = await db.tests.findOne({ id: attempt.testId })
  if (!test) throw new HttpError(404, 'Test not found.')
  return { attempt, test }
}

const isLockedOut = (attempt) => Boolean(attempt.lockoutUntil && Date.parse(attempt.lockoutUntil) > Date.now())

app.patch('/api/attempts/:id', requireStudent, async (req, res) => {
  const { attempt, test } = await loadOwnAttempt(req.params.id, req.studentId)
  if (attempt.status !== 'active') throw new HttpError(409, 'This exam attempt is already closed.')
  if (Date.now() > Date.parse(attempt.expiresAt)) {
    throw new HttpError(409, 'The exam time has expired. Submit the last saved answers.')
  }
  const order = questionOrderOf(attempt, test)
  const set = { lastSavedAt: iso(Date.now()) }
  // During a lockout the answer sheet is frozen server-side, not just hidden by the UI.
  if (!isLockedOut(attempt)) {
    const answers = sanitizeAnswers(toCanonicalAnswers(req.body.answers, attempt, test), test)
    if (!answers) throw new HttpError(400, 'Answers do not match this test.')
    set.answers = answers
  }
  if (Array.isArray(req.body.flaggedQuestions)) {
    set.flaggedQuestions = [...new Set(req.body.flaggedQuestions.filter((i) => Number.isInteger(i) && i >= 0 && i < order.length))]
  }
  if (Number.isInteger(req.body.currentIndex)) {
    set.currentIndex = Math.max(0, Math.min(req.body.currentIndex, order.length - 1))
  }
  const fresh = newProctorEvents(attempt.proctorEvents, req.body.proctorEvents)
  const updated = await db.attempts.findOneAndUpdate(
    { id: attempt.id, status: 'active' },
    { $set: set, $push: { proctorEvents: { $each: fresh } } }
  )
  if (!updated) throw new HttpError(409, 'This exam attempt is already closed.')
  res.json(attemptView(updated, test))
})

// Lockouts are decided and counted by the server, so refreshing the page no
// longer resets them. The 3rd infraction submits the attempt.
app.post('/api/attempts/:id/infraction', requireStudent, async (req, res) => {
  const { attempt, test } = await loadOwnAttempt(req.params.id, req.studentId)
  if (attempt.status !== 'active') throw new HttpError(409, 'This exam attempt is already closed.')
  const reason = sanitizeString(req.body.reason, 200) || 'Integrity violation'
  const now = Date.now()
  const updated = await db.attempts.findOneAndUpdate(
    { id: attempt.id, status: 'active', $or: [{ lockoutUntil: null }, { lockoutUntil: { $lte: iso(now) } }] },
    {
      $inc: { infractions: 1 },
      $set: { lockoutUntil: iso(now + LOCKOUT_MS) },
      $push: { proctorEvents: { timestamp: iso(now), message: `SUSPENSION: ${reason}` } },
    }
  )
  if (!updated) {
    // Already locked out (duplicate trigger) — report current state.
    return res.json(attemptView(await db.attempts.findOne({ id: attempt.id }), test))
  }
  if (updated.infractions >= MAX_INFRACTIONS) {
    const { submission } = await finalizeAttempt(attempt.id, {
      reason: `AUTO-SUBMIT: ${MAX_INFRACTIONS} integrity suspensions. Last trigger: ${reason}`,
    })
    return res.json({ ...attemptView(updated, test), status: 'submitted', autoSubmitted: true, submission: studentSubmissionView(submission, test) })
  }
  res.json(attemptView(updated, test))
})

// ─── Code execution (students, during their own live attempt only) ───────────

function questionAllows(question, lang) {
  const allowed = (question.allowedLanguages?.length ? question.allowedLanguages : ['python', 'javascript']).map(normalizeLanguage)
  return allowed.includes(lang)
}

app.post('/api/execute', requireStudent, executeLimit, async (req, res) => {
  const { language, code, stdin, testId, questionId } = req.body
  if (typeof code !== 'string' || !code.trim()) throw new HttpError(400, 'Code is required.')
  if (code.length > 100000) throw new HttpError(413, 'Code is too large.')
  const lang = normalizeLanguage(language)
  if (!lang) throw new HttpError(400, `Unsupported language: ${language}`)
  if (runnerMode() === 'disabled') {
    throw new HttpError(503, 'Code execution is not configured on this server. Ask your instructor.')
  }
  const test = await findTestByIdOrCode(testId)
  if (!test) throw new HttpError(404, 'Test not found.')
  const attempt = await db.attempts.findOne({ testId: test.id, studentId: req.studentId, status: 'active' })
  if (!attempt || Date.now() > Date.parse(attempt.expiresAt)) {
    throw new HttpError(403, 'Code can only be run during your active attempt.')
  }

  try {
    if (questionId) {
      const question = test.questions.find((q) => q.id === questionId && q.type === 'coding')
      const presented = questionOrderOf(attempt, test).map((i) => test.questions[i].id)
      if (!question || !presented.includes(question.id)) throw new HttpError(404, 'Question not found.')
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
    if (error instanceof HttpError) throw error
    throw new HttpError(502, `Code execution failed: ${error.message}`)
  }
})

// ─── Grading & submission ─────────────────────────────────────────────────────

async function gradeAnswers(test, answers, order) {
  const presented = new Set(order)
  return Promise.all(
    test.questions.map(async (question, index) => {
      if (!presented.has(index)) return 0
      const answer = answers[index]
      const marks = question.marks ?? 1
      if (question.type === 'coding') {
        const lang = normalizeLanguage(answer?.language)
        const testCases = question.testCases || []
        if (!answer || !lang || !questionAllows(question, lang) || !answer.code.trim() || !testCases.length) return 0
        const results = await runTestCases(lang, answer.code, testCases)
        return Math.round((results.filter((r) => r.passed).length / testCases.length) * marks * 100) / 100
      }
      return answer === question.correctIndex ? marks : 0
    })
  )
}

// Claims the attempt atomically (active → grading), grades, writes the
// submission, then marks the attempt submitted. Safe across several API
// instances; a crashed grader's claim goes stale and is retried by the sweeper.
// `body` is the student's final payload; omitted for server-side finalization.
async function finalizeAttempt(attemptId, { studentId = null, body = null, reason = null } = {}) {
  const attempt = await db.attempts.findOne({ id: attemptId })
  if (!attempt || (studentId && attempt.studentId !== studentId) || (body?.testId && body.testId !== attempt.testId)) {
    throw new HttpError(400, 'A valid server-issued exam attempt is required.')
  }
  const test = await db.tests.findOne({ id: attempt.testId })
  if (!test) throw new HttpError(404, 'Test not found.')
  if (attempt.status === 'submitted') {
    // Idempotent for the owner (e.g. a retried request after a network drop).
    const existing = studentId ? await db.submissions.findOne({ attemptId }) : null
    if (existing) return { submission: existing, test }
    throw new HttpError(409, 'This exam attempt is already closed.')
  }

  const now = Date.now()
  let answers = attempt.answers
  const onTime = Boolean(body) && now <= Date.parse(attempt.expiresAt) + SUBMIT_GRACE_MS
  if (onTime && body.answers !== undefined && !isLockedOut(attempt)) {
    answers = toCanonicalAnswers(body.answers, attempt, test)
  }
  answers = sanitizeAnswers(answers, test)
  if (!answers) throw new HttpError(400, 'Answers do not match this test.')
  const fresh = newProctorEvents(attempt.proctorEvents, body?.proctorEvents)
  if (reason) fresh.push({ timestamp: iso(now), message: reason })

  const claimed = await db.attempts.findOneAndUpdate(
    {
      id: attemptId,
      $or: [{ status: 'active' }, { status: 'grading', gradingStartedAt: { $lt: iso(now - GRADING_STALE_MS) } }],
    },
    { $set: { status: 'grading', gradingStartedAt: iso(now), answers }, $push: { proctorEvents: { $each: fresh } } }
  )
  if (!claimed) {
    const existing = studentId ? await db.submissions.findOne({ attemptId }) : null
    if (existing) return { submission: existing, test }
    throw new HttpError(409, 'This attempt is already being submitted.')
  }

  const order = questionOrderOf(claimed, test)
  const grades = await gradeAnswers(test, answers, order)
  const student = await db.students.findOne({ id: claimed.studentId })
  const submittedAt = iso(Date.now())
  const submission = {
    id: generateId('sub'),
    attemptId,
    testId: test.id,
    testTitle: test.title,
    studentId: claimed.studentId,
    candidateName: student?.fullName ?? 'Deleted student',
    registrationNumber: student?.registrationNumber ?? '',
    email: student?.email ?? '',
    answers,
    correctAnswers: test.questions.map((question) => question.correctIndex ?? null),
    presentedQuestions: order,
    questionScores: grades,
    score: Math.round(grades.reduce((a, b) => a + b, 0) * 100) / 100,
    totalQuestions: order.length,
    totalMarks: order.reduce((total, index) => total + (test.questions[index].marks ?? 1), 0),
    durationSeconds: Math.max(0, Math.min(
      Math.floor((Date.parse(submittedAt) - Date.parse(claimed.startedAt)) / 1000),
      Math.floor((Date.parse(claimed.expiresAt) - Date.parse(claimed.startedAt)) / 1000)
    )),
    submittedAt,
    proctorEvents: claimed.proctorEvents,
    infractions: claimed.infractions ?? 0,
    autoSubmitted: !body,
    active: true,
  }
  try {
    await db.submissions.insertOne(submission)
  } catch (error) {
    if (!isDuplicateKey(error)) throw error
    const existing = await db.submissions.findOne({ attemptId })
    await db.attempts.updateOne({ id: attemptId }, { $set: { status: 'submitted' } })
    return { submission: existing, test }
  }
  await db.attempts.updateOne({ id: attemptId }, { $set: { status: 'submitted', submittedAt } })
  return { submission, test }
}

let sweeping = false
async function finalizeExpiredAttempts() {
  if (sweeping) return
  sweeping = true
  try {
    const now = Date.now()
    const due = [
      ...(await db.attempts.find({ status: 'active', expiresAt: { $lt: iso(now - AUTO_FINALIZE_AFTER_MS) } }, { limit: 200 })),
      ...(await db.attempts.find({ status: 'grading', gradingStartedAt: { $lt: iso(now - GRADING_STALE_MS) } }, { limit: 50 })),
    ]
    for (const attempt of due) {
      try {
        await finalizeAttempt(attempt.id, {
          reason: attempt.status === 'active'
            ? 'AUTO-SUBMIT (server): time expired without a submission; graded from last autosave.'
            : null,
        })
        console.log(`Auto-submitted attempt ${attempt.id}`)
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

app.get('/api/submissions', requireInstructor, async (req, res) => {
  const ids = await ownedTestIds(req.instructorId)
  const { testId, studentId } = req.query
  if (testId && !ids.includes(testId)) throw new HttpError(404, 'Test not found.')
  const filter = { testId: testId ? String(testId) : { $in: ids } }
  if (studentId) filter.studentId = String(studentId)
  res.json(await db.submissions.find(filter, { sort: { submittedAt: -1 } }))
})

app.get('/api/submissions/student', requireStudent, async (req, res) => {
  const filter = { studentId: req.studentId }
  if (req.query.testId) {
    const test = await findTestByIdOrCode(req.query.testId)
    filter.testId = test?.id ?? String(req.query.testId)
  }
  const submissions = await db.submissions.find(filter, { sort: { submittedAt: -1 } })
  const tests = new Map()
  for (const id of new Set(submissions.map((s) => s.testId))) tests.set(id, await db.tests.findOne({ id }))
  res.json(submissions.map((submission) => studentSubmissionView(submission, tests.get(submission.testId))))
})

app.post('/api/submissions', requireStudent, async (req, res) => {
  if (req.body.studentId && req.body.studentId !== req.studentId) throw new HttpError(403, 'Student identity mismatch.')
  const { submission, test } = await finalizeAttempt(String(req.body.attemptId || ''), {
    studentId: req.studentId,
    body: req.body,
  })
  res.json(studentSubmissionView(submission, test))
})

app.delete('/api/submissions/:id', requireInstructor, async (req, res) => {
  const submission = await db.submissions.findOne({ id: req.params.id })
  if (!submission) throw new HttpError(404, 'Submission not found')
  await ownedTest(req.instructorId, submission.testId)
  await db.submissions.deleteOne({ id: submission.id })
  res.json({ ok: true })
})

// ─── Students (scoped to the instructor's own tests) ──────────────────────────

async function rosterEntry(student, instructorId) {
  const accommodation = await db.accommodations.findOne({ instructorId, studentId: student.id })
  return { ...studentProfile(student), createdAt: student.createdAt, extraTimeMinutes: accommodation?.extraTimeMinutes ?? 0 }
}

app.get('/api/students', requireInstructor, async (req, res) => {
  const ids = await ownedTestIds(req.instructorId)
  const studentIds = new Set([
    ...(await db.submissions.find({ testId: { $in: ids } }, { projection: { answers: 0, proctorEvents: 0 } })).map((s) => s.studentId),
    ...(await db.attempts.find({ testId: { $in: ids } }, { projection: { answers: 0, proctorEvents: 0 } })).map((a) => a.studentId),
    ...(await db.accommodations.find({ instructorId: req.instructorId })).map((a) => a.studentId),
  ])
  const students = await db.students.find({ id: { $in: [...studentIds] } }, { sort: { fullName: 1 } })
  res.json(await Promise.all(students.map((student) => rosterEntry(student, req.instructorId))))
})

function validExtraTime(value) {
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 240) {
    throw new HttpError(400, 'Extra time must be a whole number from 0 to 240 minutes.')
  }
  return minutes
}

async function setAccommodation(instructorId, student, extraTimeMinutes) {
  await db.accommodations.updateOne(
    { instructorId, studentId: student.id },
    { $set: { instructorId, studentId: student.id, extraTimeMinutes, updatedAt: iso(Date.now()) } },
    { upsert: true }
  )
  return rosterEntry(student, instructorId)
}

// Grant extra time before a student has taken any of your tests (by email).
app.post('/api/students/accommodations', requireInstructor, async (req, res) => {
  const extra = validExtraTime(req.body.extraTimeMinutes)
  const student = await db.students.findOne({ email: sanitizeEmail(req.body.email) })
  if (!student) throw new HttpError(404, 'No student has signed up with that email yet.')
  res.json(await setAccommodation(req.instructorId, student, extra))
})

app.patch('/api/students/:id/accommodations', requireInstructor, async (req, res) => {
  const extra = validExtraTime(req.body.extraTimeMinutes)
  const student = await db.students.findOne({ id: req.params.id })
  if (!student) throw new HttpError(404, 'Student not found.')
  res.json(await setAccommodation(req.instructorId, student, extra))
})

// Removes the student's data from *this instructor's* tests. Student accounts
// are shared across instructors, so one instructor can't delete them globally.
app.delete('/api/students/:id', requireInstructor, async (req, res) => {
  const ids = await ownedTestIds(req.instructorId)
  await db.submissions.deleteMany({ studentId: req.params.id, testId: { $in: ids } })
  await db.attempts.deleteMany({ studentId: req.params.id, testId: { $in: ids } })
  await db.accommodations.deleteMany({ studentId: req.params.id, instructorId: req.instructorId })
  res.json({ ok: true })
})

// ─── Errors ───────────────────────────────────────────────────────────────────

app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found.')))

app.use((error, _req, res, _next) => {
  if (error instanceof HttpError) return res.status(error.status).json({ error: error.message, ...error.extra })
  if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' })
  if (error?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON.' })
  console.error('Request failed:', error)
  res.status(500).json({ error: 'Internal server error.' })
})

// ─── Start ────────────────────────────────────────────────────────────────────

async function start() {
  if (IS_PRODUCTION && (!process.env.TOKEN_SECRET || process.env.TOKEN_SECRET.length < 32)) {
    throw new Error('TOKEN_SECRET (32+ random characters) is required in production.')
  }
  if (IS_PRODUCTION && !process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is required in production.')
  }
  const kind = await connectStore()
  setInterval(finalizeExpiredAttempts, Number(process.env.SWEEP_INTERVAL_MS || 60_000)).unref()
  setTimeout(finalizeExpiredAttempts, 1000).unref()
  app.listen(PORT, () => {
    console.log(`AcademyFlow API running on http://localhost:${PORT}`)
    console.log(`Storage: ${kind === 'mongo' ? '✓ MongoDB' : '⚠️  local JSON file (development only)'}`)
    console.log(`Instructor sign-up: ${INSTRUCTOR_SIGNUP}`)
    console.log(`Code runner: ${runnerMode()}${runnerMode() === 'disabled' ? ' (set PISTON_URL to enable coding questions)' : ''}`)
  })
}

start().catch((error) => {
  console.error('AcademyFlow API failed to start:', error.message)
  process.exitCode = 1
})
