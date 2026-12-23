import { readFileSync } from 'node:fs'
import { db, q } from '../server/db'
import { index } from './index'
try {
  const [info] = await q('SELECT current_database() AS name')
  if (info.name !== 'havenmind_v3') throw Error('wrong database')
  await q(readFileSync('server/schema.sql', 'utf-8'))
  await index()
} finally {
  await db.end()
}
