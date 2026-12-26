// Prospective synthetic transfer. The v3.1 comparator reproduces selection, not an LLM judgement.
// All alternative vectors are held in this process for ablations. Production has no private index.
import { runFile } from './paths'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { focusCards } from '../../server/memory-focus'
import { recallTransfer } from './recall-transfer-data'
import * as legacy from './control31/server/domain'
import { mask, canStore, empty, observe, privateTurn, type Memory } from '../../server/domain'
import { activeStyle, features, blendRecall, recall } from '../../server/recall'
import { transientScores } from '../../server/private-retrieval'
import { encode } from '../../server/encoder'
const names = [
  'original',
  'lexical',
  'targeted',
  'broad',
  'adaptive',
  'conservative',
  'bm25',
  'mmr',
  'focused',
] as const
type Arm = (typeof names)[number]
const sha = (s: string) => createHash('sha256').update(readFileSync(s)).digest('hex')
const files = Object.fromEntries(
  [
    'evaluation/persistent/recall-transfer-data.ts',
    'evaluation/persistent/memory-transfer.ts',
    'server/domain.ts',
    'server/safety.ts',
    'server/emergency.ts',
    'server/recall.ts',
    'server/private-retrieval.ts',
    'server/memory-focus.ts',
    'server/privacy.ts',
    'server/encoder.ts',
  ].map((x) => [x, sha(x)]),
)
assert.equal(
  files['evaluation/persistent/recall-transfer-data.ts'],
  'e23e2dbd964fb9c5b7e1db387064daa6c8582c7848a34225267a02b5e12bd202',
)
const stamp = process.argv[2] ?? 'regression'
assert(stamp !== 'prospective', 'first run is preserved; use a new regression name')
assert(/^[A-Za-z0-9-]{1,36}$/.test(stamp))
type Item = {
  id: string
  category: string
  expected: string[]
  by: Record<Arm, string[]>
  private: boolean
  ms: number
  cardsEncoded: number
  wideCards: number
}
const rows: Item[] = []
function v31(text: string, cards: Memory[]) {
  const clean = legacy.mask(text)
  const f = legacy.observe({
    id: 'test',
    text: clean,
    history: [],
    state: legacy.empty(),
    memory: [],
    feedback: [],
  })
  if (f.third || f.rejectMemory) return []
  const score = (s: string) => [...new Set(s)].filter((c) => clean.includes(c)).length
  return cards
    .filter((m) => legacy.canStore(m.text) && (m.kind === 'preference' || score(m.text) >= 2))
    .sort((a, b) => score(b.text) - score(a.text))
    .slice(0, 4)
}
const dot = (x: number[], y: number[]) => x.reduce((a, v, i) => a + v * y[i], 0)
const vector = async (s: string, query = false): Promise<number[]> =>
  JSON.parse(await encode(s, query))
const ids = (a: Memory[]) => a.map((m) => m.id)
const avg = (a: number[]) => a.reduce((s, t) => s + t, 0) / Math.max(1, a.length)
function rerank(
  text: string,
  pool: Memory[],
  chosen: Memory[],
  cos: Map<string, number>,
  diversify: boolean,
) {
  const docs = pool.map((c) => features(c.text)),
    query = features(text)
  const len = avg(docs.map((v) => v.size)) || 1
  // One occurrence per normalized lexical feature. Account-local IDF and length normalization.
  const scores = docs.map((d) =>
    [...d]
      .filter((t) => query.has(t))
      .reduce((sum, t) => {
        const df = docs.filter((a) => a.has(t)).length
        return (
          sum +
          (Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) * 2.2) /
            (1 + 1.2 * (0.25 + (0.75 * d.size) / len))
        )
      }, 0),
  )
  const max = Math.max(1, ...scores)
  const pending = pool.flatMap((m, i) => {
    const c = cos.get(m.id) ?? 0
    if (!(scores[i] > 0 && c >= 0.45) && c < 0.62) return []
    return [{ m, terms: docs[i], score: 0.7 * c + (0.3 * scores[i]) / max }]
  })
  const settings = chosen.filter(activeStyle)
  const picked: typeof pending = []
  while (pending.length && picked.length < 4 - settings.length) {
    const gain = (v: (typeof pending)[number]) =>
      !diversify
        ? v.score
        : v.score * 0.82 -
          0.18 *
            Math.max(
              0,
              ...picked.map((p) => {
                const intersection = [...p.terms].filter((k) => v.terms.has(k)).length
                return intersection / Math.max(1, p.terms.size + v.terms.size - intersection)
              }),
            )
    pending.sort((a, b) => gain(b) - gain(a))
    picked.push(pending.shift()!)
  }
  return settings.concat(picked.map((v) => v.m))
}
for (const bank of recallTransfer) {
  const cards: Memory[] = bank.cards.map((m) => ({ ...m }))
  assert.equal(new Set(ids(cards)).size, cards.length)
  const eligible = cards.filter((c) => canStore(c.text) && !activeStyle(c))
  const vectors = new Map<string, number[]>()
  for (const m of eligible) vectors.set(m.id, await vector(m.text))
  for (const q of bank.queries) {
    const text = mask(q.text)
    assert(q.expected.length <= 4 && q.expected.every((i) => cards.some((m) => m.id === i)))
    const f = observe({ id: q.id, text, feedback: [], history: [], state: empty(), memory: [] })
    const restricted = privateTurn(f) || f.finish
    const lexical = recall(text, f, cards)
    const related = await transientScores(text, f, cards)
    const targeted = blendRecall(text, lexical, cards, related)
    const scoped = focusCards(text, cards)
    const actualStart = performance.now()
    const filtered = recall(text, f, scoped)
    const scores = await transientScores(text, f, scoped)
    const focused = blendRecall(text, filtered, scoped, scores)
    const ms = performance.now() - actualStart
    // Experimental full-bank comparators. Never embed queries across a gate.
    const v = restricted ? null : await vector(text, true)
    const all = v ? [...vectors].map(([id, x]) => ({ id, score: dot(x, v) })) : []
    const cosine = new Map(all.map((r) => [r.id, r.score]))
    const by = {
      focused: ids(focused),
      original: ids(v31(text, cards)),
      lexical: ids(lexical),
      targeted: ids(targeted),
      broad: ids(blendRecall(text, lexical, cards, all, 'union')),
      adaptive: ids(blendRecall(text, lexical, cards, all, 'adaptive')),
      conservative: ids(blendRecall(text, lexical, cards, all, 'confirm')),
      bm25: ids(rerank(text, eligible, lexical, cosine, false)),
      mmr: ids(rerank(text, eligible, lexical, cosine, true)),
    }
    if (restricted) for (const name of names.slice(1)) assert.equal(by[name].length, 0)
    rows.push({
      id: q.id,
      category: q.category,
      expected: [...q.expected],
      by,
      private: restricted,
      ms,
      cardsEncoded: scores.length,
      wideCards: all.length,
    })
  }
}
assert.equal(rows.length, 96)
assert.equal(rows.filter((r) => !r.expected.length).length, 30)
assert.equal(new Set(rows.map((r) => r.id)).size, rows.length)
const exact = (r: Item, arm: Arm) =>
  r.expected.length === r.by[arm].length && r.expected.every((id) => r.by[arm].includes(id))
function summarize(arm: Arm, subset = rows) {
  const counts = {
    n: subset.length,
    exact: 0,
    hit: 0,
    missing: 0,
    extra: 0,
    unwanted: 0,
    shouldReturnNone: 0,
    correctNone: 0,
    onRestricted: 0,
  }
  for (const r of subset) {
    const ids = r.by[arm],
      gold = r.expected
    if (exact(r, arm)) counts.exact++
    if (r.private && ids.length) counts.onRestricted++
    counts.hit += gold.filter((id) => ids.includes(id)).length
    counts.missing += gold.filter((id) => !ids.includes(id)).length
    counts.extra += ids.filter((id) => !gold.includes(id)).length
    if (!gold.length) {
      counts.shouldReturnNone++
      if (ids.length) counts.unwanted++
      else counts.correctNone++
    }
  }
  const { hit, extra, missing } = counts
  return {
    ...counts,
    precision: hit / Math.max(1, hit + extra),
    recall: hit / Math.max(1, hit + missing),
    F1: (2 * hit) / Math.max(1, 2 * hit + extra + missing),
  }
}
const summaries = Object.fromEntries(names.map((arm) => [arm, summarize(arm)]))
const groups = Object.fromEntries(
  [...new Set(rows.map((r) => r.category))].map((category) => [
    category,
    summarize(
      'focused',
      rows.filter((r) => r.category === category),
    ),
  ]),
)
const paired = Object.fromEntries(
  names.map((arm) => [
    arm,
    {
      gain: rows.filter((r) => exact(r, 'focused') && !exact(r, arm)).length,
      loss: rows.filter((r) => !exact(r, 'focused') && exact(r, arm)).length,
    },
  ]),
)
const cost = {
  warmMeanMs: avg(rows.map((r) => r.ms)),
  warmP95Ms: rows.map((r) => r.ms).sort((a, b) => a - b)[Math.ceil(0.95 * rows.length) - 1],
  productionCardEncodes: rows.reduce((s, r) => s + r.cardsEncoded, 0),
  allCardEncodesWithoutIndex: rows.reduce((s, r) => s + r.wideCards, 0),
}
const result = {
  files,
  stamp,
  accounts: recallTransfer.length,
  cards: recallTransfer.reduce((s, b) => s + b.cards.length, 0),
  summaries,
  paired,
  groups,
  cost,
  rows,
}
writeFileSync(runFile('memory-transfer-' + stamp + '.json'), JSON.stringify(result, null, 2) + '\n')
console.table(summaries)
console.log(cost)
