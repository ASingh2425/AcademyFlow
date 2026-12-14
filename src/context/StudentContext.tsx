import { createContext, useContext, useState, useCallback, useEffect, type ReactNode } from 'react'
import { api } from '../lib/api'
import type { Student } from '../types'

// Only the (non-secret) profile is cached for instant rendering; the session
// itself is an httpOnly cookie and is re-checked with the API on load.
const PROFILE_KEY = 'academyflow_student_profile'

interface StudentContextValue {
  student: Student | null
  setStudent: (student: Student | null) => void
  logout: () => Promise<void>
}

const StudentContext = createContext<StudentContextValue | null>(null)

function loadProfile(): Student | null {
  try {
    localStorage.removeItem('academyflow_student_session') // legacy token storage
    const raw = localStorage.getItem(PROFILE_KEY)
    return raw ? (JSON.parse(raw) as Student) : null
  } catch {
    return null
  }
}

export function StudentProvider({ children }: { children: ReactNode }) {
  const [student, setStudentState] = useState<Student | null>(loadProfile)

  const setStudent = useCallback((s: Student | null) => {
    setStudentState(s)
    try {
      if (s) localStorage.setItem(PROFILE_KEY, JSON.stringify(s))
      else localStorage.removeItem(PROFILE_KEY)
    } catch {
      // storage unavailable (private mode); the cookie session still works
    }
  }, [])

  useEffect(() => {
    if (!student) return
    api.studentMe()
      .then((res) => setStudent(res.student))
      .catch(() => setStudent(null))
    // Run once on load to confirm the cached profile still has a live session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const logout = useCallback(async () => {
    await api.studentLogout().catch(() => undefined)
    setStudent(null)
  }, [setStudent])

  useEffect(() => {
    const expireSession = () => setStudent(null)
    window.addEventListener('academyflow:student-session-expired', expireSession)
    return () => window.removeEventListener('academyflow:student-session-expired', expireSession)
  }, [setStudent])

  return (
    <StudentContext.Provider value={{ student, setStudent, logout }}>
      {children}
    </StudentContext.Provider>
  )
}

export function useStudent() {
  const ctx = useContext(StudentContext)
  if (!ctx) throw new Error('useStudent must be used within StudentProvider')
  return ctx
}
