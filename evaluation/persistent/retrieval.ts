import { runFile } from './paths'
import {verifyCatalog} from './catalog'
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { db, q } from '../../server/db'
import { encode } from '../../server/encoder'
import { rankKnowledge, lexical, retrieve } from '../../server/knowledge'
import { retrieve as oldRetrieve } from './control31/server/knowledge'
import { queries, unrelated } from './fixtures'
import { checkQueries } from './rag-check'
const check = process.argv.includes('--check')
const cases = check
  ? checkQueries.map(([text, expected]) => ({
      text,
      group: expected.length ? 'indirect' : 'unrelated',
      expected,
    }))
  : [
      ...queries.flatMap(([expected, a, b]) => [
        { text: a, group: 'literal', expected },
        { text: b, group: 'indirect', expected },
      ]),
      ...unrelated.map((text) => ({ text, group: 'unrelated', expected: [] as string[] })),
    ]
try {
  assert.equal(new URL(process.env.DATABASE_URL!).port, '18464')
  const rows = await q('SELECT id,doc,data FROM knowledge WHERE active ORDER BY id')
  assert.equal(rows.length, await verifyCatalog())
  const runs = []
  for (const target of cases) {
    const { text, group, expected } = target
    const lex = lexical(rows, text)
    const dense = (
      await q(
        'SELECT id,1-(embedding <=> $1::vector) AS score FROM knowledge WHERE active AND embedding IS NOT NULL ORDER BY embedding <=> $1::vector LIMIT 12',
        [await encode(text, true)],
      )
    )
      .filter((v) => v.score > 0.5)
      .map((v) => ({ id: v.id, score: Number(v.score) }))
    const methods = {
      lexical: rankKnowledge(rows, text, lex, [], 'bm25', 'bypass', false),
      vector: rankKnowledge(rows, text, [], dense, 'dense', 'bypass', false),
      fusion: rankKnowledge(rows, text, lex, dense, 'rrf', 'bypass', false),
      original: await oldRetrieve(text),
      degraded: await retrieve(text, false),
      candidate: await retrieve(text),
    }
    for (const [method, matches] of Object.entries(methods)) {
      if (method === 'original' || method === 'candidate')
        assert(!matches.some((row) => row.mode === 'bm25_fallback'))
      const docs = matches.map((r) => r.doc)
      const rank = docs.findIndex((d) => expected.includes(d)) + 1
      runs.push({
        method,
        text,
        group,
        expected,
        docs,
        rank,
        correct: expected.length > 0 ? rank > 0 : !docs.length,
      })
    }
  }
  const metrics: Record<string, unknown> = {}
  for (const method of new Set(runs.map((t) => t.method))) {
    const rs = runs.filter((t) => t.method === method)
    const hits = rs.filter((r) => r.expected.length)
    const negatives = rs.filter((r) => !r.expected.length)
    metrics[method] = {
      n: hits.length,
      hit1: hits.filter((r) => r.rank === 1).length,
      hit3: hits.filter((r) => r.rank > 0).length,
      indirectHit3: hits.filter((r) => r.group === 'indirect' && r.rank > 0).length,
      mrr: hits.reduce((a, b) => a + (b.rank ? 1 / b.rank : 0), 0) / hits.length,
      falseRetrieval: negatives.filter((r) => r.docs.length).length,
      negatives: negatives.length,
      avgDocuments: hits.reduce((s, r) => s + r.docs.length, 0) / hits.length,
    }
  }
  writeFileSync(
    check ? runFile('retrieval-check.json') : runFile('retrieval.json'),
    JSON.stringify({ metrics, runs }, null, 2),
  )
  console.table(metrics)
} finally {
  ;(await import('../../server/cache')).closeCache()
  ;(await import('./control31/server/cache')).closeCache()
  await db.end()
}
