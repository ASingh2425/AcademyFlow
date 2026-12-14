import { ArrowLeft, GraduationCap, Mail, KeyRound } from 'lucide-react'
import { useState } from 'react'
import { useAdmin } from '../context/AdminContext'
import { api } from '../lib/api'

type Step = 'email' | 'code'

export function AdminLoginView() {
  const { login } = useAdmin()
  const [step, setStep] = useState<Step>('email')
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [isNewAccount, setIsNewAccount] = useState(false)
  const [info, setInfo] = useState('')
  const [devCode, setDevCode] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const requestCode = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!email.trim()) {
      setError('Enter your email address.')
      return
    }
    setLoading(true)
    setError('')
    try {
      const res = await api.instructorRequestCode(email.trim())
      setIsNewAccount(res.isNewAccount)
      setInfo(res.message)
      setDevCode(res.devCode ?? '')
      setStep('code')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send a code.')
    } finally {
      setLoading(false)
    }
  }

  const verify = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!code.trim()) {
      setError('Enter the 6-digit code from your email.')
      return
    }
    if (isNewAccount && !name.trim()) {
      setError('Enter your name to create your account.')
      return
    }
    setLoading(true)
    setError('')
    try {
      const res = await api.instructorVerify({ email: email.trim(), code: code.trim(), name: name.trim() || undefined })
      login(res.instructor)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.')
    } finally {
      setLoading(false)
    }
  }

  const inputClass =
    'w-full rounded-lg border border-slate-600 bg-slate-900/70 px-4 py-3 text-white placeholder-slate-500 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/30'

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-slate-900 via-indigo-950 to-slate-900 px-4">
      <div className="w-full max-w-md animate-fade-in">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-indigo-500 shadow-2xl shadow-indigo-500/40">
            <GraduationCap className="h-8 w-8 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-white">AcademyFlow</h1>
          <p className="mt-1 text-sm text-slate-400">Creator Studio for instructors</p>
        </div>

        <div className="rounded-2xl border border-slate-700 bg-slate-800/60 p-8 shadow-2xl backdrop-blur-sm">
          <div className="mb-6 flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-400">
              {step === 'email' ? <Mail className="h-5 w-5" /> : <KeyRound className="h-5 w-5" />}
            </div>
            <div>
              <h2 className="font-semibold text-white">
                {step === 'email' ? 'Sign in or create an account' : isNewAccount ? 'Create your account' : 'Check your email'}
              </h2>
              <p className="text-xs text-slate-400">
                {step === 'email' ? "We'll email you a one-time sign-in code. No password needed." : `Code sent to ${email}`}
              </p>
            </div>
          </div>

          {step === 'email' ? (
            <form onSubmit={requestCode} className="space-y-4">
              <div>
                <label htmlFor="instructor-email" className="mb-1.5 block text-sm font-medium text-slate-300">Work email</label>
                <input
                  id="instructor-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@school.edu"
                  autoComplete="email"
                  className={inputClass}
                  autoFocus
                />
              </div>
              {error && <p className="rounded-lg border border-red-700 bg-red-950/40 px-3 py-2 text-sm text-red-400">{error}</p>}
              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-500 py-3 font-medium text-white transition-all duration-200 hover:bg-indigo-600 disabled:opacity-60"
              >
                {loading ? 'Sending…' : 'Email me a code'}
              </button>
            </form>
          ) : (
            <form onSubmit={verify} className="space-y-4">
              {info && <p className="text-sm text-slate-300">{info}</p>}
              {devCode && (
                <p className="rounded-lg border border-amber-600 bg-amber-950/40 px-3 py-2 font-mono text-sm text-amber-300">
                  Dev code: {devCode}
                </p>
              )}
              {isNewAccount && (
                <div>
                  <label htmlFor="instructor-name" className="mb-1.5 block text-sm font-medium text-slate-300">Your name</label>
                  <input
                    id="instructor-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Dr. Priya Sharma"
                    autoComplete="name"
                    className={inputClass}
                  />
                </div>
              )}
              <div>
                <label htmlFor="instructor-code" className="mb-1.5 block text-sm font-medium text-slate-300">6-digit code</label>
                <input
                  id="instructor-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                  placeholder="123456"
                  className={`${inputClass} font-mono tracking-[0.4em]`}
                  autoFocus={!isNewAccount}
                />
              </div>
              {error && <p className="rounded-lg border border-red-700 bg-red-950/40 px-3 py-2 text-sm text-red-400">{error}</p>}
              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-500 py-3 font-medium text-white transition-all duration-200 hover:bg-indigo-600 disabled:opacity-60"
              >
                {loading ? 'Checking…' : isNewAccount ? 'Create account' : 'Sign in'}
              </button>
              <div className="flex items-center justify-between text-xs">
                <button
                  type="button"
                  onClick={() => { setStep('email'); setCode(''); setError(''); setDevCode('') }}
                  className="flex items-center gap-1 text-slate-400 hover:text-slate-200"
                >
                  <ArrowLeft className="h-3 w-3" /> Use a different email
                </button>
                <button type="button" onClick={() => requestCode()} disabled={loading} className="text-indigo-400 hover:text-indigo-300">
                  Resend code
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
