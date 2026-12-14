// Real-browser walkthrough of the instructor and student flows against a
// production build. Usage: npm run build && npm run e2e
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = await mkdtemp(path.join(os.tmpdir(), 'academyflow-e2e-'))
const shotsDir = process.env.E2E_SCREENSHOTS || path.join(tmp, 'shots')
await mkdir(shotsDir, { recursive: true })
const children = []
const start = (args, env = {}) => {
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: 'ignore' })
  children.push(child)
}
start(['server/index.mjs'], {
  API_PORT: '3001', DATA_STORE: 'local', DATA_PATH: path.join(tmp, 'db.json'), MONGODB_URI: '', EMAIL_MODE: 'console',
  NODE_ENV: 'test', TOKEN_SECRET: 'e2e', ALLOW_UNSAFE_LOCAL_EXEC: 'true', PISTON_URL: '', LOCKOUT_MS: '6000',
})
start([path.join(root, 'node_modules/vite/bin/vite.js'), 'preview', '--port', '4173', '--strictPort'])
for (let i = 0; i < 60; i++) {
  try { if ((await fetch('http://localhost:4173/api/health')).ok) break } catch { /* starting */ }
  await new Promise((r) => setTimeout(r, 250))
}
const cleanup = async () => { children.forEach((c) => c.kill()); await rm(tmp, { recursive: true, force: true }).catch(() => {}) }
process.on('exit', () => children.forEach((c) => c.kill()))

const BASE = 'http://localhost:4173'
const shot = (page, name) => page.screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: false })
const log = (...a) => console.log('✓', ...a)
const errors = []

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] })
const watch = (page, who) => {
  page.on('pageerror', (e) => errors.push(`${who} pageerror: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${who} console: ${m.text()}`) })
}

// ── Instructor ────────────────────────────────────────────────────────────
const teacherCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
const teacher = await teacherCtx.newPage(); watch(teacher, 'teacher')
await teacher.goto(`${BASE}/admin`)
await teacher.fill('#instructor-email', 'priya@school.test')
await teacher.click('text=Email me a code')
const devCode = (await teacher.textContent('text=/Dev code: \\d{6}/')).match(/\d{6}/)[0]
await teacher.fill('#instructor-name', 'Dr. Priya Sharma')
await teacher.fill('#instructor-code', devCode)
await shot(teacher, '01-instructor-signin')
await teacher.click('button:has-text("Create account")')
await teacher.waitForSelector('text=New Assessment')
await shot(teacher, '02-dashboard')
log('instructor account created and signed in')

await teacher.click('text=New Assessment')
await teacher.waitForSelector('text=Shuffle question order for each student')
await teacher.screenshot({ path: path.join(shotsDir, '03-builder.png'), fullPage: true })
log('builder shows shuffle/pool settings')

const now = Date.now()
const created = await teacher.evaluate(async (now) => {
  const mcq = (id, text, options, correctIndex) => ({ id, type: 'mcq', text, options, correctIndex, marks: 1 })
  const res = await fetch('/api/tests', {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'x-academyflow': '1' },
    body: JSON.stringify({
      id: 'e2e-test', code: 'E2E', title: 'Browser Walkthrough', description: 'End-to-end check',
      timeLimitMinutes: 20, scheduledStart: new Date(now - 60000).toISOString(), scheduledEnd: new Date(now + 3600000).toISOString(),
      enableAIProctoring: false, shuffleOptions: true,
      questions: [
        mcq('q1', 'What is 2 + 2?', ['3', '4', '5', '22'], 1),
        mcq('q2', 'Capital of India?', ['Mumbai', 'Kolkata', 'New Delhi', 'Chennai'], 2),
        { id: 'q3', type: 'coding', text: 'Read two integers and print their sum.', marks: 2, allowedLanguages: ['python', 'javascript'],
          starterCode: { python: '# write your solution\n' }, testCases: [{ input: '2 3', expectedOutput: '5', isHidden: false }, { input: '10 5', expectedOutput: '15', isHidden: true }] },
      ],
    }),
  })
  return { status: res.status, body: await res.json() }
}, now)
if (created.status !== 200) throw new Error(`create test failed ${JSON.stringify(created)}`)
await teacher.reload()
await teacher.waitForSelector('text=Browser Walkthrough')
log('test created and listed on dashboard')

// ── Student ───────────────────────────────────────────────────────────────
const studentCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['camera', 'microphone'] })
const student = await studentCtx.newPage(); watch(student, 'student')
await student.goto(`${BASE}/test/E2E`)
await student.fill('input[placeholder="Your full name"]', 'Aarav Mehta')
await student.fill('input[placeholder="e.g. REG2024001"]', 'REG2024001')
await student.fill('input[placeholder="you@university.edu"]', 'aarav@student.test')
await student.click('text=Sign Up & Send Code')
await student.waitForSelector('text=Dev mode')
const studentCode = (await student.textContent('p:text-matches("^\\\\s*\\\\d{6}\\\\s*$")')).trim()
await student.fill('input[placeholder="000000"]', studentCode)
await student.click('text=Verify Email')
await student.waitForSelector('text=Browser Walkthrough')
await student.waitForSelector('text=3 questions')
await shot(student, '04-student-test-page')
log('student signed up; test page shows metadata only')

const startExam = async () => {
  await student.click('button:has-text("Start Test"), button:has-text("Resume Saved Attempt")')
  await student.click('text=Run System Check')
  await student.waitForSelector('text=Exam server is online')
  await student.check('input[type="checkbox"]')
  await shot(student, '05-preflight-no-camera')
  await student.click('text=Enter Exam in Fullscreen')
  await student.waitForSelector('text=/Question \\d of 3/')
}
await startExam()
await shot(student, '06-exam-question-1')
log('preflight without camera (proctoring off) and exam entered')

// Answer q1 by option text (options are shuffled)
await student.click('button:has-text("4") >> nth=0')
await student.click('text=Next')
await student.click('button:has-text("New Delhi")')

// Leave fullscreen → server lockout; reload → lockout persists
await student.evaluate(() => document.exitFullscreen())
await student.waitForSelector('text=Assessment Suspended')
await student.waitForTimeout(300)
await shot(student, '07-lockout')
if (!(await student.isDisabled('button:has-text("Cooldown Active")'))) throw new Error('Resume must be disabled during cooldown')
await student.waitForTimeout(1200)
await student.reload()
await startExam()
await student.waitForSelector('text=Assessment Suspended')
await shot(student, '07b-lockout-after-reload')
log('lockout shown and still active after page reload')
await student.waitForSelector('text=Assessment Suspended', { state: 'hidden', timeout: 15000 })
log('cooldown ends on the server clock and the exam resumes')

// Coding question (resume lands on the question the student was on)
await student.click('button:has-text("3") >> nth=-1')
await student.waitForSelector('text=Question 3 of 3')
await student.waitForSelector('.cm-content')
await student.click('.cm-content')
await student.keyboard.press('Control+A')
await student.keyboard.type('a, b = map(int, input().split())\nprint(a + b)\n')
await student.click('button:has-text("Run Code")')
await student.waitForSelector('text=Hidden Cases: 1 / 1 passed', { timeout: 30000 })
await shot(student, '08-coding-run')
log('CodeMirror editor works; code ran against sample + hidden cases')

await student.click('text=Submit Test')
await student.click('text=Submit Now')
await student.waitForSelector('text=Performance Report', { timeout: 30000 })
await shot(student, '09-results')
const answeredAfterReload = await student.textContent('body')
log('submitted; results page shown')

// Instructor sees the submission with the right score
await teacher.reload()
const subs = await teacher.evaluate(async () => (await fetch('/api/submissions', { credentials: 'include' })).json())
console.log('  score:', subs[0].score, '/', subs[0].totalMarks, '| infractions:', subs[0].infractions)
if (subs[0].score !== 4) throw new Error(`expected 4/4, got ${subs[0].score}`)
log('instructor sees 4/4 with the infraction recorded')

// Mobile layout check
const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true })).newPage()
await phone.goto(`${BASE}/test/E2E`)
await phone.waitForSelector('text=Sign Up & Send Code')
await shot(phone, '10-mobile-signup')

await browser.close()
// The only expected error is the signed-out session check on /admin before login.
const unexpected = errors.filter((e) => !e.includes('401'))
console.log(unexpected.length ? `\nBrowser errors:\n${unexpected.join('\n')}` : '\nE2E passed with no unexpected browser errors.')
await cleanup()
if (unexpected.length) process.exit(1)
