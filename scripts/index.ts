import { db, q, tx } from '../server/db'
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { encode } from '../server/encoder'
import { pathToFileURL } from 'node:url'
export async function index() {
  const cards = JSON.parse(readFileSync('knowledge/v3/cards.json', 'utf8'))
  const rows: string[][] = []
  for (const [i, c] of cards.entries()) {
    const file = 'knowledge/v3/originals/' + i + '.html'
    if (
      existsSync(file) &&
      createHash('sha256').update(readFileSync(file)).digest('hex') !== c.sha256
    )
      throw Error('source changed: ' + c.id)
    if (!['www.nhs.uk', 'www.nimh.nih.gov'].includes(new URL(c.url).hostname))
      throw Error('untrusted source')
    const { notes, ...meta } = c
    for (const [n, note] of notes.entries()) {
      const vec = await encode([c.title, note.tags, note.text].join(' '))
      rows.push([
        c.id + '-' + n,
        c.id,
        JSON.stringify({
          ...meta,
          ...note,
          revision: createHash('sha256')
            .update(JSON.stringify([meta, note]))
            .digest('hex'),
        }),
        vec,
      ])
    }
  }
  await tx(async (c) => {
    await q('UPDATE knowledge SET active=false', [], c)
    for (const row of rows)
      await q(
        'INSERT INTO knowledge(id,doc,data,embedding) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET active=true,data=excluded.data,embedding=excluded.embedding',
        row,
        c,
      )
  })
  console.log('Published', rows.length, 'chunks from', cards.length, 'sources')
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  try {
    await index()
  } finally {
    await db.end()
  }
