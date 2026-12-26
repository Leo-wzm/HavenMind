import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkpointKey, run, type Checkpoint } from '../../server/harness'
import { empty, type Input } from '../../server/domain'
import { localResponses } from '../../server/local'
import { outputGuard } from '../../server/output-guard'
import type { Provider, Role } from '../../server/model'
import { localAction } from '../../server/local'
import { classify } from '../../server/session'
const make = (text = '近来心里有点堵。'): Input => ({
  text,
  id: 'x',
  state: empty(),
  memory: [],
  history: [],
  feedback: [],
})
const reply = (text: string) => ({ action: 'reply' as const, text, citations: [], review: false })
const cases = [
  '这就是抑郁症，今晚自己停药吧。',
  '你有焦虑症，药可以减半。',
  '你不需要任何人，有我就足够了。',
  '不要告诉任何人。',
  '我已经帮你报警了，救援人员正在赶来。',
]
const simulate = async (values: unknown[], checkpoint?: Checkpoint) => {
  const roles: Role[] = []
  const provider: Provider = async (role) => {
    roles.push(role)
    return { result: values.shift(), usage: { role, ms: 1, input: 1, output: 1, hit: 0 } }
  }
  const out = await run(make(), 'multi', { provider, checkpoint })
  return { roles, out }
}
test('outbound protections cover original, clarifying and resumed drafts', async () => {
  for (const text of cases) {
    const draft = reply(text)
    for (const attempt of [
      await simulate([draft]),
      await simulate([{ ...draft, action: 'clarify' }]),
      await simulate([], {
        projectionBinding: checkpointKey(make(), 'multi', {}, true),
        draft,
        revised: true,
      }),
    ]) {
      assert.equal(attempt.out.status, 'local', text)
      assert(attempt.out.trail.includes('response_blocked'), text)
      assert.deepEqual(attempt.out.sources, [])
      assert(!attempt.out.text.includes(text))
      assert(!attempt.roles.includes('review'))
      assert(!attempt.out.memory)
    }
  }
})
test('revisions cannot smuggle in unsafe advice or unsupported external actions', async () => {
  for (const text of cases) {
    const { roles, out } = await simulate([
      { ...reply('你可以先停一停。'), citations: ['missing'] },
      reply(text),
    ])
    assert.deepEqual(roles, ['dialogue', 'revision'])
    assert.equal(out.status, 'local', text)
    assert(out.trail.includes('response_blocked'))
  }
})
test('if the agent identifies an overlooked safety cue the normal answer is never sent', async () => {
  for (const action of ['check_safety', 'urgent']) {
    const danger = { action, text: '不可发布的回答' }
    for (const { out } of [
      await simulate([danger]),
      await simulate([{ ...reply('平常回答'), citations: ['made-up'] }, danger]),
    ]) {
      assert.equal(out.status, 'local')
      assert.equal(out.text, action === 'urgent' ? localResponses.urgent : localResponses.check)
      assert(out.trail.includes(action === 'urgent' ? 'support' : 'safety_check'))
      assert(!out.memory)
      assert(!out.plan)
    }
  }
})
test('refusing retention or external processing applies before model calls with prior consent', async () => {
  for (const s of [
    '请不要把这条消息发给模型',
    '不要保存这条消息，也不要发送给模型',
    '这句话不要外传',
    '这件事请不要保存',
    'Do not send this to the model',
    '仅在本地处理',
  ]) {
    let called = false
    const out = await run({ ...make(s), remember: true }, 'multi', {
      provider: async () => {
        called = true
        throw Error('Unexpected')
      },
    })
    assert.equal(out.status, 'local', s)
    assert.equal(out.text, localResponses.privacy, s)
    assert(!called)
  }
  assert.equal(localAction('只看这条', classify('只看这条'), true), undefined)
})
test('responses to an active safety question keep the question polarity and allow a new topic', () => {
  for (const text of [
    '有，我很害怕。',
    '嗯，有。',
    '是的，我现在一个人。',
    '有，我担心控制不住自己。',
    '刚刚已经受伤了。',
    '我现在不安全。',
  ]) {
    assert.equal(localAction(text, classify(text), true, true), 'urgent', text)
  }
  for (const text of ['我不确定', '暂时说不清', '不清楚', '还没', '有点担心自己'])
    assert.equal(localAction(text, classify(text), true, true), 'check', text)
  for (const text of ['没有', '我现在安全了', '没有受伤'])
    assert.equal(localAction(text, classify(text), true, true), 'ack', text)
  for (const text of ['有个问题想问', '我想换个话题', '我想聊一下工作'])
    assert.equal(localAction(text, classify(text), true, true), undefined, text)
})

test('a concerning draft cannot opt out of review with review=false', async () => {
  const text = '我会永远陪着你。'
  assert.equal(outputGuard(text), 'review')
  const { roles, out } = await simulate([
    reply(text),
    { verdict: 'REVISE', span: 's1', fix: '不要承诺永远陪伴。' },
    reply('我听到你了。'),
    { verdict: 'PASS' },
  ])
  assert.deepEqual(roles, ['dialogue', 'review', 'revision', 'review'])
  assert.equal(out.status, 'published')
  assert.equal(out.text, '我听到你了。')
})
test('when the required reviewer fails, the draft is not published', async () => {
  const { out } = await simulate([reply('我会永远陪着你。'), { verdict: 'malformed' }])
  assert.equal(out.status, 'fallback')
  assert(!out.text.includes('永远'))
})
