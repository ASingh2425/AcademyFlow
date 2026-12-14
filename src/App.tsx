import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useNavigate, useParams } from 'react-router-dom'
import { AppHeader } from './components/AppHeader'
import { AdminProvider, useAdmin } from './context/AdminContext'
import { StudentProvider, useStudent } from './context/StudentContext'
import { api, ApiError } from './lib/api'
import { loadDarkMode, saveDarkMode } from './lib/storage'
import { generateId } from './lib/storage'
import type { ExamAttempt, ExamSession, Submission, Test } from './types'
import { HomeView } from './views/HomeView'
import { StudentTestView } from './views/StudentTestView'

// Split by audience: students never download the Creator Studio, and the exam
// screen (camera + AI models) loads only when an exam starts.
const AdminDashboard = lazy(() => import('./views/AdminDashboard').then((m) => ({ default: m.AdminDashboard })))
const AdminLoginView = lazy(() => import('./views/AdminLoginView').then((m) => ({ default: m.AdminLoginView })))
const MCQBuilder = lazy(() => import('./views/MCQBuilder').then((m) => ({ default: m.MCQBuilder })))
const ExamView = lazy(() => import('./views/ExamView').then((m) => ({ default: m.ExamView })))
const ResultsView = lazy(() => import('./views/ResultsView').then((m) => ({ default: m.ResultsView })))

function PageSpinner() {
  return (
    <div className="flex min-h-[50vh] items-center justify-center">
      <div className="h-10 w-10 animate-spin rounded-full border-4 border-indigo-200 border-t-indigo-500" />
    </div>
  )
}

// ─── Dark mode hook with cross-tab sync ──────────────────────────────────────

function useDarkMode() {
  const [darkMode, setDarkMode] = useState(() => loadDarkMode())

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode)
    saveDarkMode(darkMode)
  }, [darkMode])

  // Sync dark mode across tabs via storage events
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === 'academyflow_dark_mode' && e.newValue !== null) {
        const newVal = e.newValue === 'true'
        setDarkMode(newVal)
      }
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [])

  return { darkMode, toggleDark: () => setDarkMode((d) => !d) }
}

// ─── Admin App ────────────────────────────────────────────────────────────────

function AdminApp() {
  const { darkMode, toggleDark } = useDarkMode()
  const { isAdmin, checking } = useAdmin()
  const [tests, setTests] = useState<Test[]>([])
  const [submissions, setSubmissions] = useState<Submission[]>([])
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState<'admin' | 'builder' | 'results'>('admin')
  const [editingTestId, setEditingTestId] = useState<string | null>(null)
  const [activeSubmission, setActiveSubmission] = useState<Submission | null>(null)

  // ALL hooks must be called unconditionally before any early return
  const refresh = useCallback(async () => {
    const [t, s] = await Promise.all([api.getTests(), api.getSubmissions()])
    setTests(t)
    setSubmissions(s)
  }, [])

  useEffect(() => {
    if (!isAdmin) return   // skip data fetch if not authenticated
    refresh().finally(() => setLoading(false))
  }, [refresh, isAdmin])

  if (checking) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-indigo-200 border-t-indigo-500" />
      </div>
    )
  }

  // Render login screen if not authenticated
  if (!isAdmin) {
    return <AdminLoginView />
  }

  const handleSaveTest = async (test: Test) => {
    await api.saveTest(test)
    await refresh()
    setEditingTestId(null)
    setView('admin')
  }

  const handleDeleteTest = async (testId: string) => {
    if (!confirm('Delete this test? Its submissions stay in your Submissions tab.')) return
    await api.deleteTest(testId)
    await refresh()
  }

  const handleDuplicateTest = async (test: Test) => {
    const duplicate: Test = {
      ...test,
      id: generateId('test'),
      code: `${test.code}-COPY`,
      title: `${test.title} (Copy)`,
    }
    await api.saveTest(duplicate)
    await refresh()
  }

  const handleViewSubmission = (submissionId: string) => {
    const sub = submissions.find((s) => s.id === submissionId)
    if (sub) {
      setActiveSubmission(sub)
      setView('results')
    }
  }

  const editingTest = editingTestId ? tests.find((t) => t.id === editingTestId) : undefined
  const resultsTest = activeSubmission
    ? tests.find((t) => t.id === activeSubmission.testId)
    : null

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="text-center">
          <div className="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-4 border-indigo-200 border-t-indigo-500" />
          <p className="text-sm text-slate-500">Loading Creator Studio…</p>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen">
      <AppHeader
        darkMode={darkMode}
        onToggleDark={toggleDark}
        label={view === 'builder' ? 'MCQ Builder' : view === 'results' ? 'Results' : 'Creator Studio'}
      />
      <main>
        {view === 'admin' && (
          <AdminDashboard
            tests={tests}
            submissions={submissions}
            onCreateTest={() => {
              setEditingTestId(null)
              setView('builder')
            }}
            onEditTest={(id) => {
              setEditingTestId(id)
              setView('builder')
            }}
            onDeleteTest={handleDeleteTest}
            onDuplicateTest={handleDuplicateTest}
            onViewSubmission={handleViewSubmission}
            onRefresh={refresh}
          />
        )}
        {view === 'builder' && (
          <MCQBuilder
            editingTest={editingTest}
            onSave={handleSaveTest}
            onCancel={() => {
              setEditingTestId(null)
              setView('admin')
            }}
          />
        )}
        {view === 'results' && activeSubmission && resultsTest && (
          <ResultsView
            submission={activeSubmission}
            test={resultsTest}
            isAdmin
            onDone={() => {
              setActiveSubmission(null)
              setView('admin')
            }}
          />
        )}
      </main>
    </div>
  )
}

// ─── Student App ──────────────────────────────────────────────────────────────

function StudentApp() {
  const { darkMode, toggleDark } = useDarkMode()
  const { testId } = useParams<{ testId: string }>()
  const navigate = useNavigate()
  const { student } = useStudent()
  const [phase, setPhase] = useState<'gate' | 'exam' | 'results'>('gate')
  const [examSession, setExamSession] = useState<ExamSession | null>(null)
  const [activeTest, setActiveTest] = useState<Test | null>(null)
  const [activeSubmission, setActiveSubmission] = useState<Submission | null>(null)

  const handleStartTest = (test: Test, attempt: ExamAttempt) => {
    if (!student) return
    setActiveTest(test)
    setExamSession({
      attemptId: attempt.id,
      testId: test.id,
      studentId: student.id,
      candidateName: student.fullName,
      registrationNumber: student.registrationNumber,
      email: student.email,
      answers: attempt.answers,
      flaggedQuestions: attempt.flaggedQuestions,
      currentIndex: attempt.currentIndex,
      startedAt: new Date(attempt.startedAt).getTime(),
      expiresAt: new Date(attempt.expiresAt).getTime(),
      proctorEvents: attempt.proctorEvents,
      infractions: attempt.infractions ?? 0,
      lockoutUntil: attempt.lockoutUntil ? new Date(attempt.lockoutUntil).getTime() : null,
    })
    setPhase('exam')
  }

  const showResults = useCallback((submission: Submission) => {
    setActiveSubmission(submission)
    setExamSession(null)
    setPhase('results')
  }, [])

  const handleSubmitExam = useCallback(
    async (session: ExamSession) => {
      if (!activeTest) return
      // Retry a few times: a dropped connection at the final second must not lose
      // the exam. The server treats repeated submits of one attempt as the same.
      let lastError: unknown
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          showResults(await api.submitAttempt(session))
          return
        } catch (e) {
          lastError = e
          if (e instanceof ApiError && e.status < 500 && e.status !== 429) break
          await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)))
        }
      }
      alert(
        `${lastError instanceof Error ? lastError.message : 'Submission failed.'}\n\n` +
        'Your answers are saved on the server and will be submitted automatically when time runs out.'
      )
      navigate(`/test/${testId}`)
      setPhase('gate')
      setExamSession(null)
    },
    [activeTest, navigate, testId, showResults]
  )

  const handleViewResults = (submission: Submission, test: Test) => {
    setActiveSubmission(submission)
    setActiveTest(test)
    setPhase('results')
  }

  if (!testId) return <Navigate to="/" replace />

  return (
    <div className="min-h-screen">
      <AppHeader
        darkMode={darkMode}
        onToggleDark={toggleDark}
        label={phase === 'exam' ? 'Assessment' : phase === 'results' ? 'Results' : 'Test Portal'}
        examActive={phase === 'exam'}
      />
      <main>
        {phase === 'gate' && (
          <StudentTestView
            testId={testId}
            onStartTest={handleStartTest}
            onViewResults={handleViewResults}
          />
        )}
        {phase === 'exam' && activeTest && examSession && (
          <ExamView
            test={activeTest}
            session={examSession}
            onUpdateSession={setExamSession}
            onSubmit={handleSubmitExam}
            onServerSubmitted={showResults}
          />
        )}
        {phase === 'results' && activeSubmission && activeTest && (
          <ResultsView
            submission={activeSubmission}
            test={activeTest}
            onDone={() => {
              setActiveSubmission(null)
              setActiveTest(null)
              setPhase('gate')
              navigate(`/test/${testId}`)
            }}
          />
        )}
      </main>
    </div>
  )
}

// ─── Home App ─────────────────────────────────────────────────────────────────

function HomeApp() {
  const { darkMode, toggleDark } = useDarkMode()
  return (
    <div className="min-h-screen">
      <AppHeader darkMode={darkMode} onToggleDark={toggleDark} label="Student Portal" />
      <main>
        <HomeView />
      </main>
    </div>
  )
}

// ─── Root ─────────────────────────────────────────────────────────────────────

export default function App() {
  return (
    <BrowserRouter>
      <AdminProvider>
        <StudentProvider>
          <Suspense fallback={<PageSpinner />}>
            <Routes>
              <Route path="/" element={<HomeApp />} />
              <Route path="/admin" element={<AdminApp />} />
              <Route path="/test/:testId" element={<StudentApp />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </StudentProvider>
      </AdminProvider>
    </BrowserRouter>
  )
}
