// Cost / precision trade-off on synthetic calibration data only. Local encoder,
// no profile index, no embeddings or raw text written by this experiment.
import { runFile } from './paths'
import { writeFileSync } from 'node:fs'
import { encode } from '../../server/encoder'
import { empty, observe, privateTurn, canStore } from '../../server/domain'
import { preferenceTopic, blendRecall } from '../../server/recall'
const blind = process.argv.includes('--blind')
const { banks, samples, newSelection } = blind
  ? ((await import('./memory-' + 'blind.ts')) as typeof import('./memory-check'))
  : await import('./memory-check')
const durations: number[] = []
async function vector(s: string, question = false) {
  const start = performance.now()
  const data: number[] = JSON.parse(await encode(s, question))
  durations.push(performance.now() - start)
  return data
}
const vectors = new Map<string, number[]>()
for (const card of Object.values(banks).flat()) {
  if (!canStore(card.text) || (card.kind === 'preference' && preferenceTopic(card.text))) continue
  vectors.set(card.id, await vector(card.text))
}
const items = await Promise.all(
  samples.map(async (row) => {
    const cards = banks[row.owner]
    const picked = newSelection(row.text, cards).map((x) => x.id)
    const f = observe({
      id: row.id,
      text: row.text,
      state: empty(),
      memory: [],
      history: [],
      feedback: [],
    })
    const norms = cards.filter((c) => !vectors.has(c.id) && picked.includes(c.id)).map((c) => c.id)
    return {
      row,
      picked,
      norms,
      items: cards.filter((c) => vectors.has(c.id)),
      allowed: !privateTurn(f) && !f.finish,
    }
  }),
)
const results: ((typeof items)[number] & { ranked: { id: string; score: number }[] })[] = []
for (const v of items) {
  const query = v.allowed ? await vector(v.row.text, true) : null
  const ranked = !query
    ? []
    : v.items
        .map((c) => ({
          id: c.id,
          score: vectors.get(c.id)!.reduce((n, x, i) => n + x * query[i], 0),
        }))
        .sort((a, b) => b.score - a.score)
  results.push({ ...v, ranked })
}
function score(name: string, fn: (v: (typeof results)[number]) => string[]) {
  let hit = 0,
    missing = 0,
    extra = 0,
    exact = 0,
    leak = 0
  for (const v of results) {
    const expected = v.row.expected,
      got = fn(v)
    const n = expected.filter((id) => got.includes(id)).length
    hit += n
    extra += got.length - n
    missing += expected.length - n
    if (n === got.length && n === expected.length) exact++
    if (!expected.length && got.length) leak++
  }
  return {
    name,
    n: results.length,
    hit,
    extra,
    missing,
    exact,
    returnedDespiteExpectNone: leak,
    precision: hit / (hit + extra),
    recall: hit / (hit + missing),
    f1: (2 * hit) / (2 * hit + missing + extra),
  }
}
const scores = [score('local', (v) => v.picked)]
for (const policy of ['union', 'confirm', 'adaptive', 'targeted'] as const)
  scores.push(
    score(policy, (v) => {
      if (!v.allowed) return []
      const cards = banks[v.row.owner]
      const chosen = v.picked.map((id) => cards.find((m) => m.id === id)!)
      return blendRecall(v.row.text, chosen, cards, v.ranked, policy).map((x) => x.id)
    }),
  )
for (const min of [0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8]) {
  scores.push(
    score('embedding-' + min, (v) =>
      [...v.norms, ...v.ranked.filter((x) => x.score >= min).map((x) => x.id)].slice(0, 4),
    ),
  )
  scores.push(
    score('add-' + min, (v) =>
      [...new Set([...v.picked, ...v.ranked.filter((x) => x.score >= min).map((x) => x.id)])].slice(
        0,
        4,
      ),
    ),
  )
}
const cold = durations.shift()
durations.sort((a, b) => a - b)
const report = {
  scope:
    (blind ? 'Second study. ' : 'Calibration only. ') +
    'Same current privacy and global-style gate, BGE query instruction, cosine, max four cards. Profile vectors in process for synthetic cards only.',
  coldMs: cold,
  warmP50: durations[Math.floor(durations.length * 0.5)],
  warmP95: durations[Math.ceil(durations.length * 0.95) - 1],
  scores,
}
writeFileSync(
  blind ? runFile('memory-variants-blind.json') : runFile('memory-variants.json'),
  JSON.stringify(report, null, 2),
)
console.log(
  scores[0],
  scores
    .slice(1)
    .sort((a, b) => b.f1 - a.f1)
    .slice(0, 3),
)
