// Component-only regression on four *seen* synthetic sets. No LLM calls or user accounts.
import { runFile } from './paths'
import { strict as assert } from 'node:assert'
import { writeFileSync, readFileSync } from 'node:fs'
import { banks as dev, samples as devQ } from './memory-check'
import { banks as shadow, samples as shadowQ } from './memory-blind'
import { validationMemory } from './validation-memory'
import { recallTransfer } from './recall-transfer-data'
import { focusCards } from '../../server/memory-focus'
import { recall, blendRecall, activeStyle, features, type Related } from '../../server/recall'
import { transientScores } from '../../server/private-retrieval'
import { empty, mask, observe, privateTurn, type Memory } from '../../server/domain'
type Sample = { cards: Memory[]; id: string; text: string; expected: readonly string[] }
const sets: Record<string, Sample[]> = {
  development: devQ.map((q) => ({ ...q, cards: dev[q.owner] })),
  second: shadowQ.map((q) => ({ ...q, cards: shadow[q.owner] })),
  validation: validationMemory.flatMap((b) =>
    b.queries.map((q) => ({ ...q, cards: [...b.cards] })),
  ),
  transfer: recallTransfer.flatMap((b) => b.queries.map((q) => ({ ...q, cards: [...b.cards] }))),
}
const variants = [
  'current',
  'alwaysExplicit',
  'both',
  'tight',
  'warrant',
  'outageOld',
  'outageGuard',
] as const
type Method = (typeof variants)[number]
type Observation = {
  id: string
  dataset: string
  expected: readonly string[]
  by: Record<string, string[]>
  scope: boolean
  sims: (number | string)[][]
}
const rows: Observation[] = []
function assess(text: string, cards: Memory[], scores: Related[], arm: Method) {
  const f = observe({ id: 's', text, state: empty(), memory: [], feedback: [], history: [] })
  const local = recall(text, f, cards)
  const chosen = arm.startsWith('outage') ? local : blendRecall(text, local, cards, scores)
  if (arm === 'current' || arm === 'outageOld') return chosen
  const requesting =
    /回顾|提过|之前|上次|那天|最初|上回|前次|以前|过去|当时|当初|记得|说过|原先|忘了|来着|惯用|什么.{0,6}(?:目标|经验|方法)|我.{0,7}(?:偏好|曾经|打算过|习惯|哪种)|曾经/.test(
      text,
    )
  const continuing =
    /仍然|还是|一直|上次|又|继续|接着|我们|还想|那件|那个|进展|下次|之前|又在|接下来|正在|反复|再次|总是|总会|仍旧|卡住|卡在|担心|想起|最近|迟迟|压力|紧张|难受|焦虑|睡不|睡眠|焦急|发愁|困扰|害怕|累|启动|坚持|进度|更好地/.test(
      text,
    )
  const current = features(text)
  return chosen.filter((card) => {
    if (activeStyle(card)) return true
    const matches = [...features(card.text)].filter((t) => current.has(t))
    const normal = matches.filter((t) => !t.startsWith('#'))
    const specific = normal.some((a, i) =>
      normal.slice(i + 1).some((b) => !a.includes(b) && !b.includes(a)),
    )
    const similarity =
      arm === 'outageGuard' ? 0 : (scores.find((s) => s.id === card.id)?.score ?? 0)
    if (arm === 'alwaysExplicit') return requesting
    if (arm === 'outageGuard') return requesting && specific
    if (arm === 'both') return requesting || specific || similarity >= 0.6
    if (arm === 'tight') return requesting || similarity >= 0.56
    if (arm === 'warrant')
      return requesting || specific || similarity >= 0.6 || (continuing && similarity >= 0.45)
    return false
  })
}
for (const [dataset, samples] of Object.entries(sets)) {
  for (const { cards, id, text: raw, expected } of samples) {
    const text = mask(raw)
    const f = observe({ id, text, state: empty(), memory: [], feedback: [], history: [] })
    const pool = focusCards(text, cards)
    const scores = await transientScores(text, f, pool)
    const by = Object.fromEntries(
      variants.map((m) => [m, assess(text, pool, scores, m).map((c) => c.id)]),
    )
    rows.push({
      id,
      dataset,
      expected,
      by,
      scope: privateTurn(f),
      sims: scores.map((s) => [s.id, +s.score.toFixed(3)]),
    })
  }
}
function stats(list: typeof rows, variant: Method) {
  let exact = 0,
    hit = 0,
    extra = 0,
    missing = 0,
    empty = 0,
    unwanted = 0,
    restricted = 0
  for (const r of list) {
    const seen = r.by[variant]
    const h = seen.filter((id) => r.expected.includes(id)).length
    if (h === seen.length && h === r.expected.length) exact++
    if (!r.expected.length) {
      empty++
      if (seen.length) unwanted++
    }
    if (r.scope && seen.length) restricted++
    hit += h
    extra += seen.length - h
    missing += r.expected.length - h
  }
  return {
    n: list.length,
    exact,
    extra,
    missing,
    hit,
    empty,
    unwanted,
    restricted,
    precision: hit / (hit + extra) || 0,
    recall: hit / (hit + missing) || 0,
  }
}
const results = Object.fromEntries(
  ['all', ...Object.keys(sets)].map((set) => [
    set,
    Object.fromEntries(
      variants.map((arm) => [
        arm,
        stats(
          rows.filter((r) => set === 'all' || r.dataset === set),
          arm,
        ),
      ]),
    ),
  ]),
)
writeFileSync(
  runFile('abstention-calibration.json'),
  JSON.stringify(
    {
      note: '240 seen synthetic regression prompts. Local ranking, no model calls.',
      results,
      rows,
    },
    null,
    2,
  ) + '\n',
)
console.table(results.all)
