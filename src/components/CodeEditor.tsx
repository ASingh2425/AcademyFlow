import Editor, { loader } from '@monaco-editor/react'
import { useState, useEffect } from 'react'
import { Loader2, Play, CheckCircle2, XCircle } from 'lucide-react'
import { api } from '../lib/api'

// Configure Monaco Loader to use jsdelivr CDN
loader.config({
  paths: {
    vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.43.0/min/vs'
  }
})

interface TestCase {
  input: string
  expectedOutput: string
  isHidden: boolean
}

interface CodeEditorProps {
  code: string
  language: string
  onChange: (value: string | undefined) => void
  testCases: TestCase[]
  testId?: string
  questionId?: string
  languages?: string[]
  onLanguageChange?: (language: string) => void
}

const LANGUAGE_LABELS: Record<string, string> = {
  python: 'Python 3',
  javascript: 'JavaScript (Node)',
  typescript: 'TypeScript',
  cpp: 'C++',
  c: 'C',
  java: 'Java',
}

export function CodeEditor({ code, language, onChange, testCases, testId, questionId, languages = [], onLanguageChange }: CodeEditorProps) {
  const [running, setRunning] = useState(false)
  const [results, setResults] = useState<{ passed: boolean; output: string }[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [useFallback, setUseFallback] = useState(false)
  const [hiddenStats, setHiddenStats] = useState<{ passed: number; total: number; allPassed: boolean } | null>(null)
  const [estimatedMarks, setEstimatedMarks] = useState<{ earned: number; max: number } | null>(null)

  const publicTestCases = testCases.filter((tc) => !tc.isHidden)

  useEffect(() => {
    const timer = setTimeout(() => {
      setLoadFailed(true)
    }, 7000)
    return () => clearTimeout(timer)
  }, [])

  const handleRunCode = async () => {
    setRunning(true)
    setResults(null)
    setHiddenStats(null)
    setEstimatedMarks(null)

    if (testId && questionId) {
      try {
        const data = await api.executeCode(language, code, '', testId, questionId)
        if (data.publicResults) {
          setResults(data.publicResults)
        }
        if (data.hiddenStats) {
          setHiddenStats(data.hiddenStats)
        }
        if (data.earnedMarks !== undefined && data.maxMarks !== undefined) {
          setEstimatedMarks({ earned: data.earnedMarks, max: data.maxMarks })
        }
      } catch (err) {
        setResults([{ passed: false, output: err instanceof Error ? err.message : 'Secure test suite execution failed.' }])
      }
      setRunning(false)
      return
    }

    const newResults = []
    for (const tc of publicTestCases) {
      try {
        const out = await api.executeCode(language, code, tc.input)
        const output = out.run
          ? (out.run.stdout || out.run.output || '').trim()
          : (out.message || out.error || 'Execution failed. No runtime response received.').trim()
        const passed = output === tc.expectedOutput.trim()
        newResults.push({ passed, output: output || '<no output>' })
      } catch (err) {
        newResults.push({ passed: false, output: err instanceof Error ? err.message : 'Execution failed or timed out.' })
      }
    }
    
    setResults(newResults)
    setRunning(false)
  }

  const runButton = (
    <button
      type="button"
      onClick={handleRunCode}
      disabled={running || !code.trim()}
      className="flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-indigo-600 disabled:opacity-50"
    >
      {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
      {running ? 'Running...' : 'Run Code'}
    </button>
  )

  return (
    <div className="flex flex-col h-[600px] border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden bg-white dark:bg-slate-900">
      <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-700 dark:bg-slate-800">
        <label className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-300">
          Language
          <select
            value={language}
            disabled={languages.length <= 1 || !onLanguageChange}
            onChange={(e) => onLanguageChange?.(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800 disabled:opacity-70 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100"
          >
            {(languages.length ? languages : [language]).map((lang) => (
              <option key={lang} value={lang}>{LANGUAGE_LABELS[lang] ?? lang}</option>
            ))}
          </select>
        </label>
        {publicTestCases.length === 0 && (
          <div className="flex items-center gap-3">
            {hiddenStats && (
              <span className="text-[10px] font-bold text-slate-500 dark:text-slate-400">
                Hidden: {hiddenStats.passed}/{hiddenStats.total} passed
              </span>
            )}
            {runButton}
          </div>
        )}
      </div>
      <div className="flex-1 min-h-[300px] relative">
        {useFallback ? (
          <textarea
            className="w-full h-full p-4 font-mono text-sm bg-slate-950 text-slate-100 border-none outline-none resize-none focus:ring-0"
            value={code}
            onChange={(e) => onChange(e.target.value)}
            placeholder="Write your solution code here..."
          />
        ) : (
          <Editor
            height="100%"
            language={language === 'cpp' ? 'cpp' : language}
            theme="vs-dark"
            value={code}
            onChange={onChange}
            onMount={() => setLoadFailed(false)}
            options={{
              minimap: { enabled: false },
              fontSize: 14,
              padding: { top: 16 },
              scrollBeyondLastLine: false,
              tabSize: 4,
              insertSpaces: true,
              autoIndent: 'full',
              detectIndentation: true,
            }}
            loading={
              <div className="flex h-full items-center justify-center bg-slate-900">
                <Loader2 className="h-6 w-6 animate-spin text-indigo-500" />
              </div>
            }
          />
        )}

        {loadFailed && !useFallback && (
          <div className="absolute inset-0 bg-slate-950/90 backdrop-blur-sm flex flex-col items-center justify-center p-6 text-center z-10">
            <p className="text-sm font-semibold text-slate-200">Editor is taking longer than expected to load</p>
            <p className="text-xs text-slate-400 mt-1">This might be due to a slow internet connection or blocked CDN.</p>
            <button
              type="button"
              onClick={() => setUseFallback(true)}
              className="mt-4 rounded-lg bg-indigo-500 hover:bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors"
            >
              Switch to Plain Text Editor
            </button>
          </div>
        )}
      </div>

      {publicTestCases.length > 0 && (
        <div className="border-t border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-4 max-h-[250px] overflow-y-auto">
          <div className="flex items-center justify-between mb-3">
            <div className="flex flex-col">
              <h4 className="text-sm font-semibold text-slate-700 dark:text-slate-300">
                Sample Test Cases
              </h4>
              {estimatedMarks !== null && estimatedMarks !== undefined && (
                <p className="text-xs text-indigo-500 font-semibold mt-0.5">
                  Estimated Marks: {estimatedMarks.earned} / {estimatedMarks.max}
                </p>
              )}
            </div>
            <div className="flex items-center gap-3">
              {hiddenStats && (
                <span className={`text-[10px] font-bold px-2.5 py-1 rounded-full ${hiddenStats.allPassed ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300' : 'bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-300'}`}>
                  Hidden Cases: {hiddenStats.passed} / {hiddenStats.total} passed
                </span>
              )}
              {runButton}
            </div>
          </div>

          <div className="space-y-3">
            {publicTestCases.map((tc, i) => (
              <div key={i} className="rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Case {i + 1}</span>
                  {results && results[i] && (
                    results[i].passed ? (
                      <span className="flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Passed
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 text-xs font-medium text-red-600 dark:text-red-400">
                        <XCircle className="h-3.5 w-3.5" /> Failed
                      </span>
                    )
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs font-mono">
                  <div>
                    <p className="text-[10px] text-slate-400 uppercase mb-1">Input</p>
                    <pre className="bg-slate-50 dark:bg-slate-800 p-2 rounded overflow-x-auto text-slate-700 dark:text-slate-300">
                      {tc.input}
                    </pre>
                  </div>
                  <div>
                    <p className="text-[10px] text-slate-400 uppercase mb-1">Expected</p>
                    <pre className="bg-slate-50 dark:bg-slate-800 p-2 rounded overflow-x-auto text-slate-700 dark:text-slate-300">
                      {tc.expectedOutput}
                    </pre>
                  </div>
                </div>
                {results && results[i] && !results[i].passed && (
                  <div className="mt-2 text-xs font-mono">
                    <p className="text-[10px] text-red-400 uppercase mb-1">Actual Output</p>
                    <pre className="bg-red-50 dark:bg-red-950/30 border border-red-100 dark:border-red-900 p-2 rounded overflow-x-auto text-red-700 dark:text-red-400">
                      {results[i].output}
                    </pre>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
