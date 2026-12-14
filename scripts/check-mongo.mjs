// Connectivity check: prints document counts per collection (never the data itself).
import { closeStore, COLLECTIONS, connectStore, db } from '../server/store.mjs'

try {
  const kind = await connectStore()
  console.log(`connected: ${kind}`)
  for (const name of COLLECTIONS) console.log(`${name}: ${await db[name].countDocuments()}`)
} catch (error) {
  console.error('error:', error.message)
  process.exitCode = 1
} finally {
  await closeStore()
}
