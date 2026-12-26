// Component-only regression on four *seen* synthetic sets. No LLM calls or user accounts.
import { runFile } from './paths'
import { strict as assert } from 'node:assert'
import { writeFileSync } from 'node:fs'
import { banks as dev, samples as devQ } from './memory-check'
import { banks as shadow, samples as shadowQ } from './memory-blind'
import { validationMemory } from './validation-memory'
import { recallTransfer } from './recall-transfer-data'
import { focusCards } from '../../server/memory-focus'
import { recall, blendRecall } from '../../server/recall'
import { transientScores } from '../../server/private-retrieval'
import { empty, mask, observe, type Memory } from '../../server/domain'
type Sample = { cards: Memory[]; id: string; text: string; expected: readonly string[] }
const sets: Record<string, Sample[]> = {
  development: devQ.map((q) => ({ ...q, cards: dev[q.owner] })),
  second: shadowQ.map((q) => ({ ...q, cards: shadow[q.owner] })),
  validation: validationMemory.flatMap((b) =>
    b.queries.map((q) => ({ ...q, cards: [...b.cards] })),
  ),
  transfer: recallTransfer.flatMap((b) => b.queries.map((q) => ({ ...q, cards: [...b.cards] }))),
}
const arms = ['lexical', 'targeted', 'focus', 'strict', 'focusedStrict', 'intent'] as const
type Arm = (typeof arms)[number]
type Result = {
  id: string
  dataset: string
  expected: readonly string[]
  got: Record<Arm, string[]>
  encodes: number
  narrowEncodes: number
  narrowed: boolean
}
const rows: Result[] = []
const ids = (x: Memory[]) => x.map((c) => c.id)
for (const [dataset, samples] of Object.entries(sets)) {
  for (const { cards, id, text: raw, expected } of samples) {
    const text = mask(raw)
    const f = observe({ id, text, state: empty(), memory: [], feedback: [], history: [] })
    const lexical = recall(text, f, cards)
    const scores = await transientScores(text, f, cards)
    const focused = focusCards(text, cards)
    const narrowed = focused.length !== cards.length
    const other = narrowed ? await transientScores(text, f, focused) : scores
    const subset = narrowed ? recall(text, f, focused) : lexical
    const choose = (strict: boolean, focus: boolean) => {
      const list = focus ? other : scores
      const eligible = focus ? focused : cards
      // Confirm cross-channel matches without looking at all cards.
      return ids(
        blendRecall(
          text,
          focus ? subset : lexical,
          eligible,
          list,
          strict ? 'confirm' : 'targeted',
        ),
      )
    }
    const got = {
      lexical: ids(lexical),
      targeted: choose(false, false),
      focus: choose(false, true),
      strict: choose(true, false),
      focusedStrict: choose(true, true),
      intent: choose(!narrowed, true),
    }
    rows.push({
      id,
      dataset,
      expected,
      got,
      encodes: scores.length,
      narrowEncodes: other.length,
      narrowed,
    })
  }
}
assert.equal(rows.length, 240)
function stats(data: Result[], arm: Arm) {
  let extra = 0,
    hit = 0,
    missing = 0,
    exact = 0,
    unwanted = 0,
    empty = 0
  for (const r of data) {
    const a = r.got[arm],
      b = r.expected
    const h = a.filter((id) => b.includes(id)).length
    if (h === a.length && h === b.length) exact++
    if (!b.length) {
      empty++
      if (a.length) unwanted++
    }
    hit += h
    extra += a.length - h
    missing += b.length - h
  }
  return {
    n: data.length,
    exact,
    hit,
    extra,
    missing,
    empty,
    unwanted,
    precision: hit / (hit + extra),
    recall: hit / (hit + missing),
    f1: (2 * hit) / (2 * hit + extra + missing),
  }
}
const scores = Object.fromEntries(
  ['all', ...Object.keys(sets)].map((name) => [
    name,
    Object.fromEntries(
      arms.map((arm) => [
        arm,
        stats(
          rows.filter((r) => name === 'all' || r.dataset === name),
          arm,
        ),
      ]),
    ),
  ]),
)
const counters = {
  narrowed: rows.filter((r) => r.narrowed).length,
  encodes: rows.reduce((n, x) => n + x.encodes, 0),
  narrowEncodes: rows.reduce((n, x) => n + x.narrowEncodes, 0),
}
writeFileSync(
  runFile('memory-focus-study.json'),
  JSON.stringify({ scores, counters, rows }, null, 2) + '\n',
)
console.table(scores.all)
console.log(counters)
