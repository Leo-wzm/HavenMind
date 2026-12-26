import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Source } from '../../server/knowledge'
import { selectFacets, splitQuestions, pivot } from '../../server/facet-ranker'
const value = (doc: string, rank: number): Source => ({
  id: doc + '0',
  doc,
  mode: 'hybrid',
  text: doc,
  title: doc,
  source: doc,
  url: 'https://www.nhs.uk/' + doc,
  sha256: 'H' + doc,
  revision: 'r1',
  rank,
})
const x = value('first', 1),
  y = value('second', 0.94),
  z = value('third', 0.9),
  outside = value('absent', 0.89)
const pool = [x, y, z, outside]
const dual = '怎样安排工作时间？我还想看看改善自我评价的资料。'
test('phrase splitting requires an explicit second question; quotations and length are respected', () => {
  for (const s of [
    '工作一多，我好像就容易急躁。怎么办？',
    '朋友总问“你怎么了？”我该怎么回答',
    '我想了解下关于心理治疗的介绍，以及',
    '字'.repeat(181) + dual,
  ])
    assert.equal(splitQuestions(s), undefined, s)
  assert.deepEqual(splitQuestions(dual), ['怎样安排工作时间?', '我还想看看改善自我评价的资料。'])
  assert.equal(splitQuestions('怎么面对自责，以及如何应对压力')?.length, 2)
})
test('pivot preserves original evidence and its first slot when a second theme has support', async () => {
  const names = JSON.stringify(pool)
  const calls: string[] = []
  const result = await selectFacets(dual, pool, async (clause) => {
    calls.push(clause)
    return calls.length === 1 ? [{ ...z, id: 'z1', text: 'other sentence' }] : [x]
  })
  assert.equal(calls.length, 2)
  assert.deepEqual(
    result.map((s) => s.id),
    [x.id, z.id, y.id],
  )
  assert.deepEqual(
    result.map((s) => s.text),
    [x.text, z.text, y.text],
  )
  assert.deepEqual(
    result.filter((s) => s.facet).map((s) => s.id),
    [x.id, z.id],
  )
  assert.equal(JSON.stringify(pool), names)
})
test('an unknown, denied, duplicate or different revision cannot become a protected topic', () => {
  for (const other of [
    x,
    outside,
    { ...z, revision: 'r2' },
    { ...z, sha256: 'stale' },
    { ...z, url: 'https://elsewhere.invalid' },
  ]) {
    assert.deepEqual(pivot(pool, [[x], [other]]), pool.slice(0, 3))
  }
  assert.deepEqual(pivot(pool, [[y], [z]]), pool.slice(0, 3))
  assert.deepEqual(pivot(pool, [[x], [{ ...z, id: 'c' }]], 'sameChunk'), pool.slice(0, 3))
  assert.deepEqual(pivot(pool, [[x], [z, { ...y, rank: 0.89 }]], 'margin'), pool.slice(0, 3))
})
test('single topic, lexical fallback, and short pools never cause a second search', async () => {
  let calls = 0
  const lookup = async () => {
    calls++
    return pool
  }
  await selectFacets('怎样给工作设置清晰的边界？', pool, lookup)
  await selectFacets(dual, pool.slice(0, 2), lookup)
  await selectFacets(dual, [{ ...x, mode: 'bm25' }, y, z], lookup)
  assert.equal(calls, 0)
})
test('incomplete, degraded and failing lookups keep the baseline; cancellation propagates', async () => {
  for (const lookup of [
    async () => [],
    async () => [{ ...z, mode: 'bm25_fallback' }],
    async () => {
      throw Error('offline')
    },
  ]) {
    assert.deepEqual(await selectFacets(dual, pool, lookup), pool.slice(0, 3))
  }
  await assert.rejects(
    selectFacets(dual, pool, async () => {
      throw new DOMException('cancelled', 'AbortError')
    }),
    { name: 'AbortError' },
  )
})
test('low confidence or an unsupported leading source avoids the second encoder call', async () => {
  for (const hits of [[outside], [x, { ...y, rank: 0.99 }], [{ ...x, rank: NaN }]]) {
    let calls = 0
    const out = await selectFacets(
      dual,
      pool,
      async () => {
        calls++
        return hits
      },
      'margin',
    )
    assert.deepEqual(out, pool.slice(0, 3))
    assert.equal(calls, 1)
  }
})
