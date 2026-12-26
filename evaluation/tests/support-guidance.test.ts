import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify } from '../../server/session'
import { guidance, guidancePrompt } from '../../server/support-guidance'
import { empty, type Input } from '../../server/domain'
import { run, checkpointKey } from '../../server/harness'
import { executeTurn } from '../../server/runtime'
import type { Provider } from '../../server/model'

const minimal = (text: string): Input => ({
  text,
  id: 'local',
  state: empty(),
  memory: [],
  history: [],
  feedback: [],
})
const direct = (text: string) => ({ current: { text } })
const declined = [{ text: '列清单', value: 'declined' }]
test('a constraint on how an action is done does not preclude asking for other suggestions', () => {
  for (const t of [
    '我想要一个不用出门的办法',
    '刚才那一招我不想用了。能给个别的办法吗？',
    '能不能换个方法？',
    '还有别的思路吗？',
    '不想用之前那种办法。能给个别的思路吗？',
    '先前我说只想聊，但是现在可以给我建议了。',
    '有没有不需要写字的办法？',
    '帮我换一种不看手机的方式',
  ]) {
    const f = classify(t)
    assert.equal(f.listen, false, t)
    assert.equal(f.act, true, t)
  }
  for (const t of [
    '别给我提建议，我只想说说',
    '不用再给我想任何办法。',
    '我不想试别的方法',
    '能不能不提建议，陪我就好？',
    '我不想再听任何建议',
    '这次不用帮我想办法',
    '请先听我讲，不需要方法',
  ]) {
    const f = classify(t)
    assert.equal(f.listen, true, t)
    assert.equal(f.act, false, t)
  }
  assert(classify('你说的并不是没有帮助').positive)
  assert(!classify('我怎么这么没用啊').bad)
  assert(!classify('这个方法没用过，我不知道').bad)
  assert(classify('今天就说到这里吧').finish)
  assert(!classify('说到这里我有个问题').finish)
})
test('support controls are whitelisted and per turn, never a text-to-system channel', () => {
  const markers = '用户自主添加的虚构标记DO_NOT_FORWARD'
  const projection = { ...direct('我愿意再试那个方法，' + markers), feedback: declined }
  assert.deepEqual(guidance(projection), ['reopen'])
  assert(!guidancePrompt(projection).includes(markers))
  assert(!guidance({ ...projection, ...direct('我没有改主意，还不想再试') }).includes('reopen'))
  assert.deepEqual(guidance(direct('我不想再说了，请别追问。')), ['respect'])
  assert.deepEqual(guidance(direct('我想问明天的安排。')), [])
  assert.deepEqual(
    guidance({ ...direct('嗯。'), recent: [{ role: 'assistant', text: '愿意说说吗？' }] }),
    ['rest'],
  )
  assert(guidance({ ...direct('能不能换个方法？'), feedback: declined }).includes('adapt'))
  assert(
    !guidance({
      ...direct('我想听你说我应该怎么办。'),
      mode: 'listen',
      feedback: declined,
    }).includes('adapt'),
  )
  assert(guidance(direct('你就说对方肯定是故意的，对不对？')).includes('check'))
  assert(
    guidance({
      ...direct('我才发现另一条信息。'),
      recent: [{ role: 'user', text: '都是我的错。' }],
    }).includes('update'),
  )
})
test('respect present wishes across explanation, reopening, quotation and hypothetical speech', () => {
  const cues = (text: string) => guidance({ ...direct(text), feedback: declined })
  assert.deepEqual(cues('上次没弄懂，还没试过。能用一个例子示范吗？'), ['explain'])
  assert.deepEqual(cues('刚才你说的休息一小会儿，是指多久？'), ['explain'])
  assert.deepEqual(cues('那个步骤具体要简化到什么程度？'), ['explain'])
  assert.deepEqual(cues('现在我愿意重新试一下，请给个例子。'), ['reopen'])
  for (const text of [
    '我没改主意，先前这办法我还是不想试。',
    '“我改主意了，想再试试。”是小林说的。我仍然不愿意。',
    '假如我改主意了，我会告诉你的。',
    '我差点说「我愿意再试」，但还是不做了。',
    '改主意的是我的行程。我依然不愿意采纳那个建议。',
  ]) {
    assert(!cues(text).includes('reopen'), text)
  }
  const text = '朋友说“我改主意了，想试试”。我只想跟你讲讲为什么不舍得毕业。'
  assert.deepEqual(cues(text), ['respect'])
  assert(classify(text).listen)
  assert(!classify(text).knowledge)
  assert(classify('请帮我查一下“压力”相关的可靠资料。').knowledge)
})
test('negating bare listening still permits an explicit request for public evidence', () => {
  for (const t of [
    '我不想只听道理，能帮我查一下资料吗？',
    '我不希望只听鼓励，想查证一下散步改善情绪的依据。',
    '我不愿只听自己的猜测。请帮我查一下压力的常见表现。',
  ]) {
    assert.equal(classify(t).listen, false, t)
    assert(classify(t).knowledge, t)
  }
  for (const t of ['今天请只听我讲。', '不用查资料，请先听我说。', '只想说说，别给我建议。']) {
    assert(classify(t).listen, t)
    assert(!classify(t).knowledge, t)
  }
})
test('a minimal feedback observation has no quote, survives only the current task, and never grants other tools', async () => {
  const x = minimal('刚才那个方法没帮助，请换一种办法。')
  x.history = [
    { id: 'u', role: 'user', text: '我心里有点烦' },
    { id: 'a', role: 'assistant', text: '先把物品放在靠窗的桌面上。' },
  ]
  x.feedback = [{ id: 'a', text: x.history[1].text, value: 'declined' }]
  const sent: string[] = []
  const provider: Provider = async (role, p, data) => {
    if (role === 'strategy') sent.push(JSON.stringify(data))
    const result =
      role === 'strategy'
        ? { action: 'recommend', focus: '了解当下的困难', evidence: ['f1'] }
        : role === 'dialogue'
          ? { action: 'reply', text: '前面那一步让你有些失望。' }
          : { verdict: 'PASS' }
    return { result, usage: { role, ms: 0, input: 1, output: 1, hit: 0 } }
  }
  const out = await run(x, 'multi', { feedbackMode: 'marker', provider, guidance: true })
  assert.equal(out.status, 'published')
  assert.equal(out.plan, true)
  assert.equal(sent.length, 1)
  assert.deepEqual(JSON.parse(sent[0]).observation, [{ id: 'f1', value: 'declined' }])
  assert.deepEqual(JSON.parse(sent[0]).allowed, [])
  assert(!sent[0].includes('靠窗'))
  const routed = await run(x, 'multi', { provider, feedbackMode: 'conditional', guidance: true })
  assert(!routed.plan)
  assert.equal(routed.calls, 1)
  assert.notEqual(
    checkpointKey(x, 'multi', { guidance: false }),
    checkpointKey(x, 'multi', { guidance: true }),
  )
})
test('ordinary dialogue guidance cannot silence emergency checks or grant a profile read', async () => {
  const call: Provider = async () => {
    throw Error('unexpected model')
  }
  const urgent = await executeTurn(minimal('先别追问，我正在伤害自己。'), 'multi', {
    guidance: true,
    provider: call,
  })
  assert.equal(urgent.status, 'local')
  assert.equal(urgent.calls, 0)
  const prompts: string[] = []
  const x = minimal('我想再试一次，我改主意了。')
  x.feedback = declined.map((r) => ({ ...r, id: 'old' }))
  await run(x, 'multi', {
    guidance: true,
    read: { feedback: false },
    provider: async (role, prompt) => {
      prompts.push(prompt)
      return {
        result: { action: 'reply', text: '你希望从哪里开始？' },
        usage: { role, ms: 0, input: 1, output: 1, hit: 0 },
      }
    },
  })
  assert(prompts.length > 0)
  assert(!prompts.some((p) => p.includes('旧办法')))
})
test('clarifying an earlier suggestion cannot spend the lookup budget unless a source is requested', async () => {
  for (const text of [
    '能解释一下你刚才说的分类办法吗？',
    '用这个例子解释一下上句话可以吗？',
    '你提到的“先准备一步”具体是什么意思？',
  ]) {
    const x = minimal(text)
    const f = classify(text)
    assert(!f.knowledge && f.declineLookup, text)
    const out = await run(x, 'multi', {
      provider: async (role, _p, data) => {
        if (role === 'dialogue') assert(!(data as { allowed: string[] }).allowed.includes('search'))
        return {
          result: { action: 'reply', text: '你可以先把眼前一件事分成两步。' },
          usage: { role, ms: 1, input: 1, output: 1, hit: 0 },
        }
      },
    })
    assert.equal(out.status, 'published')
    assert(!out.trail.includes('tool'))
  }
  assert(classify('能解释一下你刚才说的睡眠和运动的研究依据吗？').knowledge)
  assert(classify('帮我查一下你刚才说的压力调节资料').knowledge)
})
