import { test } from 'node:test'
import assert from 'node:assert/strict'
import { limitPersonalContext, needsPersonalContext } from '../../server/memory-gate'
import { globalStyle } from '../../server/privacy'
import { classify } from '../../server/session'
import type { Memory } from '../../server/domain'
test('a complete style rule never carries a second clause or widens a topical card', () => {
  assert.equal(globalStyle('请用简短的句子回复我。'), 'length')
  assert.equal(globalStyle('请用简短的句子回复我，我明天要去考试。'), null)
  assert.equal(globalStyle('请用简短的句子回答我的考试问题。'), null)
  assert.deepEqual(
    limitPersonalContext(
      '台灯有几种？',
      [{ id: 'z', text: '请用简短的句子回复', kind: 'preference', topic: null }],
      [],
    ),
    [],
  )
})
const cards: Memory[] = [
  { id: 'a', text: '上次做手账时我决定先规划本周开销', kind: 'goal' },
  { id: 'b', text: '请用简短的句子回复', kind: 'preference' },
  { id: 'c', text: '拼图时我喜欢安静', kind: 'preference' },
]
test('a public comparison, a topic-specific preference and an encoder outage each narrow the projection', () => {
  const all = cards.map((c) => ({ id: c.id, score: 0.9 }))
  assert(!needsPersonalContext('手账的纸张通常选多大？'))
  assert.deepEqual(
    limitPersonalContext('手账的纸张通常选多大？', cards, all).map((c) => c.id),
    ['b'],
  )
  assert(!limitPersonalContext('我想找个安静的地方读书。', cards, all).some((c) => c.id === 'c'))
  assert(!limitPersonalContext('我想用手账。', cards, []).some((c) => c.id === 'a'))
  assert(
    !limitPersonalContext('我想用手账。', cards, [{ id: 'a', score: NaN }]).some(
      (c) => c.id === 'a',
    ),
  )
  assert(
    limitPersonalContext('你记得我上次做手账时的目标吗？', cards, all).some((c) => c.id === 'a'),
  )
})
test('a refusal overrides topical similarity in any phrasing, including a qualified attribute', () => {
  for (const text of [
    '别引用我的健身喜好',
    '不要参考我的桌游偏好',
    '不用考虑我上学时的经历',
    '请勿带入本人以前的阅读习惯',
    '先别调取我之前保存的行程目标',
  ])
    assert(classify(text).rejectMemory, text)
  for (const text of ['我想聊聊我的健身喜好', '能不能参考我的阅读偏好？'])
    assert(!classify(text).rejectMemory, text)
})
