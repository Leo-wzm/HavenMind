// Reanalysis of fixed published synthetic examples. No raw transcripts or model API.
import { runFile, studyInput } from './paths'
import { verifyCatalog } from './catalog'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { db, q, tx } from '../../server/db'
import { encode } from '../../server/encoder'
import { lexical, rankKnowledge, type Source } from '../../server/knowledge'
import { publicCard } from '../../server/projection'
import { selectEvidence } from '../../server/evidence-ranking'
import { pivot, splitQuestions, selectFacets, type FacetPolicy } from '../../server/facet-ranker'
import { validationRag } from './validation-rag'
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex')
type Example = { text: string; group: string; expected: string[] }
const cases: Example[] = JSON.parse(readFileSync(studyInput('ranking.json'), 'utf8')).runs.map(
  ({ text, expected, group }: Example) => ({ text, expected, group }),
)
assert.equal(
  sha(JSON.stringify(cases)),
  '651fe40665ef572b7cda80fc5638f2e37c1a1e5c81d8795f0f3da5f12ed960df',
)
const repeat = [
  ...cases.filter((c) => c.group !== 'twoTopics'),
  ...validationRag.map(({ text, expected }) => ({ text, expected, group: 'twoTopics' })),
]
assert.equal(
  sha(JSON.stringify(repeat)),
  '83f92d04c07701219c99a50a356a19091764448d837fa5191c17bde027da06cf',
)
const study = [
  ...cases.map((c) => ({ ...c, set: c.group === 'twoTopics' ? 'development' : 'single' })),
  ...validationRag.map(({ text, expected }) => ({
    text,
    expected,
    group: 'twoTopics',
    set: 'second',
  })),
]
assert.equal(study.length, 140)
assert.equal(new Set(study.map((c) => c.text)).size, 140)
const url = new URL(process.env.DATABASE_URL!)
assert(
  ['localhost', '127.0.0.1'].includes(url.hostname) &&
    url.port === '18464' &&
    url.pathname === '/havenmind_v3',
)
type Plan = 'current' | 'mmr' | 'routed' | 'splitLexical' | 'marginEager' | FacetPolicy
const methods: Plan[] = [
  'current',
  'mmr',
  'routed',
  'splitLexical',
  'withinPool',
  'strict',
  'sameChunk',
  'margin',
  'marginEager',
]
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null)
const p95 = (v: number[]) =>
  v.length ? [...v].sort((a, b) => a - b)[Math.ceil(v.length * 0.95) - 1] : null
const summarize = (cases: Entry[]) => {
  const positives = cases.filter((x) => x.expected.length > 0)
  const dual = cases.filter((x) => x.expected.length === 2 && x.group === 'twoTopics')
  const negatives = cases.filter((x) => !x.expected.length)
  return methods.map((method, i) => {
    const hits = (sets: Entry[], fn: (row: Entry, p: Score, old: Score) => boolean) =>
      sets.filter((x) => fn(x, x.scores[i], x.scores[0])).length
    const calls = cases.map((x) => x.scores[i].requests)
    const active = cases.filter((x) => x.scores[i].requests)
    const extra = cases.map((x) => x.scores[i].extraMs)
    const base = cases.map((x) => x.fullMs)
    return {
      method,
      n: cases.length,
      positive: positives.length,
      negative: negatives.length,
      dual: dual.length,
      hit1: hits(positives, (_, p) => p.rank === 1),
      hit3: hits(positives, (_, p) => p.rank > 0),
      mrr: mean(
        positives.map((x) => {
          const r = x.scores[i].rank
          return r ? 1 / r : 0
        }),
      ),
      falseRetrieval: hits(negatives, (_, p) => !!p.docs.length),
      both2: hits(dual, (_, p) => p.hit2 === 2),
      both3: hits(dual, (_, p) => p.hit3 === 2),
      primary2: hits(dual, (x, p) => p.docs.slice(0, 2).includes(x.expected[0])),
      primary3: hits(dual, (x, p) => p.docs.includes(x.expected[0])),
      top1Kept: hits(positives, (_, p, b) => !!b.docs[0] && p.docs[0] === b.docs[0]),
      primaryLost: hits(
        dual,
        (x, p, b) =>
          b.docs.slice(0, 2).includes(x.expected[0]) && !p.docs.slice(0, 2).includes(x.expected[0]),
      ),
      gains: hits(dual, (_, p, b) => p.hit2 > b.hit2),
      losses: hits(dual, (_, p, b) => p.hit2 < b.hit2),
      protected: hits(cases, (_, p) => p.protected),
      protectedBoth2: hits(dual, (_, p) => p.protected && p.hit2 === 2),
      meanBytes2: mean(cases.map((x) => x.scores[i].bytes2)),
      meanBytes3: mean(cases.map((x) => x.scores[i].bytes3)),
      activated: active.length,
      stoppedAfterFirst: calls.filter((n) => n === 1).length,
      totalSearches: calls.reduce((a, b) => a + b, 0),
      meanExtraSearches: mean(calls),
      meanExtraEncodes: method === 'splitLexical' ? 0 : mean(calls),
      fullQueryMeanMs: mean(base),
      additionalMeanMs: mean(extra),
      additionalP95Ms: p95(extra),
      activeMeanMs: mean(active.map((x) => x.scores[i].extraMs)),
      activeP95Ms: p95(active.map((x) => x.scores[i].extraMs)),
      totalMeanMs: mean(base.map((n, index) => n + extra[index])),
      totalP95Ms: p95(base.map((n, index) => n + extra[index])),
    }
  })
}
type Score = {
  method: Plan
  docs: string[]
  rank: number
  hit2: number
  hit3: number
  protected: boolean
  requests: number
  extraMs: number
  bytes2: number
  bytes3: number
}
type Entry = Example & { set: string; fullMs: number; scores: Score[] }
try {
  // Exclude one-time runtime initialization. No search-result or embedding cache across examples.
  await encode('心理支持', true)
  const report = await tx(async (c) => {
    await q('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY', [], c)
    const rows = await q(
      'SELECT id,doc,data,md5(embedding::text) AS vector_stamp FROM knowledge WHERE active ORDER BY id',
      [],
      c,
    )
    assert.equal(rows.length, await verifyCatalog())
    assert(rows.every((x) => x.vector_stamp))
    const tags = new Map<string, string>(rows.map((x) => [x.id, x.data.tags]))
    const catalog = sha(JSON.stringify(rows))
    // Freeze to this run's two independently computed catalog hashes.
    // verifyCatalog above also checks the reviewed revision of every passage.
    for (const file of ['ranking','ranking-validation']) {
      const trial = JSON.parse(readFileSync(studyInput(file + '.json'), 'utf8'))
      assert.equal(catalog, trial.catalog, 'Use the same snapshot for ranking and facet comparison')
    }
    const search = async (text: string, sparse = false, limit = 3) => {
      const start = performance.now()
      const lex = lexical(rows, text)
      const dense = sparse
        ? []
        : (
            await q(
              'SELECT id,1-(embedding <=> $1::vector) AS score FROM knowledge WHERE active AND embedding IS NOT NULL ORDER BY embedding <=> $1::vector,id LIMIT 12',
              [await encode(text, true)],
              c,
            )
          )
            .map((hit) => ({ id: String(hit.id), score: Number(hit.score) }))
            .filter((hit) => hit.score > 0.5)
      // Sparse only scores relevance in an already admitted pool; never admits cards.
      const pool =
        sparse || dense.length
          ? rankKnowledge(rows, text, lex, dense, 'hybrid', 'bypass', true, limit)
          : []
      return { lex, dense, pool, ms: performance.now() - start }
    }
    const runs: Entry[] = []
    for (const sample of study) {
      const { text, expected } = sample
      const full = await search(text, false, 16)
      const scores: Score[] = []
      // Same per-clause rankings and measured warm timings for all policies.
      const reused = new Map<string, Awaited<ReturnType<typeof search>>>()
      for (const method of methods) {
        let requests = 0,
          extraMs = 0
        const branch = async (fragment: string) => {
          requests++
          const sparse = method === 'splitLexical'
          const key = (sparse ? 'L' : 'H') + fragment
          const res = reused.get(key) ?? (await search(fragment, sparse))
          reused.set(key, res)
          extraMs += res.ms
          return res.pool
        }
        const eager = async () => {
          const pair = splitQuestions(text)
          if (!pair || full.pool.length < 3) return full.pool.slice(0, 3)
          const a = await branch(pair[0]),
            b = await branch(pair[1])
          return pivot(full.pool, [a, b], 'margin')
        }
        const selected: Source[] =
          method === 'marginEager'
            ? await eager()
            : method === 'current' || method === 'mmr' || method === 'routed'
              ? selectEvidence(full.pool, full.lex, full.dense, method, text, tags)
              : await selectFacets(
                  text,
                  full.pool,
                  branch,
                  method === 'splitLexical' ? 'strict' : method,
                )
        const docs = selected.map((r) => r.doc)
        if (method === 'marginEager')
          assert.deepEqual(
            docs,
            scores.find((s) => s.method === 'margin')!.docs,
            'early exit changed output',
          )
        if (!['current', 'mmr', 'routed'].includes(method)) {
          assert.deepEqual(
            selected.map((r) => r.id).sort(),
            full.pool
              .slice(0, 3)
              .map((r) => r.id)
              .sort(),
          )
          assert.equal(selected[0]?.id, full.pool[0]?.id)
          assert(requests <= 2)
        }
        const hit = (n: number) => docs.slice(0, n).filter((id) => expected.includes(id)).length
        const bytes = (n: number) =>
          Buffer.byteLength(JSON.stringify(selected.slice(0, n).map(publicCard)))
        scores.push({
          method,
          docs,
          rank: docs.findIndex((id) => expected.includes(id)) + 1,
          hit2: hit(2),
          hit3: hit(3),
          protected: selected.filter((s) => s.facet).length === 2,
          requests,
          extraMs,
          bytes2: bytes(2),
          bytes3: bytes(3),
        })
      }
      runs.push({ ...sample, fullMs: full.ms, scores })
    }
    const metrics = Object.fromEntries(
      ['single', 'development', 'second', 'dual'].map((set) => [
        set,
        summarize(runs.filter((x) => (set === 'dual' ? x.group === 'twoTopics' : x.set === set))),
      ]),
    )
    const files = [
      'server/facet-ranker.ts',
      'server/knowledge.ts',
      'server/evidence-ranking.ts',
      'evaluation/persistent/facet-experiment.ts',
      'evaluation/persistent/validation-rag.ts',
    ]
    return {
      catalog,
      catalogChunks: rows.length,
      examples: sha(JSON.stringify(study)),
      code: Object.fromEntries(files.map((p) => [p, sha(readFileSync(p))])),
      scope:
        `Same verified 28 + 32 paired synthetic queries, 48 single and 32 unrelated controls. Both paired sets have been inspected. Exploratory, no independent holdout claim. Relevant document IDs do not ensure clinical coverage. Top1Kept compares original first document, primary2/3 use the first annotated goal. Timing uses serial local BGE+pgvector, preloaded ${rows.length} public passages, no application cache, pool construction and full/subquery retrieval only. All rerankers replay the same measured extra costs. No online LLM.`,
      metrics,
      runs,
    }
  })
  writeFileSync(runFile('facet-experiment.json'), JSON.stringify(report, null, 2) + '\n')
  for (const [set, list] of Object.entries(report.metrics)) {
    console.log(set)
    for (const r of list)
      console.log(
        r.method,
        r.hit1,
        r.hit3,
        r.falseRetrieval,
        r.both2,
        r.both3,
        r.primary2,
        r.primaryLost,
        r.gains,
        r.losses,
        r.activated,
        r.meanExtraSearches?.toFixed(2),
        r.additionalMeanMs?.toFixed(2),
        r.additionalP95Ms?.toFixed(2),
      )
  }
} finally {
  await db.end()
}
