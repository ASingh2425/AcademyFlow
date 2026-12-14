// ─── Code execution ──────────────────────────────────────────────────────────
//
// Student code is untrusted. It must NEVER run inside the API process's
// machine/container, because it would have access to env secrets, the data
// store and the network. Production execution goes to an isolated sandbox
// (a self-hosted Piston instance: https://github.com/engineer-man/piston).
//
// The local runner exists only for development and tests. It is disabled in
// production and must be explicitly enabled with ALLOW_UNSAFE_LOCAL_EXEC=true.

import { execFile } from 'child_process'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'

const PISTON_URL = process.env.PISTON_URL || ''
const PISTON_API_KEY = process.env.PISTON_API_KEY || ''
const ALLOW_LOCAL =
  process.env.ALLOW_UNSAFE_LOCAL_EXEC === 'true' && process.env.NODE_ENV !== 'production'
const MAX_CONCURRENT = Math.max(1, Number(process.env.RUNNER_CONCURRENCY || 8))
// Must not exceed the Piston server's own limit (PISTON_RUN_TIMEOUT, 3000 ms by default).
const RUN_TIMEOUT_MS = Math.max(500, Number(process.env.RUN_TIMEOUT_MS || 3000))
const MAX_OUTPUT_BYTES = 64 * 1024

export const LANGUAGES = {
  python: { piston: 'python', file: 'main.py', local: ['python3', 'py'] },
  javascript: { piston: 'javascript', file: 'main.js', local: ['node', 'cjs'] },
  typescript: { piston: 'typescript', file: 'main.ts' },
  cpp: { piston: 'c++', file: 'main.cpp' },
  c: { piston: 'c', file: 'main.c' },
  java: { piston: 'java', file: 'Main.java' },
}

const ALIASES = { py: 'python', python3: 'python', js: 'javascript', node: 'javascript', ts: 'typescript', 'c++': 'cpp' }

export function normalizeLanguage(language) {
  const key = String(language || '').trim().toLowerCase()
  const resolved = ALIASES[key] || key
  return LANGUAGES[resolved] ? resolved : null
}

export function runnerMode() {
  if (PISTON_URL) return 'piston'
  if (ALLOW_LOCAL) return 'local-unsafe'
  return 'disabled'
}

// Simple process-wide semaphore so a burst of submissions cannot open
// hundreds of sandbox requests at once.
let activeRuns = 0
const waiting = []
async function withSlot(fn) {
  if (activeRuns >= MAX_CONCURRENT) await new Promise((resolve) => waiting.push(resolve))
  activeRuns++
  try {
    return await fn()
  } finally {
    activeRuns--
    waiting.shift()?.()
  }
}

async function runPiston(lang, code, stdin) {
  const headers = { 'Content-Type': 'application/json' }
  if (PISTON_API_KEY) headers.Authorization = PISTON_API_KEY
  const response = await fetch(PISTON_URL, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      language: LANGUAGES[lang].piston,
      version: '*',
      files: [{ name: LANGUAGES[lang].file, content: code }],
      stdin,
      run_timeout: RUN_TIMEOUT_MS,
      compile_timeout: 10_000,
    }),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok || !body.run) {
    throw new Error(body.message || `Sandbox returned HTTP ${response.status}`)
  }
  if (body.compile && body.compile.code !== 0) {
    return { stdout: '', stderr: String(body.compile.stderr || body.compile.output || 'Compilation failed') }
  }
  const timedOut = body.run.signal === 'SIGKILL'
  return {
    stdout: String(body.run.stdout || ''),
    stderr: timedOut ? 'Execution timed out' : String(body.run.stderr || ''),
  }
}

async function runLocal(lang, code, stdin) {
  const spec = LANGUAGES[lang].local
  if (!spec) throw new Error(`Local execution is not available for ${lang}.`)
  const [command, extension] = spec
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'af-run-'))
  // .cjs so plain `require(...)` style Node solutions work regardless of package.json "type".
  const file = path.join(dir, `main.${extension}`)
  await fs.writeFile(file, code)
  try {
    return await new Promise((resolve) => {
      const child = execFile(
        command,
        [file],
        { timeout: RUN_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, cwd: dir, env: { PATH: process.env.PATH } },
        (error, stdout, stderr) => {
          if (error?.killed) return resolve({ stdout: '', stderr: 'Execution timed out' })
          resolve({ stdout: String(stdout), stderr: String(stderr) })
        }
      )
      child.stdin.on('error', () => undefined)
      child.stdin.end(stdin || '')
    })
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

export async function runCode(language, code, stdin = '') {
  const lang = normalizeLanguage(language)
  if (!lang) throw new Error(`Unsupported language: ${language}`)
  const mode = runnerMode()
  if (mode === 'disabled') throw new Error('Code runner is not configured on this server.')
  return withSlot(() => (mode === 'piston' ? runPiston(lang, code, stdin) : runLocal(lang, code, stdin)))
}

// Compare program output the way most judges do: ignore CRLF vs LF and
// trailing whitespace at line ends and at the end of the output.
export function outputsMatch(actual, expected) {
  const normalize = (value) =>
    String(value ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/\s+$/, ''))
      .join('\n')
      .replace(/\n+$/, '')
  return normalize(actual) === normalize(expected)
}

export async function runTestCases(language, code, testCases) {
  return Promise.all(
    testCases.map(async (testCase) => {
      try {
        const result = await runCode(language, code, testCase.input)
        const passed = outputsMatch(result.stdout, testCase.expectedOutput)
        const shown = (result.stdout || result.stderr).slice(0, 4000)
        return { passed, output: testCase.isHidden ? null : shown, isHidden: testCase.isHidden }
      } catch (error) {
        return {
          passed: false,
          output: testCase.isHidden ? null : `Execution error: ${error.message}`,
          isHidden: testCase.isHidden,
        }
      }
    })
  )
}
