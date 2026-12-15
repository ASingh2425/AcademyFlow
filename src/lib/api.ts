import type {
  ExamAttempt, ExamSession, InfractionResult, Instructor, Student, Submission, Test,
} from '../types'

// Sessions are httpOnly cookies set by the API, so the frontend never holds a
// token that an injected script could steal. The API is always reached on the
// same site: in dev Vite proxies /api, in production Netlify proxies /api
// (see netlify.toml). A VITE_API_URL left over from older setups is ignored on
// purpose: calling the API domain directly breaks cookies and the CSP.
export const API_BASE = '/api'
const BASE = API_BASE

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase()
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      // Required by the API on every write (CSRF protection).
      ...(method !== 'GET' ? { 'x-academyflow': '1' } : {}),
      ...options.headers,
    },
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) {
    if (path.startsWith('/instructor') || ['/tests', '/students', '/submissions?'].some((p) => path === p || path.startsWith(p))) {
      window.dispatchEvent(new Event('academyflow:instructor-session-expired'))
    } else if (!path.startsWith('/auth/')) {
      window.dispatchEvent(new Event('academyflow:student-session-expired'))
    }
  }
  if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status})`, res.status)
  return data as T
}

const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })

export const api = {
  // ── Instructor auth ───────────────────────────────────────────────────────
  instructorRequestCode: (email: string) =>
    post<{ isNewAccount: boolean; message: string; devCode?: string }>('/instructor/request-code', { email }),
  instructorVerify: (body: { email: string; code: string; name?: string }) =>
    post<{ instructor: Instructor }>('/instructor/verify', body),
  instructorMe: () => request<{ instructor: Instructor }>('/instructor/me'),
  instructorLogout: () => post<{ ok: boolean }>('/instructor/logout'),

  // ── Tests ─────────────────────────────────────────────────────────────────
  getTests: () => request<Test[]>('/tests'),
  getTest: (id: string) => request<Test>(`/tests/${encodeURIComponent(id)}`), // public
  saveTest: (test: Test) => post<Test>('/tests', test),
  deleteTest: (id: string) => request<{ ok: boolean }>(`/tests/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  uploadImage: (dataUrl: string) => post<{ url: string }>('/assets', { dataUrl }),

  // ── Exam attempts ─────────────────────────────────────────────────────────
  getAttempt: (testId: string) => request<ExamAttempt | null>(`/attempts/${encodeURIComponent(testId)}`),
  startAttempt: (testId: string) => post<ExamAttempt>('/attempts/start', { testId, monitoringConsent: true }),
  saveAttempt: (session: ExamSession) =>
    request<ExamAttempt>(`/attempts/${session.attemptId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        answers: session.answers,
        flaggedQuestions: session.flaggedQuestions,
        currentIndex: session.currentIndex,
        proctorEvents: session.proctorEvents,
      }),
    }),
  reportInfraction: (attemptId: string, reason: string) =>
    post<InfractionResult>(`/attempts/${attemptId}/infraction`, { reason }),

  // ── Submissions ───────────────────────────────────────────────────────────
  getSubmissions: (params?: { testId?: string; studentId?: string }) => {
    const q = new URLSearchParams()
    if (params?.testId) q.set('testId', params.testId)
    if (params?.studentId) q.set('studentId', params.studentId)
    const qs = q.toString()
    return request<Submission[]>(`/submissions${qs ? `?${qs}` : ''}`)
  },
  getStudentSubmissions: (params: { testId?: string }) => {
    const q = new URLSearchParams()
    if (params.testId) q.set('testId', params.testId)
    return request<Submission[]>(`/submissions/student?${q.toString()}`)
  },
  submitAttempt: (session: ExamSession) =>
    post<Submission>('/submissions', {
      attemptId: session.attemptId,
      testId: session.testId,
      answers: session.answers,
      proctorEvents: session.proctorEvents,
    }),
  deleteSubmission: (id: string) => request<{ ok: boolean }>(`/submissions/${id}`, { method: 'DELETE' }),

  // ── Students (instructor roster) ──────────────────────────────────────────
  getStudents: () => request<Student[]>('/students'),
  setStudentExtraTime: (id: string, extraTimeMinutes: number) =>
    request<Student>(`/students/${id}/accommodations`, { method: 'PATCH', body: JSON.stringify({ extraTimeMinutes }) }),
  grantExtraTimeByEmail: (email: string, extraTimeMinutes: number) =>
    post<Student>('/students/accommodations', { email, extraTimeMinutes }),
  removeStudentFromMyTests: (id: string) => request<{ ok: boolean }>(`/students/${id}`, { method: 'DELETE' }),

  // ── Student auth ──────────────────────────────────────────────────────────
  signup: (body: { fullName: string; registrationNumber: string; email: string }) =>
    post<{ message: string; studentId: string; requiresVerification: boolean; devCode?: string }>('/auth/signup', body),
  verify: (body: { email: string; code: string }) => post<{ student: Student }>('/auth/verify', body),
  login: (body: { registrationNumber: string; email: string }) =>
    post<{ requiresVerification?: boolean; message?: string; devCode?: string }>('/auth/login', body),
  resendCode: (body: { registrationNumber: string; email: string }) =>
    post<{ message: string; devCode?: string }>('/auth/resend', body),
  studentMe: () => request<{ student: Student }>('/auth/me'),
  studentLogout: () => post<{ ok: boolean }>('/auth/logout'),

  // ── Code execution ────────────────────────────────────────────────────────
  executeCode: (language: string, code: string, stdin: string, testId?: string, questionId?: string) =>
    post<{
      run?: { stdout: string; output: string }
      publicResults?: { passed: boolean; output: string }[]
      hiddenStats?: { passed: number; total: number; allPassed: boolean }
      earnedMarks?: number
      maxMarks?: number
      message?: string
      error?: string
    }>('/execute', { language, code, stdin, testId, questionId }),
}
