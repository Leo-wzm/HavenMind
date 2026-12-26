// Download only the pinned public originals. Don't silently replace the reviewed snapshot.
import { createHash } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import cards from '../../knowledge/v3/cards.json'
const sum = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const online = process.argv.includes('--download')
const root = 'knowledge/v3/originals'
mkdirSync(root, { recursive: true })
for (const [i, item] of cards.entries()) {
  const path = root + '/' + i + '.html'
  if (!/^https:\/\/www\.(nimh\.nih\.gov|nhs\.uk)\//.test(item.url)) throw Error('Unknown publisher')
  if (existsSync(path) && sum(readFileSync(path)) !== item.sha256)
    throw Error('Unexpected local file: ' + item.id)
  if (online || !existsSync(path)) {
    const resp = await fetch(item.url, { redirect: 'error', signal: AbortSignal.timeout(20000) })
    if (!resp.ok) throw Error(item.id + ' ' + resp.status)
    const b = Buffer.from(await resp.arrayBuffer())
    if (sum(b) !== item.sha256) {
      const change = root + '/' + i + '.' + sum(b).slice(0, 10) + '.pending.html'
      if (!existsSync(change)) writeFileSync(change, b, { flag: 'wx' })
      console.warn('Changed upstream; inspect before publishing:', item.id)
      process.exitCode = 1
      continue
    }
    if (!existsSync(path)) writeFileSync(path, b, { flag: 'wx' })
  }
  console.log('Verified', item.id, item.source, item.notes.length)
}
