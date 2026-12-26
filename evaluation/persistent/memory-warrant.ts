// Compare the already-calibrated mandatory, optional and abstaining policies.
// "first" remains frozen. Reading public and private sources is never necessary here.
import { runFile } from './paths'
import { createHash } from 'node:crypto'
import { privacyBanks } from './memory-consent-cases'
import { limitPersonalContext, needsPersonalContext } from '../../server/memory-gate'
import { strict as assert } from 'node:assert'
import { readFileSync, writeFileSync } from 'node:fs'
import { focusCards } from '../../server/memory-focus'
import { recall, blendRecall, activeStyle } from '../../server/recall'
import { transientScores } from '../../server/private-retrieval'
import { empty, mask, observe, privateTurn, type Memory } from '../../server/domain'
import { banks as dev, samples as devQ } from './memory-check'
import { banks as shadow, samples as shadowQ } from './memory-blind'
import { validationMemory } from './validation-memory'
import { recallTransfer } from './recall-transfer-data'
const hash = (s: Buffer) => createHash('sha256').update(s).digest('hex')
const files = Object.fromEntries(
  [
    'server/memory-gate.ts',
    'server/memory-focus.ts',
    'server/recall.ts',
    'server/domain.ts',
    'server/privacy.ts',
    'server/private-retrieval.ts',
    'server/support-intent.ts',
    'evaluation/persistent/memory-consent-cases.ts',
    'evaluation/persistent/memory-warrant.ts',
  ].map((n) => [n, hash(readFileSync(n))]),
)
assert.equal(
  files['evaluation/persistent/memory-consent-cases.ts'],
  '153be810c891d02e0c55530e8d1b150f758633366abd1727866a93f4ea199960',
)
const tag = process.argv[2] ?? 'regression'
assert(/^[a-z0-9-]{1,24}$/.test(tag))
const dest = runFile('memory-warrant-' + tag + '.json')
const modes = ['previous', 'explicit', 'gated', 'lexicalOutage', 'gatedOutage'] as const
type Mode = (typeof modes)[number]
type Test = {
  id: string
  text: string
  expected: readonly string[]
  cards: readonly Memory[]
  category?: string
}
type Row = {
  set: string
  category?: string
  id: string
  restricted: boolean
  encoded: number
  expected: readonly string[]
  by: Record<Mode, string[]>
}
const tests: Record<string, Test[]> = {
  fresh: privacyBanks.flatMap((b) => b.queries.map((q) => ({ ...q, cards: b.cards }))),
  calibration: [
    ...devQ.map((q) => ({ ...q, cards: dev[q.owner] })),
    ...shadowQ.map((q) => ({ ...q, cards: shadow[q.owner] })),
    ...validationMemory.flatMap((b) => b.queries.map((q) => ({ ...q, cards: b.cards }))),
  ],
  transfer: recallTransfer.flatMap((b) => b.queries.map((q) => ({ ...q, cards: b.cards }))),
}
const rows: Row[] = []
const ids = (cards: Memory[]) => cards.map((c) => c.id)
for (const [set, samples] of Object.entries(tests))
  for (const q of samples) {
    const text = mask(q.text)
    const f = observe({ id: q.id, text, state: empty(), memory: [], history: [], feedback: [] })
    const eligible = focusCards(text, [...q.cards])
    const local = recall(text, f, eligible)
    const scores = await transientScores(text, f, eligible)
    const normal = blendRecall(text, local, eligible, scores)
    const explicit =
      /回顾|提过|之前|上次|那天|最初|上回|前次|以前|过去|当时|当初|记得|说过|原先|忘了|来着|惯用|什么.{0,6}(?:目标|经验|方法)|我.{0,7}(?:偏好|曾经|打算过|习惯|哪种)|曾经/.test(
        text,
      )
    const by = {
      previous: ids(normal),
      explicit: ids(normal.filter((c) => activeStyle(c) || explicit)),
      gated: ids(limitPersonalContext(text, normal, scores)),
      lexicalOutage: ids(local),
      gatedOutage: ids(limitPersonalContext(text, local, [])),
    }
    assert(by.gated.every((i) => by.previous.includes(i)))
    assert(by.gatedOutage.every((i) => by.lexicalOutage.includes(i)))
    for (const i of q.expected) assert(q.cards.some((c) => c.id === i))
    rows.push({
      id: q.id,
      set,
      category: q.category,
      restricted: privateTurn(f),
      encoded: needsPersonalContext(text) ? scores.length : 0,
      expected: q.expected,
      by,
    })
  }
assert.equal(tests.fresh.length, 64)
assert.equal(rows.length, 304)
function stats(data: Row[], arm: Mode) {
  let hit = 0,
    extra = 0,
    missing = 0,
    empty = 0,
    unwanted = 0,
    exact = 0,
    blockedRead = 0
  for (const r of data) {
    const got = r.by[arm],
      h = got.filter((s) => r.expected.includes(s)).length
    if (!r.expected.length) {
      empty++
      if (got.length) unwanted++
    }
    if (r.restricted && got.length) blockedRead++
    if (h === got.length && h === r.expected.length) exact++
    hit += h
    extra += got.length - h
    missing += r.expected.length - h
  }
  return {
    n: data.length,
    exact,
    hit,
    extra,
    missing,
    empty,
    unwanted,
    blockedRead,
    precision: hit / (hit + extra) || 0,
    recall: hit / (hit + missing) || 0,
  }
}
const summary = (data: Row[]) => Object.fromEntries(modes.map((m) => [m, stats(data, m)]))
const report = {
  seen: summary(rows.filter((r) => r.set !== 'fresh')),
  fresh: summary(rows.filter((r) => r.set === 'fresh')),
  transfer: summary(rows.filter((r) => r.set === 'transfer')),
  groups: Object.fromEntries(
    ['near_miss', 'refusal', 'explicit', 'implicit'].map((k) => [
      k,
      summary(rows.filter((t) => t.set === 'fresh' && t.category === k)),
    ]),
  ),
}
writeFileSync(
  dest,
  JSON.stringify(
    {
      tag,
      files,
      scope:
        'Synthetic with isolated owners. Outage is result suppression with zero scores. Explicit intent proxy uses lexical cues. No requests to a remote model.',
      report,
      rows,
    },
    null,
    2,
  ) + '\n',
  { flag: tag === 'first' ? 'wx' : 'w' },
)
console.table(report.fresh)
console.table(report.seen)
