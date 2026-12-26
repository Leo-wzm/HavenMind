import { test } from 'node:test'
import assert from 'node:assert/strict'
import { context, empty, mask, observe, type Input, type Turn } from '../../server/domain'
import { dialogueView, reviewView } from '../../server/projection'

const pad = (end: string, n = 280) => mask('谈'.repeat(n - end.length) + end)
const original = {
  correction: pad('更正一下，压力来自答辩，并不是实习。'),
  boundary: pad('请不要再建议打卡。'),
  feedback: pad('我试过呼吸练习，没有帮助。'),
  goal: pad('我希望慢慢恢复晨读。'),
}
function input(n = 2400): Input {
  const anchors = (['boundary', 'correction', 'feedback', 'goal'] as const).map((kind) => ({
    kind,
    id: 'source-' + kind,
    text: original[kind],
  }))
  return {
    id: 'query',
    text: pad('今天的情况如此。', n),
    anchors,
    history: Array.from({ length: 48 }, (_, i) => ({
      id: String(i),
      role: i % 2 ? 'assistant' : 'user',
      text: '旧'.repeat(32) + i,
    })),
    feedback: [],
    memory: [{ kind: 'preference', text: '回复请简短。', id: 'card' }],
    state: {
      mode: 'explore',
      goal: original.goal,
      goalId: 'source-goal',
      avoid: [original.feedback],
      pending: mask('你希望从哪件事讲起？'),
      waiting: 'clarify',
    },
  }
}
const visible = (x: Input, budget = 8000) => {
  const f = observe(x)
  const ctx = context(x, f, budget)
  return {
    ctx,
    main: dialogueView(ctx, f, [], undefined, undefined),
    review: reviewView(ctx, f, '测试稿', []),
  }
}

test('tight input keeps full correction, refusal and unresolved question in the applicable views', () => {
  const x = input()
  const copy = structuredClone(x)
  const { ctx, main, review } = visible(x)
  assert.deepEqual(x, copy, 'projection must not overwrite persistent state')
  assert.equal(main.current.text, x.text)
  assert.deepEqual(ctx.memory, [])
  assert.equal(ctx.recent.length, 0)
  const notes = main.notes?.map((t) => t.text) ?? []
  for (const text of [original.correction, original.feedback, original.boundary, x.state.pending!])
    assert(notes.includes(text), text.slice(-20))
  assert(!notes.includes(original.goal))
  assert(review.boundaries?.includes(original.correction))
  assert(review.boundaries?.includes(original.boundary))
  assert(review.avoid.includes(original.feedback))
  assert(Math.ceil(Buffer.byteLength(JSON.stringify(ctx)) * 0.75) <= 8000)
  assert(visible(x, 10000).main.notes?.some((n) => n.text === original.goal))
})
test('too little room for mandatory originals causes local clarification, never silent clipping', () => {
  const x = input()
  for (const budget of [0, -1, NaN, 1, 6000])
    assert.throws(() => visible(x, budget), /CONTEXT_LIMIT/)
})
test('legacy correction with a negation after character 200 is indivisible', () => {
  const x = input(600)
  x.anchors = undefined
  x.state = empty()
  x.history = [
    { role: 'user', id: 'legacy', text: '纠正一下，' + pad('并不是讨论那件事。', 254) },
    { role: 'assistant', id: 'answer', text: '收到。' },
  ]
  const { ctx } = visible(x)
  assert.equal(ctx.priority[0].text, x.history[0].text)
  assert(!ctx.priority.some((t) => t.role !== 'user'))
})
test('empty eligible source list outranks a stale summary, goal, rejected strategy and brief', () => {
  const x = input(80)
  x.state.summary = x.anchors
  x.state.brief = ['invalid ' + original.boundary]
  x.anchors = []
  const { main, review } = visible(x)
  for (const text of Object.values(original))
    assert(!JSON.stringify({ main, review }).includes(text))
})
test('a private turn cannot revive a previous topic or force the old pending question', () => {
  for (const text of ['只看本条', '我朋友最近很焦虑', '不要参考过去的记录']) {
    const x = input()
    x.text = text
    const { ctx, main } = visible(x)
    assert.equal(main.current.text, text)
    assert.equal(ctx.state.pending, undefined)
    assert.deepEqual(ctx.memory, [])
    assert.deepEqual(ctx.recent, [])
    assert(!main.notes?.length)
  }
})
test('only source-equal user summaries survive, never stale text with a reused ID', () => {
  const x = input(80)
  x.anchors = undefined
  x.history = x.history.slice(-2)
  x.state = {
    ...empty(),
    summary: [
      { id: x.history[0].id, kind: 'goal', text: '改写过的结论' },
      { id: x.history[1].id, kind: 'goal', text: x.history[1].text },
      { id: 'expired', kind: 'feedback', text: '过期内容' },
    ],
  }
  assert.deepEqual(visible(x).ctx.state.summary, [])
})
test('a visible source must be a matching user turn even for a recovered anchor', () => {
  const x = input(60)
  x.history = [
    { role: 'assistant', id: 'source-correction', text: original.correction },
    { role: 'user', id: 'source-goal', text: '没有提过这个目标。' },
    { role: 'assistant', id: 'a', text: '我在听。' },
    { role: 'user', id: 'source-feedback', text: '我有不同的反馈。' },
  ]
  const { ctx, main, review } = visible(x)
  assert.equal(ctx.state.goal, undefined)
  assert.deepEqual(ctx.state.avoid, [])
  assert.deepEqual(
    main.notes?.map((t) => t.text),
    [original.boundary, x.state.pending],
  )
  assert.deepEqual(review.boundaries, [original.boundary])
})
test('deduplication retains a single approved goal for both dialogue and strategy', () => {
  const x = input(1940)
  const { ctx, main } = visible(x, 7600)
  assert.equal(ctx.state.goal, original.goal)
  assert.equal(main.notes?.filter((n) => n.text === original.goal).length, 1)
  assert(!ctx.state.summary?.some((s) => s.kind === 'goal'))
})
test('drop complete old turns before dropping optional cards or terminal qualified notes', () => {
  const x = input(620)
  x.history = Array.from(
    { length: 12 },
    (_, i): Turn => ({
      id: String(i),
      role: i % 2 ? 'assistant' : 'user',
      text: pad('内容' + i, 100),
    }),
  )
  const { ctx, main } = visible(x, 6600)
  assert(ctx.recent.length > 0 && ctx.recent.length < x.history.length)
  assert.equal(ctx.recent.length % 2, 0)
  assert.equal(ctx.recent.at(-1)?.id, '11')
  assert(ctx.recent.every((t, i) => t.role === (i % 2 ? 'assistant' : 'user')))
  assert.equal(ctx.memory.length, 1)
  assert.equal(main.notes?.filter((n) => Object.values(original).includes(n.text)).length, 4)
})
