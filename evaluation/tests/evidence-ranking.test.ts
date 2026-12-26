import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectEvidence, meanOverlap, rankingMethods } from '../../server/evidence-ranking'
import type { Source } from '../../server/knowledge'
const card = (id: string, text: string, rank: number): Source => ({
  id,
  doc: id,
  title: id,
  text,
  rank,
  source: 'fixture',
  url: 'https://www.nhs.uk/',
  mode: 'hybrid',
  sha256: 'synthetic',
})
const a = card('a', '睡眠资料', 1)
const b = card('b', '睡眠资料', 0.98)
const c = card('c', '情绪波动', 0.91)
const d = card('d', '职业压力', 0.9)
const bottom = card('z', '无关条目', 0.3)
const pool = [a, b, c, d, bottom]
test('evidence ranking can never recover filtered cards or modify signed text', () => {
  for (const method of rankingMethods) {
    const before = JSON.stringify(pool)
    const ids = [{ id: 'unknown', score: 1 }]
    assert.deepEqual(selectEvidence([], ids, ids, method), [])
    assert.deepEqual(selectEvidence([a], ids, ids, method), [a])
    const selected = selectEvidence(pool, ids, ids, method)
    assert.equal(selected.length, 3)
    assert(selected.every((x) => pool.includes(x)))
    assert.equal(new Set(selected).size, 3)
    assert.equal(JSON.stringify(pool), before)
    assert.deepEqual(selectEvidence(pool, ids, ids, method), selected)
  }
})
test('MMR rejects redundant evidence only when comparably relevant alternatives exist', () => {
  assert.equal(meanOverlap([a, b]), 1)
  assert.equal(meanOverlap([a, c]), 0)
  assert.equal(meanOverlap([a]), null)
  assert.deepEqual(selectEvidence(pool, [], [], 'mmr'), [a, c, d])
  assert.deepEqual(selectEvidence([a, b, bottom], [], [], 'mmr'), [a, b, bottom])
})
test('weights compare bounded semantic and lexical evidence with stable ties', () => {
  const lex = [
    { id: 'a', score: 120 },
    { id: 'b', score: 7 },
  ]
  const dense = [
    { id: 'b', score: 0.93 },
    { id: 'a', score: 0.51 },
  ]
  assert.equal(selectEvidence(pool, lex, dense, 'weighted')[0], b)
  assert.equal(selectEvidence(pool, lex, dense, 'weightedMmr')[0], b)
  assert.deepEqual(selectEvidence(pool, [], [], 'weighted'), [a, b, c])
})
test('explicit independent clauses preserve the first answer and promote the second topic', () => {
  const list = [a, card('f', '失眠原因', 0.995), c, d, bottom]
  assert.deepEqual(selectEvidence(list, [], [], 'coverage', '睡眠，另外想问职业压力').slice(0, 2), [
    a,
    d,
  ])
  assert.deepEqual(selectEvidence(list, [], [], 'coverage', '睡眠怎么办'), list.slice(0, 3))
  assert.deepEqual(selectEvidence(list, [], [], 'coverage', '帮我，了解一下'), list.slice(0, 3))
})
test('curated tags can propose one second subject without exposing the metadata in a card', () => {
  const tags = new Map([
    [a.id, '作息'],
    [d.id, '加班'],
  ])
  const picks = selectEvidence(
    pool,
    [],
    [],
    'tagCoverage',
    '能先聊作息，另外还想说说加班吗？',
    tags,
  )
  assert.deepEqual(picks.slice(0, 2), [a, d])
  assert.equal(JSON.stringify(picks).includes('加班'), false)
  assert.deepEqual(
    selectEvidence(pool, [], [], 'routed', '如何调整作息？另外想问加班。', tags),
    picks,
  )
  assert.deepEqual(
    selectEvidence(pool, [], [], 'routed', '最近经常加班，如何调整作息？', tags),
    selectEvidence(pool, [], [], 'mmr'),
  )
  assert.deepEqual(
    selectEvidence(pool, [], [], 'tagCoverage', '只想谈谈加班', tags),
    selectEvidence(pool, [], [], 'mmr'),
  )
})
