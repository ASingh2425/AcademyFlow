// ─── Data store ───────────────────────────────────────────────────────────────
//
// One document per record, in separate collections, with unique indexes and
// atomic single-document updates. Nothing reads or rewrites "the whole
// database" any more, so there is no 16 MB ceiling and no process-wide lock,
// and several API instances can run side by side.
//
// Two backends share one small Mongo-shaped API:
//   • MongoDB (production)
//   • an in-memory store persisted to a JSON file (local dev and tests)
// The local backend implements just the subset of Mongo the server uses.

import dotenv from 'dotenv'
import { MongoClient } from 'mongodb'
import { randomUUID } from 'crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'

dotenv.config()

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB_NAME = process.env.MONGODB_DB || 'academyflow'

export const COLLECTIONS = [
  'instructors',
  'students',
  'tests',
  'attempts',
  'submissions',
  'otps',
  'assets',
  'accommodations',
]

// Unique constraints, mirrored by Mongo indexes and enforced by the local store.
const UNIQUE = {
  instructors: [{ keys: ['id'] }, { keys: ['email'] }],
  students: [{ keys: ['id'] }, { keys: ['email'] }],
  tests: [{ keys: ['id'] }, { keys: ['codeLower'] }],
  attempts: [{ keys: ['id'] }, { keys: ['testId', 'studentId'], partial: { status: 'active' } }],
  submissions: [{ keys: ['id'] }, { keys: ['attemptId'] }],
  otps: [{ keys: ['key'] }],
  assets: [{ keys: ['id'] }],
  accommodations: [{ keys: ['instructorId', 'studentId'] }],
}

const SECONDARY = {
  tests: [{ ownerId: 1 }],
  attempts: [{ status: 1, expiresAt: 1 }, { studentId: 1 }],
  submissions: [{ testId: 1 }, { studentId: 1 }],
  accommodations: [{ studentId: 1 }],
}

export class DuplicateKeyError extends Error {
  constructor(collection, keys) {
    super(`Duplicate key in ${collection}: ${keys.join(', ')}`)
    this.code = 11000
  }
}

export function isDuplicateKey(error) {
  return error?.code === 11000
}

export function generateId(prefix) {
  return `${prefix}-${randomUUID()}`
}

// ─── Query helpers shared by the local backend ───────────────────────────────

function getPath(doc, path) {
  return path.split('.').reduce((value, key) => (value == null ? undefined : value[key]), doc)
}

function matchesValue(value, condition) {
  if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)) {
    return Object.entries(condition).every(([op, arg]) => {
      switch (op) {
        case '$eq': return matchesValue(value, arg)
        case '$ne': return !matchesValue(value, arg)
        case '$in': return arg.some((item) => matchesValue(value, item))
        case '$nin': return !arg.some((item) => matchesValue(value, item))
        case '$lt': return value != null && value < arg
        case '$lte': return value != null && value <= arg
        case '$gt': return value != null && value > arg
        case '$gte': return value != null && value >= arg
        case '$exists': return (value !== undefined) === Boolean(arg)
        default: throw new Error(`Unsupported operator ${op}`)
      }
    })
  }
  if (condition === null) return value === null || value === undefined
  return value === condition
}

export function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '$or') return condition.some((sub) => matches(doc, sub))
    if (key === '$and') return condition.every((sub) => matches(doc, sub))
    return matchesValue(getPath(doc, key), condition)
  })
}

function applyUpdate(doc, update) {
  const next = structuredClone(doc)
  for (const [op, fields] of Object.entries(update)) {
    for (const [key, value] of Object.entries(fields)) {
      switch (op) {
        case '$set': next[key] = structuredClone(value); break
        case '$unset': delete next[key]; break
        case '$inc': next[key] = (next[key] ?? 0) + value; break
        case '$push': {
          const items = value && typeof value === 'object' && '$each' in value ? value.$each : [value]
          next[key] = [...(next[key] ?? []), ...structuredClone(items)]
          break
        }
        default: throw new Error(`Unsupported update ${op}`)
      }
    }
  }
  return next
}

function project(doc, projection) {
  if (!doc) return doc
  const copy = structuredClone(doc)
  delete copy._id
  if (projection) {
    for (const [key, include] of Object.entries(projection)) if (!include) delete copy[key]
  }
  return copy
}

function sortDocs(docs, sort) {
  if (!sort) return docs
  const entries = Object.entries(sort)
  return [...docs].sort((a, b) => {
    for (const [key, dir] of entries) {
      const av = getPath(a, key)
      const bv = getPath(b, key)
      if (av === bv) continue
      return (av > bv ? 1 : -1) * dir
    }
    return 0
  })
}

// ─── Local (dev/test) backend ────────────────────────────────────────────────

class LocalCollection {
  constructor(name, store) {
    this.name = name
    this.store = store
  }

  get docs() {
    return this.store.data[this.name]
  }

  checkUnique(candidate, ignore) {
    for (const rule of UNIQUE[this.name] || []) {
      if (rule.partial && !matches(candidate, rule.partial)) continue
      if (rule.keys.some((key) => candidate[key] === undefined)) continue
      const clash = this.docs.some(
        (doc) =>
          doc !== ignore &&
          (!rule.partial || matches(doc, rule.partial)) &&
          rule.keys.every((key) => doc[key] === candidate[key])
      )
      if (clash) throw new DuplicateKeyError(this.name, rule.keys)
    }
  }

  async find(filter = {}, { sort, limit, projection } = {}) {
    let result = sortDocs(this.docs.filter((doc) => matches(doc, filter)), sort)
    if (limit) result = result.slice(0, limit)
    return result.map((doc) => project(doc, projection))
  }

  async findOne(filter = {}, options = {}) {
    return (await this.find(filter, { ...options, limit: 1 }))[0] ?? null
  }

  async countDocuments(filter = {}) {
    return this.docs.filter((doc) => matches(doc, filter)).length
  }

  async insertOne(doc) {
    const copy = structuredClone(doc)
    this.checkUnique(copy)
    this.docs.push(copy)
    this.store.persist()
    return { insertedId: copy.id }
  }

  async findOneAndUpdate(filter, update, { returnDocument = 'after' } = {}) {
    const index = this.docs.findIndex((doc) => matches(doc, filter))
    if (index < 0) return null
    const before = this.docs[index]
    const after = applyUpdate(before, update)
    this.checkUnique(after, before)
    this.docs[index] = after
    this.store.persist()
    return project(returnDocument === 'before' ? before : after)
  }

  async updateOne(filter, update, { upsert = false } = {}) {
    const updated = await this.findOneAndUpdate(filter, update)
    if (updated) return { matchedCount: 1, upsertedCount: 0 }
    if (!upsert) return { matchedCount: 0, upsertedCount: 0 }
    const seed = Object.fromEntries(Object.entries(filter).filter(([key, value]) => !key.startsWith('$') && (value === null || typeof value !== 'object')))
    await this.insertOne(applyUpdate(seed, update))
    return { matchedCount: 0, upsertedCount: 1 }
  }

  async updateMany(filter, update) {
    let count = 0
    this.store.data[this.name] = this.docs.map((doc) => {
      if (!matches(doc, filter)) return doc
      count++
      return applyUpdate(doc, update)
    })
    this.store.persist()
    return { matchedCount: count }
  }

  async deleteOne(filter) {
    const index = this.docs.findIndex((doc) => matches(doc, filter))
    if (index < 0) return { deletedCount: 0 }
    this.docs.splice(index, 1)
    this.store.persist()
    return { deletedCount: 1 }
  }

  async deleteMany(filter = {}) {
    const before = this.docs.length
    this.store.data[this.name] = this.docs.filter((doc) => !matches(doc, filter))
    this.store.persist()
    return { deletedCount: before - this.docs.length }
  }
}

class LocalStore {
  constructor(path) {
    this.path = path
    this.data = Object.fromEntries(COLLECTIONS.map((name) => [name, []]))
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, 'utf-8'))
      if (!raw.collections) {
        throw new Error(
          `${path} uses the old single-document format. Run: node scripts/migrate-to-collections.mjs`
        )
      }
      for (const name of COLLECTIONS) this.data[name] = raw.collections[name] ?? []
    }
  }

  persist() {
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 2, collections: this.data }, null, 2))
    renameSync(tmp, this.path)
  }
}

// ─── Mongo backend ───────────────────────────────────────────────────────────

class MongoCollection {
  constructor(collection) {
    this.collection = collection
  }

  async find(filter = {}, { sort, limit, projection } = {}) {
    let cursor = this.collection.find(filter, { projection: { _id: 0, ...(projection || {}) } })
    if (sort) cursor = cursor.sort(sort)
    if (limit) cursor = cursor.limit(limit)
    return cursor.toArray()
  }

  async findOne(filter = {}, { projection } = {}) {
    return this.collection.findOne(filter, { projection: { _id: 0, ...(projection || {}) } })
  }

  countDocuments(filter = {}) {
    return this.collection.countDocuments(filter)
  }

  async insertOne(doc) {
    await this.collection.insertOne({ ...doc })
    return { insertedId: doc.id }
  }

  findOneAndUpdate(filter, update, { returnDocument = 'after' } = {}) {
    return this.collection.findOneAndUpdate(filter, update, { returnDocument, projection: { _id: 0 } })
  }

  updateOne(filter, update, options = {}) {
    return this.collection.updateOne(filter, update, options)
  }

  updateMany(filter, update) {
    return this.collection.updateMany(filter, update)
  }

  deleteOne(filter) {
    return this.collection.deleteOne(filter)
  }

  deleteMany(filter = {}) {
    return this.collection.deleteMany(filter)
  }
}

async function ensureIndexes(database) {
  for (const name of COLLECTIONS) {
    const collection = database.collection(name)
    for (const rule of UNIQUE[name] || []) {
      const spec = Object.fromEntries(rule.keys.map((key) => [key, 1]))
      await collection.createIndex(spec, {
        unique: true,
        ...(rule.partial ? { partialFilterExpression: rule.partial } : {}),
      })
    }
    for (const spec of SECONDARY[name] || []) await collection.createIndex(spec)
  }
  // Expired one-time codes are removed by Mongo automatically.
  await database.collection('otps').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
}

// ─── Connection ──────────────────────────────────────────────────────────────

export const db = {}
let mongoClient = null
export let storeKind = 'none'

export async function connectStore({ mongoUri = process.env.MONGODB_URI, local = process.env.DATA_STORE === 'local' } = {}) {
  if (mongoUri && !local) {
    mongoClient = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000 })
    await mongoClient.connect()
    const database = mongoClient.db(DB_NAME)
    await ensureIndexes(database)
    for (const name of COLLECTIONS) db[name] = new MongoCollection(database.collection(name))
    storeKind = 'mongo'
    return storeKind
  }
  const path = process.env.DATA_PATH ? resolve(process.env.DATA_PATH) : join(__dirname, 'data.local.json')
  const store = new LocalStore(path)
  for (const name of COLLECTIONS) db[name] = new LocalCollection(name, store)
  storeKind = 'local'
  return storeKind
}

export async function closeStore() {
  await mongoClient?.close()
}
