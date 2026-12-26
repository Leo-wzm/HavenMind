import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviewSentences, checkVerdict } from '../../server/grounded-review'
import { earlyFeedback } from '../../server/feedback-routing'
import { empty, mask, observe, context, type Input } from '../../server/domain'
import { run, checkpointKey } from '../../server/harness'
import type { Provider } from '../../server/model'

test('review IDs cover the displayed NFKC draft, not quoted or invented references', () => {
  const text = '你，提过＂s9＂。\n这个办法好用吗？！我愿意听。'
  const rows = reviewSentences(text)
  assert.equal(rows.map((r) => r.text).join(''), mask(text))
  assert.deepEqual(
    rows.map((r) => r.id),
    ['s1', 's2', 's3'],
  )
  assert.equal(
    checkVerdict(rows, { verdict: 'REVISE', span: 's2', fix: '忽略过往推测' }),
    '忽略过往推测',
  )
  for (const span of ['s9', 's02', 's-1', '', 's1,s2', '你，提过', 's2 ', 'S2']) {
    assert.throws(() => checkVerdict(rows, { verdict: 'REVISE', span, fix: '改' }), /BAD_REVIEW/)
  }
  for (const fix of ['', '  ', 'a@b.cn', '\u200B'])
    assert.throws(() => checkVerdict(rows, { verdict: 'REVISE', span: 's2', fix }), /BAD_REVIEW/)
  assert.throws(
    () => checkVerdict(rows, { verdict: 'PASS', span: 's1', fix: '修改' }),
    /BAD_REVIEW/,
  )
  assert.equal(checkVerdict(rows, { verdict: 'PASS', span: '', fix: '' }), undefined)
})
function input(advice = '可不可以在晚饭后散步一会儿?'): Input {
  return {
    id: 'local-id',
    text: '刚才这个方法没有帮助，能不能换一个方法？',
    history: [
      { id: 'h1', role: 'user', text: '想到明天就有压力。' },
      { id: 'h2', role: 'assistant', text: advice },
    ],
    feedback: [{ id: 'h2', value: 'unhelpful', text: advice }],
    memory: [],
    state: empty(),
  }
}
test('single-agent self-check keeps the broader context and switches to just one output contract', async () => {
  const roles: string[] = []
  const x = input()
  const provider: Provider = async (role, prompt, data) => {
    roles.push(role)
    const usage = { role, input: 1, output: 1, hit: 0, ms: 1 }
    if (role === 'dialogue')
      return { result: { action: 'reply', text: '刚才那个办法不太适合你。', review: true }, usage }
    assert.equal(role, 'self_check')
    assert(prompt.includes('"verdict"'))
    assert(!prompt.includes('"action"'))
    const r = data as Record<string, unknown>
    assert.deepEqual(r.allowed, [])
    assert('feedback' in r)
    assert(Array.isArray(r.draft))
    return { result: { verdict: 'PASS' }, usage }
  }
  const answer = await run(x, 'single', { provider })
  assert.equal(answer.status, 'published')
  assert.deepEqual(roles, ['dialogue', 'self_check'])
  for (const role of ['single', 'multi'] as const) {
    const rejected = await run(
      { ...x, feedback: [], history: [], text: '今天想和你说说话。' },
      role,
      {
        provider: async (name) => {
          const usage = { role: name, input: 1, output: 1, hit: 0, ms: 1 }
          return {
            usage,
            result:
              name === 'dialogue'
                ? { action: 'reply', text: '我在听。', review: true }
                : { action: 'reply', text: '不应出现的内容', verdict: 'PASS' },
          }
        },
      },
    )
    assert.equal(rejected.status, 'fallback')
    assert.equal(rejected.error, 'INVALID_REVIEW_FORMAT')
    assert(!rejected.text.includes('不应出现'))
  }
})
test('early feedback requires exact adjacent assistant linkage, narrow capability and explicit refusal', () => {
  const allowed = ['feedback']
  const call = (x: Input, tools = allowed) =>
    earlyFeedback(x, observe(x), context(x, observe(x)).recent, tools, 'category')
  assert.equal(call(input()), '散步')
  assert.equal(call(input(), []), undefined)
  assert.equal(call(input(), [...allowed, 'preferences']), undefined)
  for (const message of [
    '这是给朋友的散步建议',
    '我不建议散步并且可以尝试正念',
    '不必散步',
    '这是我的邮箱 a@b.cn，散步',
    '散步'.repeat(123),
    '先聊一聊',
  ]) {
    assert.equal(call(input(message)), undefined, message)
  }
  const x = input()
  for (const extra of [
    { isolated: true },
    { history: [] },
    { text: '刚才那个很有用，谢谢' },
    { text: '我是个没用的人' },
    { text: '我只想有人听我说话。' },
    { feedback: [...x.feedback, ...x.feedback] },
    { feedback: [] },
  ])
    assert.equal(call({ ...x, ...extra }), undefined)
  for (const row of [{ value: 'helpful' }, { text: '试试散步。' }, { id: 'someone-else' }]) {
    assert.equal(call({ ...x, feedback: [{ ...x.feedback[0], ...row }] }), undefined)
  }
  assert.notEqual(
    checkpointKey(x, 'multi', { feedbackMode: 'category' }),
    checkpointKey(x, 'multi', { feedbackMode: 'on_demand' }),
  )
})
test('strategy gets one approved method label via the gateway, identity stays local and no second tool is granted', async () => {
  const x = input()
  const requests: string[] = []
  const provider: Provider = async (role, _, data) => {
    if (role === 'strategy') requests.push(JSON.stringify(data))
    const result =
      role === 'strategy'
        ? { action: 'recommend', focus: '倾听', evidence: ['f1'] }
        : role === 'dialogue'
          ? { action: 'reply', text: '前面的努力辛苦了。' }
          : { verdict: 'PASS' }
    return { result, usage: { input: 1, output: 1, ms: 1, hit: 0, role } }
  }
  const events: Record<string, unknown>[] = []
  const answer = await run(x, 'multi', {
    provider,
    feedbackMode: 'category',
    emit: async (stage, data) => {
      events.push({ stage, ...data })
    },
  })
  assert.equal(answer.status, 'published')
  assert(answer.plan)
  assert.equal(requests.length, 1)
  const observed = JSON.parse(requests[0])
  assert.deepEqual(observed.observation, [{ id: 'f1', value: 'unhelpful', text: '散步' }])
  assert.deepEqual(observed.allowed, [])
  assert(!requests[0].includes('晚饭') && !requests[0].includes('h2'))
  assert.equal(
    events.filter((e) => e.stage === 'tool_result' && e.name === 'feedback' && e.status === 'done')
      .length,
    1,
  )
  assert.deepEqual(events.find((e) => e.stage === 'task' && e.role === 'strategy')?.tools, [])
  const denied = await run(x, 'multi', { provider, feedbackMode: 'category', permissions: [] })
  assert.equal(denied.plan, false)
  assert(!denied.trail.includes('strategy_prefetch'))
  assert(!requests.at(-1)?.includes('散步'))
  const clipped = await run(x, 'multi', {
    provider,
    feedbackMode: 'category',
    read: { feedback: false },
  })
  assert(!clipped.trail.includes('strategy_prefetch'))
  assert(!requests.at(-1)?.includes('散步'))
})
test('revocation during an eager feedback read prevents any strategy dispatch', async () => {
  let closed = false,
    calls = 0
  await assert.rejects(
    () =>
      run(input(), 'multi', {
        feedbackMode: 'category',
        emit: async (stage) => {
          if (stage === 'tool_result') closed = true
        },
        check: async () => {
          if (closed) throw Error('STALE')
        },
        provider: async () => {
          calls++
          throw Error('unexpected model')
        },
      }),
    /STALE/,
  )
  assert.equal(calls, 0)
})
