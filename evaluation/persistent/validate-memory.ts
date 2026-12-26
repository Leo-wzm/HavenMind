import { runFile } from './paths'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { focusCards } from '../../server/memory-focus'
import { validationMemory } from './validation-memory'
import { empty, observe, mask, type Memory } from '../../server/domain'
import { transientScores } from '../../server/private-retrieval'
import { blendRecall, recall } from '../../server/recall'
import * as legacy from './control31/server/domain'
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const files = Object.fromEntries(
  [
    'evaluation/persistent/validation-memory.ts',
    'server/recall.ts',
    'server/memory-focus.ts',
    'server/safety.ts',
    'server/emergency.ts',
    'server/privacy.ts',
    'server/domain.ts',
    'server/private-retrieval.ts',
    'server/encoder.ts',
  ].map((p) => [p, sha(p)]),
)
assert.equal(
  files['evaluation/persistent/validation-memory.ts'],
  '3786f5f7d5ca1927baf1473e99eb55f50c9ebe8c29321f158cb15866a3a4aa44',
)
function oldSelection(text: string, cards: Memory[]) {
  const clean = legacy.mask(text)
  const f = legacy.observe({
    text: clean,
    id: 'synthetic',
    history: [],
    feedback: [],
    state: legacy.empty(),
    memory: [],
  })
  if (f.third || f.rejectMemory) return []
  const score = (s: string) => [...new Set(s)].filter((c) => clean.includes(c)).length
  return cards
    .filter((c) => legacy.canStore(c.text) && (c.kind === 'preference' || score(c.text) >= 2))
    .sort((a, b) => score(b.text) - score(a.text))
    .slice(0, 4)
}
const methods = ['original', 'lexical', 'targeted', 'focused'] as const
type Arm = (typeof methods)[number]
type Row = {
  id: string
  expected: string[]
  by: Record<Arm, string[]>
  encoded: number
  ms: number
}
const rows: Row[] = []
for (const owner of validationMemory) {
  const cards = owner.cards
  assert.equal(cards.length, 6)
  assert.equal(new Set(cards.map((m) => m.id)).size, cards.length)
  for (const q of owner.queries) {
    assert(q.expected.length <= 4 && q.expected.every((id) => cards.some((c) => c.id === id)))
    const text = mask(q.text)
    const f = observe({ text, id: q.id, history: [], feedback: [], memory: [], state: empty() })
    const start = performance.now()
    const current = recall(text, f, cards)
    const scores = await transientScores(text, f, cards)
    const chosen = blendRecall(text, current, cards, scores, 'targeted')
    const scoped = focusCards(text, cards)
    const filtered = recall(text, f, scoped)
    const measure = scoped.length === cards.length ? scores : await transientScores(text, f, scoped)
    const focused = blendRecall(text, filtered, scoped, measure)
    const ms = performance.now() - start
    const ids = (cs: Memory[]) => cs.map((c) => c.id)
    rows.push({
      id: q.id,
      expected: q.expected,
      by: {
        original: ids(oldSelection(q.text, cards)),
        lexical: ids(current),
        targeted: ids(chosen),
        focused: ids(focused),
      },
      encoded: scores.length,
      ms,
    })
  }
}
assert.equal(rows.length, 48)
function describe(m: Arm) {
  let exact = 0,
    hit = 0,
    extra = 0,
    missing = 0,
    expectNone = 0,
    returnedDespiteExpectNone = 0
  for (const row of rows) {
    const got = row.by[m]
    const n = row.expected.filter((id) => got.includes(id)).length
    if (n === got.length && n === row.expected.length) exact++
    if (!row.expected.length) {
      expectNone++
      if (got.length) returnedDespiteExpectNone++
    }
    hit += n
    extra += got.length - n
    missing += row.expected.length - n
  }
  return {
    n: rows.length,
    exact,
    hit,
    extra,
    missing,
    expectNone,
    returnedDespiteExpectNone,
    precision: hit / (hit + extra),
    recall: hit / (hit + missing),
    f1: (2 * hit) / (2 * hit + extra + missing),
  }
}
const metrics = Object.fromEntries(methods.map((m) => [m, describe(m)]))
const lat = rows.map((r) => r.ms).sort((a, b) => a - b)
const out = {
  files,
  scope:
    'Frozen synthetic transfer set. Same preselected, active, eligible cards per fictional account. No real user data. Matching a card is not the same as correctly applying it in a reply.',
  metrics,
  encodedQueries: rows.filter((r) => r.encoded).length,
  p95ms: lat[Math.ceil(0.95 * lat.length) - 1],
  rows,
}
writeFileSync(runFile('verify-memory.json'), JSON.stringify(out, null, 2))
console.log(JSON.stringify(metrics))
