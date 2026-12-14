import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import type { Instructor } from '../types'

interface AdminContextValue {
  instructor: Instructor | null
  checking: boolean
  login: (instructor: Instructor) => void
  logout: () => Promise<void>
  isAdmin: boolean
}

const AdminContext = createContext<AdminContextValue | null>(null)

export function AdminProvider({ children }: { children: ReactNode }) {
  const [instructor, setInstructor] = useState<Instructor | null>(null)
  const [checking, setChecking] = useState(true)

  // The session lives in an httpOnly cookie; ask the API who we are.
  useEffect(() => {
    if (!window.location.pathname.startsWith('/admin')) {
      setChecking(false)
      return
    }
    api.instructorMe()
      .then((res) => setInstructor(res.instructor))
      .catch(() => setInstructor(null))
      .finally(() => setChecking(false))
  }, [])

  useEffect(() => {
    const expire = () => setInstructor(null)
    window.addEventListener('academyflow:instructor-session-expired', expire)
    return () => window.removeEventListener('academyflow:instructor-session-expired', expire)
  }, [])

  const login = useCallback((value: Instructor) => setInstructor(value), [])
  const logout = useCallback(async () => {
    await api.instructorLogout().catch(() => undefined)
    setInstructor(null)
  }, [])

  return (
    <AdminContext.Provider value={{ instructor, checking, login, logout, isAdmin: !!instructor }}>
      {children}
    </AdminContext.Provider>
  )
}

export function useAdmin() {
  const ctx = useContext(AdminContext)
  if (!ctx) throw new Error('useAdmin must be used within AdminProvider')
  return ctx
}
