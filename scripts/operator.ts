import { db, q } from '../server/db'
// Local administrator only. No public sign-up may set this flag.
try {
  const [, , cmd, handle] = process.argv
  if (!['grant', 'revoke'].includes(cmd) || !handle)
    throw Error('Expected grant or revoke and a local account handle')
  const rows = await q(
    'INSERT INTO operators(account,enabled) SELECT id,$2 FROM accounts WHERE handle=$1 ON CONFLICT(account) DO UPDATE SET enabled=excluded.enabled RETURNING enabled',
    [handle, cmd === 'grant'],
  )
  if (!rows.length) throw Error('Unknown account')
  console.log('Local inbox permission updated')
} finally {
  await db.end()
}
