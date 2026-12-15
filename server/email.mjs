// ─── Email delivery ──────────────────────────────────────────────────────────
//
// Two ways to send, picked by which settings are present:
//   1. BREVO_API_KEY: Brevo's HTTPS API. Use this on hosts that block SMTP
//      ports, such as Render's free plan (ports 25/465/587 are blocked there).
//   2. SMTP_HOST/SMTP_USER/SMTP_PASS: any SMTP server (Gmail, Brevo SMTP, …).
// Without either (development only) codes are printed to the server log.

import nodemailer from 'nodemailer'

const BREVO_API_URL = process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email'
const SEND_TIMEOUT_MS = 15_000

let transporter = null

function provider() {
  if (process.env.EMAIL_MODE === 'console') return null
  if (process.env.BREVO_API_KEY) return 'brevo'
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) return 'smtp'
  return null
}

function getTransporter() {
  if (transporter) return transporter
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    // Fail fast instead of hanging (a blocked port otherwise waits ~2 minutes
    // and the user just sees a gateway timeout).
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: SEND_TIMEOUT_MS,
  })
  return transporter
}

// "AcademyFlow <me@example.com>" → { name: 'AcademyFlow', email: 'me@example.com' }
export function parseSender(value) {
  const raw = String(value || '').trim()
  const match = /^(.*)<([^>]+)>$/.exec(raw)
  if (match) return { name: match[1].trim().replace(/^"|"$/g, '') || 'AcademyFlow', email: match[2].trim() }
  return { name: 'AcademyFlow', email: raw }
}

export function emailConfigured() {
  return provider() !== null
}

async function sendWithBrevo({ from, to, subject, text, html }) {
  const sender = parseSender(from)
  if (!sender.email) throw new Error('Set EMAIL_FROM (or SMTP_FROM) to a sender address verified in Brevo.')
  const response = await fetch(BREVO_API_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender, to: [{ email: to }], subject, textContent: text, htmlContent: html }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new Error(`Brevo returned ${response.status}: ${body.message || body.code || 'unknown error'}`)
  }
}

export async function sendVerificationEmail(to, code) {
  const mode = provider()
  const from = process.env.EMAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER || 'noreply@academyflow.local'

  const subject = 'AcademyFlow — Email Verification Code'
  const text = `Your AcademyFlow verification code is: ${code}\n\nThis code expires in 15 minutes. Do not share it with anyone.`
  const html = `
    <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;">
      <h2 style="color:#4f46e5;">AcademyFlow Verification</h2>
      <p>Your verification code is:</p>
      <p style="font-size:32px;font-weight:bold;letter-spacing:8px;color:#1e293b;">${code}</p>
      <p style="color:#64748b;font-size:14px;">This code expires in 15 minutes. Do not share it with anyone.</p>
    </div>
  `

  if (!mode) {
    console.log(`[AcademyFlow] Email not configured. Verification code for ${to}: ${code}`)
    return { sent: false, devCode: code }
  }

  if (mode === 'brevo') await sendWithBrevo({ from, to, subject, text, html })
  else await getTransporter().sendMail({ from, to, subject, text, html })
  return { sent: true }
}
