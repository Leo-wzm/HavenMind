import { retrieve } from '../../server/knowledge'
import { db, uid } from '../../server/db'
import { closeCache } from '../../server/cache'
import assert from 'node:assert/strict'
try {
  if (!process.env.REDIS_URL) throw Error('Run inside worker')
  const query = '睡眠质量 白天困倦 ' + uid().slice(0, 6)
  const a = await retrieve(query),
    b = await retrieve(query)
  assert.equal(a[0]?.cache, 'miss')
  assert.equal(b[0]?.cache, 'hit')
  closeCache()
  process.env.REDIS_URL = 'redis://127.0.0.1:1'
  const c = await retrieve(query)
  assert.equal(c[0]?.cache, 'bypass')
  assert.deepEqual(
    a.map((x) => x.id),
    c.map((x) => x.id),
  )
  console.log('Redis miss, hit, refused connection and pgvector fallback passed')
} finally {
  closeCache()
  await db.end()
}
