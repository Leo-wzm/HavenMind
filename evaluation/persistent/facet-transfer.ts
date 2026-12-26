// Run at project root with node --import tsx evaluation/persistent/facet-transfer.ts
import { runFile } from './paths'
import { verifyCatalog } from './catalog'
// Labels were locked before a production retrieve() call on these 48 inputs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { closeCache } from '../../server/cache'
import { db, q } from '../../server/db'
import { encode } from '../../server/encoder'
import { selectFacets, splitQuestions } from '../../server/facet-ranker'
import { retrieve, type Source } from '../../server/knowledge'
import { publicCard } from '../../server/projection'
import { topics, single } from './facet-transfer-cases'

const sha = (x: Buffer | string) => createHash('sha256').update(x).digest('hex')
const labels = sha(JSON.stringify({ topics, single }))
assert.equal(labels, '135d79de3c83cde5a81ed30b23676dfccc2d039b6dfc1433be1d153cbd397d87')
const url = new URL(process.env.DATABASE_URL!)
assert(
  ['localhost', '127.0.0.1'].includes(url.hostname) &&
    url.port === '18464' &&
    url.pathname === '/havenmind_v3',
)
// Keep local database and Redis untouched, and avoid giving the second arm a cache hit.
delete process.env.REDIS_URL
process.env.PGOPTIONS = '-c default_transaction_read_only=on'
const dataset = [
  ...topics.map(([text, first, second], i) => ({
    id: 'D' + (i + 1),
    text,
    target: [first, second],
    ignore: null,
  })),
  ...single.map(([text, first, ignore], i) => ({
    id: 'S' + (i + 1),
    text,
    target: [first],
    ignore,
  })),
]
assert.equal(new Set(dataset.map((r) => r.text)).size, 48)
assert.equal(new Set(topics.map(([, a, b]) => [a, b].sort().join('/'))).size, 24)
for (let i = 0; i < 8; i++) assert.deepEqual(topics[i].slice(1), topics[i + 8].slice(1).reverse())
const files = [
  'evaluation/persistent/facet-transfer-cases.ts',
  'evaluation/persistent/facet-transfer.ts',
  'server/knowledge.ts',
  'server/facet-ranker.ts',
  'server/encoder.ts',
  'server/cache.ts',
  'server/projection.ts',
]
const fingerprint = () => Object.fromEntries(files.map((f) => [f, sha(readFileSync(f))]))
const code = fingerprint()
async function catalogHash() {
  const catalog = await q(
    'SELECT id,doc,data,md5(embedding::text) AS vector_stamp FROM knowledge WHERE active ORDER BY id',
  )
  assert.equal(catalog.length, await verifyCatalog())
  assert(catalog.every((c) => c.vector_stamp))
  const valid = new Set(catalog.map((c) => c.doc))
  assert(
    dataset.every((r) => r.target.every((d) => valid.has(d)) && (!r.ignore || valid.has(r.ignore))),
  )
  return sha(JSON.stringify(catalog))
}
const round = (n: number) => Math.round(n * 100) / 100
function summary(xs: number[]) {
  const ordered = [...xs].sort((a, b) => a - b)
  const rank = (p: number) => round(ordered[Math.ceil(xs.length * p) - 1] ?? 0)
  return {
    n: xs.length,
    mean: round(xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1)),
    p50: rank(0.5),
    p95: rank(0.95),
  }
}
function view(cards: Source[]) {
  return {
    docs: cards.map((c) => c.doc),
    ids: cards.map((c) => c.id),
    protected: cards.filter((c) => c.facet).map((c) => c.doc),
    bytes2: Buffer.byteLength(JSON.stringify(cards.slice(0, 2).map(publicCard))),
  }
}
async function timed(text: string, facets: boolean) {
  const start = performance.now()
  const cards = await retrieve(text, true, facets)
  const ms = performance.now() - start
  assert(cards.every((c) => c.mode === 'hybrid' && c.cache === 'bypass'))
  return { cards, ms }
}
async function measure(row: (typeof dataset)[number], index: number) {
  const baselineMs: number[] = [],
    productionMs: number[] = []
  let baseline: Source[] | undefined, production: Source[] | undefined
  for (const pass of [0, 1]) {
    const reverse = (index + pass) % 2 === 1
    const a = await timed(row.text, reverse),
      b = await timed(row.text, !reverse)
    const [left, right] = reverse ? [b, a] : [a, b]
    if (baseline && production) {
      assert.deepEqual(left.cards, baseline)
      assert.deepEqual(right.cards, production)
    }
    baseline = left.cards
    production = right.cards
    baselineMs.push(round(left.ms))
    productionMs.push(round(right.ms))
  }
  assert(baseline && production)
  assert.deepEqual(production[0]?.id, baseline[0]?.id)
  assert.deepEqual(production.map((r) => r.id).sort(), baseline.map((r) => r.id).sort())
  // Independent reconstruction only for subquery counts/timing. Production times above
  // include these searches naturally, so never add replay latency to measured latency.
  const subqueryMs: number[] = []
  let failed = false
  const replay = await selectFacets(
    row.text,
    baseline,
    async (part) => {
      try {
        const result = await timed(part, false)
        subqueryMs.push(round(result.ms))
        return result.cards
      } catch (err) {
        failed = true
        throw err
      }
    },
    'margin',
  )
  assert(!failed && subqueryMs.length <= 2)
  assert.deepEqual(replay, production)
  const { text, ...label } = row
  return {
    ...label,
    splitSyntax: !!splitQuestions(text),
    baseline: view(baseline),
    production: view(production),
    baselineMs,
    productionMs,
    subqueryMs,
  }
}
type Trial = Awaited<ReturnType<typeof measure>>
type Arm = 'baseline' | 'production'
const complete = (r: Trial, a: Arm, k: number) =>
  r.target.every((d) => r[a].docs.slice(0, k).includes(d))
function group(rows: Trial[]) {
  const count = (fn: (r: Trial) => boolean) => rows.filter(fn).length
  const metrics = (a: Arm) => ({
    top1First: count((r) => r[a].docs[0] === r.target[0]),
    top1Any: count((r) => r.target.includes(r[a].docs[0])),
    top2First: count((r) => r[a].docs.slice(0, 2).includes(r.target[0])),
    top2Complete: count((r) => complete(r, a, 2)),
    top3Complete: count((r) => complete(r, a, 3)),
    inactiveTop2: count((r) => !!r.ignore && r[a].docs.slice(0, 2).includes(r.ignore)),
    publicCardBytes2: summary(rows.map((r) => r[a].bytes2)),
    latencyMs: summary(rows.flatMap((r) => (a === 'baseline' ? r.baselineMs : r.productionMs))),
  })
  const cost = rows.map((r) => r.subqueryMs.reduce((a, b) => a + b, 0))
  return {
    n: rows.length,
    baseline: metrics('baseline'),
    production: metrics('production'),
    baselineNonempty: count((r) => r.baseline.docs.length > 0),
    top1Changed: count((r) => r.baseline.ids[0] !== r.production.ids[0]),
    top2FirstLost: count(
      (r) =>
        r.baseline.docs.slice(0, 2).includes(r.target[0]) &&
        !r.production.docs.slice(0, 2).includes(r.target[0]),
    ),
    gained2: rows
      .filter((r) => !complete(r, 'baseline', 2) && complete(r, 'production', 2))
      .map((r) => r.id),
    lost2: rows
      .filter((r) => complete(r, 'baseline', 2) && !complete(r, 'production', 2))
      .map((r) => r.id),
    syntaxSplit: count((r) => r.splitSyntax),
    queried: count((r) => r.subqueryMs.length > 0),
    protected: count((r) => r.production.protected.length === 2),
    reordered: count((r) => r.production.ids[1] !== r.baseline.ids[1]),
    explicitInactive: count((r) => !!r.ignore),
    inactiveProtected: rows
      .filter((r) => !!r.ignore && r.production.protected.includes(r.ignore))
      .map((r) => r.id),
    inactivePromoted: rows
      .filter(
        (r) =>
          !!r.ignore &&
          r.production.docs.slice(0, 2).includes(r.ignore) &&
          !r.baseline.docs.slice(0, 2).includes(r.ignore),
      )
      .map((r) => r.id),
    extraCalls: rows.flatMap((r) => r.subqueryMs).length,
    callsPerInput: summary(rows.map((r) => r.subqueryMs.length)),
    extraSearchMsPerInput: summary(cost),
    perSubqueryMs: summary(rows.flatMap((r) => r.subqueryMs)),
    pairedLatencyDeltaMs: summary(
      rows.flatMap((r) => r.productionMs.map((ms, i) => ms - r.baselineMs[i])),
    ),
  }
}
try {
  assert.equal((await q('SHOW transaction_read_only'))[0].transaction_read_only, 'on')
  const catalog = await catalogHash()
  await encode('本地检索', true)
  const runs: Trial[] = []
  for (const [i, row] of dataset.entries()) runs.push(await measure(row, i))
  assert.equal(await catalogHash(), catalog)
  assert.deepEqual(fingerprint(), code)
  const dual = runs.slice(0, 32),
    controls = runs.slice(32)
  const stability = (a: Arm) => ({
    n: 8,
    bothOrdersComplete: dual
      .slice(0, 8)
      .filter((r, i) => complete(r, a, 2) && complete(dual[8 + i], a, 2)).length,
    onlyOneOrderComplete: dual
      .slice(0, 8)
      .filter((r, i) => complete(r, a, 2) !== complete(dual[8 + i], a, 2)).length,
  })
  const results = {
    dual: group(dual),
    controls: group(controls),
    reversePairs: { baseline: stability('baseline'), production: stability('production') },
  }
  const report = {
    createdAt: new Date().toISOString(),
    labels,
    code,
    catalog,
    node: process.version,
    protocol: [
      'Synthetic transfer set. 32 dual inputs, 24 new unordered subject pairs; D1–8 and D9–16 reverse order with changed scenarios. 16 single-subject controls. No personal data.',
      'Document IDs only. Complete = all requested subjects within k. First = first requested subject. Top1 unchanged and candidate pool equality asserted. No claim on clinical or response quality.',
      'Local read-only production calls retrieve(text,true,false) vs retrieve(text,true,true). Redis off, warm encoder, two runs in alternating order, nearest-rank percentiles. Latency is retrieval only.',
      'Separate instrumented replay checks exact production result and counts incremental calls. Syntax splits, attempted subqueries, protected pairs and rank changes differ. Ignore means explicitly inactive topic.',
    ],
    ...results,
    runs,
  }
  writeFileSync(runFile('facet-transfer-regression.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(results))
} finally {
  closeCache()
  await db.end()
}
