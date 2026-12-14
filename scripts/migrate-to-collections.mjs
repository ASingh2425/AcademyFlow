// One-time migration from the old single-document store (v1) to collections (v2).
//
//   MIGRATE_OWNER_EMAIL=you@school.edu node scripts/migrate-to-collections.mjs
//
// Reads the old data from MongoDB (`store` collection, _id "main") when
// MONGODB_URI is set, otherwise from server/data.json (or OLD_DATA_PATH).
// Writes into the new collections (Mongo, or server/data.local.json).
// All existing tests are given to the instructor account for MIGRATE_OWNER_EMAIL,
// which is created if needed. The old data is left untouched.

import { existsSync, readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { MongoClient } from 'mongodb'
import { closeStore, connectStore, db, generateId, isDuplicateKey } from '../server/store.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ownerEmail = String(process.env.MIGRATE_OWNER_EMAIL || '').trim().toLowerCase()
const force = process.argv.includes('--force')
const IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/=]+)$/

if (!ownerEmail) {
  console.error('Set MIGRATE_OWNER_EMAIL to the instructor who should own the existing tests.')
  process.exit(1)
}

async function readOld() {
  if (process.env.MONGODB_URI && process.env.DATA_STORE !== 'local') {
    const client = new MongoClient(process.env.MONGODB_URI)
    await client.connect()
    const doc = await client.db(process.env.MONGODB_DB || 'academyflow').collection('store').findOne({ _id: 'main' })
    await client.close()
    return doc
  }
  const path = process.env.OLD_DATA_PATH ? resolve(process.env.OLD_DATA_PATH) : join(__dirname, '..', 'server', 'data.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : null
}

async function moveImage(value, ownerId) {
  const match = IMAGE_RE.exec(value || '')
  if (!match) return value || ''
  const id = generateId('asset')
  await db.assets.insertOne({
    id, ownerId, mime: `image/${match[1] === 'jpg' ? 'jpeg' : match[1]}`,
    size: Buffer.from(match[2], 'base64').length, data: match[2], createdAt: new Date().toISOString(),
  })
  return `/api/assets/${id}`
}

const old = await readOld()
if (!old) {
  console.log('No old data found; nothing to migrate.')
  process.exit(0)
}

await connectStore()
if ((await db.tests.countDocuments()) > 0 && !force) {
  console.error('New collections already contain tests. Re-run with --force to merge anyway.')
  process.exit(1)
}

let owner = await db.instructors.findOne({ email: ownerEmail })
if (!owner) {
  owner = { id: generateId('instructor'), email: ownerEmail, name: process.env.MIGRATE_OWNER_NAME || ownerEmail.split('@')[0], createdAt: new Date().toISOString() }
  await db.instructors.insertOne(owner)
}

const counts = { tests: 0, students: 0, attempts: 0, submissions: 0, accommodations: 0, skipped: 0 }
const insert = async (collection, doc) => {
  try {
    await db[collection].insertOne(doc)
    counts[collection]++
  } catch (error) {
    if (!isDuplicateKey(error)) throw error
    counts.skipped++
  }
}

for (const test of old.tests ?? []) {
  for (const question of test.questions ?? []) {
    question.imageUrl = await moveImage(question.imageUrl, owner.id)
    if (Array.isArray(question.optionImages)) {
      question.optionImages = await Promise.all(question.optionImages.map((img) => moveImage(img, owner.id)))
    }
  }
  const now = new Date().toISOString()
  await insert('tests', { ...test, ownerId: owner.id, codeLower: String(test.code).toLowerCase(), createdAt: test.createdAt ?? now, updatedAt: now })
}

for (const student of old.students ?? []) {
  const { extraTimeMinutes, ...rest } = student
  await insert('students', { ...rest, email: String(student.email).toLowerCase() })
  if (extraTimeMinutes) {
    await insert('accommodations', { instructorId: owner.id, studentId: student.id, extraTimeMinutes, updatedAt: new Date().toISOString() })
  }
}

for (const attempt of old.attempts ?? []) await insert('attempts', attempt)

for (const submission of old.submissions ?? []) {
  const attempt = (old.attempts ?? []).find(
    (a) => a.testId === submission.testId && a.studentId === submission.studentId && a.status === 'submitted'
  )
  await insert('submissions', { ...submission, attemptId: submission.attemptId ?? attempt?.id ?? `legacy-${submission.id}` })
}

console.log(`Migrated into ${owner.email}'s account:`, counts)
console.log('Old data was not modified. Once you have checked the app, you can delete it.')
await closeStore()
