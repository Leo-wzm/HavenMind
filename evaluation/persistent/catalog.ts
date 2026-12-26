import cards from '../../knowledge/v3/cards.json'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { q } from '../../server/db'

// Count is derived from the reviewed corpus. A matching count is insufficient
// when an older index has changed content under the same ID.
export const catalogChunks = cards.reduce((sum, doc) => sum + doc.notes.length, 0)
export async function verifyCatalog() {
  const expected = cards.flatMap(({ notes, ...meta }) =>
    notes.map((note, i) => ({
      id: meta.id + '-' + i,
      doc: meta.id,
      revision: createHash('sha256')
        .update(JSON.stringify([meta, note]))
        .digest('hex'),
    })),
  )
  const actual = await q(
    "SELECT id,doc,data->>'revision' AS revision FROM knowledge WHERE active AND embedding IS NOT NULL",
  )
  assert.equal(actual.length, expected.length, 'Run the knowledge indexer before measuring')
  const byId = new Map(actual.map((r) => [r.id, r]))
  for (const row of expected) {
    const found = byId.get(row.id)
    assert(
      found && found.doc === row.doc && found.revision === row.revision,
      'Unexpected evidence revision: ' + row.id,
    )
  }
  return catalogChunks
}
