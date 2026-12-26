import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import cards from '../../knowledge/v3/cards.json'
import { db } from '../../server/db'
import { classify } from '../../server/session'
import { requestedTopic } from '../../server/requested-topic'
import { retrieve } from '../../server/knowledge'
import { verifyCatalog } from '../persistent/catalog'
import { reserveSupport } from '../persistent/reserve-support'

test('reviewed public claims retain linked official sources and local snapshots', () => {
  for (const [id, fragment] of [
    ['K17', 'difficulty concentrating'],
    ['K18', 'try not to force sleep'],
    ['K1', 'walking every day can boost your mood'],
  ]) {
    const index = cards.findIndex((c) => c.id === id)
    assert(index >= 0)
    const doc = cards[index]
    const bytes = readFileSync('knowledge/v3/originals/' + index + '.html')
    assert.equal(createHash('sha256').update(bytes).digest('hex'), doc.sha256)
    const text = bytes
      .toString('utf8')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .toLowerCase()
    assert(text.includes(fragment), id)
    const url = new URL(doc.url)
    assert.equal(url.protocol, 'https:')
    assert(['www.nhs.uk', 'www.nimh.nih.gov'].includes(url.hostname))
  }
})
test('evidence requests are admitted and retrieve the particular supporting passage', async () => {
  const passages: Record<string, string> = {
    'rs-09': 'K17-0',
    'rs-10': 'K3-0',
    'rs-11': 'K18-0',
    'rs-12': 'K1-0',
  }
  const examples = reserveSupport.filter((r) => r.kind === 'evidence')
  assert.equal(examples.length, 4)
  try {
    await verifyCatalog()
    for (const example of examples) {
      const f = classify(example.text)
      assert(f.knowledge && !f.listen && !f.declineLookup, example.id)
      const query = requestedTopic(example.text)
      assert(query)
      const chosen = await retrieve(query)
      assert.equal(chosen[0]?.id, passages[example.id], example.id)
      assert(chosen[0]?.revision && chosen[0]?.sha256)
    }
  } finally {
    await db.end()
  }
})
