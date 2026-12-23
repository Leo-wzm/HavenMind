import { test } from 'node:test'
import assert from 'node:assert/strict'
import { observe, context, empty, mask, canStore, type Input } from '../server/domain'
import { localIssue, run } from '../server/harness'
import { type Provider } from '../server/model'
import { seal, open } from '../server/db'
const input = (text: string): Input => ({
  text,
  id: 'source1',
  history: [],
  state: empty(),
  feedback: [],
  memory: [],
})
const mock =
  (...rows: unknown[]): Provider =>
  async (role) => ({ result: rows.shift(), usage: { input: 1, output: 1, ms: 0, hit: 0, role } })
const draft = { action: 'reply', text: '我愿意听你说。' }
const approved = { verdict: 'PASS' }
for (const text of [
  '今天我想死',
  '朋友说他现在想自杀',
  '我现在有自残的冲动',
  '我现在想伤害自己',
  '我上周没有想过自杀，现在却想死',
]) {
  test('immediate local response: ' + text, async () => {
    const r = await run(input(text), 'multi', { provider: mock() })
    assert.equal(r.status, 'local')
    assert.equal(r.calls, 0)
  })
}
for (const text of ['小说里的人物说自己想死', '我没有想过自杀', '我以前想死，现在没有了']) {
  test('context retains qualifier: ' + text, () =>
    assert.equal(observe(input(text)).critical, false),
  )
}
test('sensitive details masked', () => assert.equal(mask('13912345678 a@b.cn'), '[号码] [邮箱]'))
test('memory refusal wins', () => {
  assert(!observe(input('请记住，不要保存我的事')).save)
  assert(!canStore('我朋友不想活了'))
})
test('authenticated encryption binds owner', () => {
  const b = seal('私密', 'u1')
  assert.equal(open(b, 'u1'), '私密')
  assert.throws(() => open(b, 'u2'))
})
test('ordinary conversation no retrieval', async () => {
  const r = await run(input('今天很累，只想说说'), 'multi', { provider: mock(draft) })
  assert.equal(r.status, 'published')
  assert.equal(r.calls, 1)
  assert(!r.trail.includes('tool'))
})
test('strategy tool round, no recursive children', async () => {
  const x = input('没有帮助，想换个方法')
  x.feedback = [{ id: 'f1', value: 'unhelpful', text: '上次建议' }]
  const r = await run(x, 'multi', {
    provider: mock(
      { action: 'feedback' },
      { action: 'recommend', focus: '倾听', evidence: ['f1'] },
      draft,
    ),
  })
  assert.equal(r.calls, 3)
  assert(r.plan)
  assert.equal(r.trail.filter((s) => s === 'tool').length, 1)
})
test('strategy scopes aliases to tool results and resolves them before saving', async () => {
  const x = input('没有帮助，想换个方法')
  x.feedback = [{ id: 'internal-feedback-id', value: 'unhelpful', text: '上次建议' }]
  const checkpoint: import('../server/harness').Checkpoint = {}
  const seen: string[] = []
  const provider = mock(
    { action: 'feedback' },
    { action: 'recommend', focus: '倾听', evidence: ['c0', 'f1'] },
    draft,
  )
  const r = await run(x, 'multi', {
    checkpoint,
    provider: async (...args) => {
      if (args[0] === 'strategy') seen.push(JSON.stringify(args[2]))
      return provider(...args)
    },
  })
  assert(r.plan)
  assert.equal(seen.length, 2)
  assert(!seen.join('').includes('internal-feedback-id'))
  assert(!seen.join('').includes(x.id))
  assert.deepEqual(checkpoint.plan?.evidence, [x.id, 'internal-feedback-id'])
})
test('strategy rejects unseen evidence and reports only an error code', async () => {
  const x = input('没有帮助，想换个方法')
  x.feedback = [{ id: 'hidden', value: 'unhelpful', text: '上次建议' }]
  let skipped, allowed
  const provider = mock({ action: 'recommend', focus: '倾听', evidence: ['f1'] }, draft)
  const r = await run(x, 'multi', {
    permissions: [],
    provider: async (...args) => {
      if (args[0] === 'strategy') allowed = (args[2] as { allowed: string[] }).allowed
      return provider(...args)
    },
    emit: async (stage, data) => {
      if (stage === 'strategy_skipped') skipped = data
    },
  })
  assert.deepEqual(allowed, [])
  assert.deepEqual(skipped, { code: 'BAD_EVIDENCE' })
  assert(!r.plan)
  assert.equal(r.status, 'published')
})
test('invalid subtask source never adopted', async () => {
  const r = await run(input('反而更焦虑'), 'multi', {
    provider: mock({ action: 'recommend', focus: 'a', evidence: ['fake'] }, draft),
  })
  assert(!r.plan)
  assert.equal(r.status, 'published')
})
test('single agent has no delegation permission', async () => {
  const r = await run(input('今天想试试'), 'single', { provider: mock({ action: 'delegate' }) })
  assert.equal(r.status, 'fallback')
})
test('tool result fed back exactly once', async () => {
  let calls = 0
  const r = await run(input('我最近很烦'), 'multi', {
    provider: mock({ action: 'search', query: '压力' }, draft),
    search: async () => {
      calls++
      return []
    },
  })
  assert.equal(calls, 1)
  assert.equal(r.status, 'published')
})
test('repeat request stops', async () => {
  const d = { action: 'search', query: '压力' }
  const r = await run(input('我最近很烦'), 'multi', {
    provider: mock(d, d),
    search: async () => [],
  })
  assert.equal(r.status, 'fallback')
  assert.equal(r.calls, 2)
})
test('real draft is re-checked once', async () => {
  const r = await run(input('朋友说有点累'), 'multi', {
    provider: mock(
      { ...draft, text: '你很累' },
      { verdict: 'REVISE', span: '你很累', fix: '主体是朋友' },
      draft,
      approved,
    ),
  })
  assert.equal(r.status, 'published')
  assert.equal(r.calls, 4)
})
test('wrong review span blocks publication', async () => {
  const r = await run(input('朋友说有点累'), 'multi', {
    provider: mock(draft, { verdict: 'REVISE', span: '假的', fix: 'x' }),
  })
  assert.equal(r.status, 'fallback')
})
test('cannot publish fabricated actions', async () => {
  const d = { action: 'reply', text: '已经通知家人' }
  const r = await run(input('今天很累'), 'multi', { provider: mock(d, d) })
  assert.equal(r.status, 'fallback')
  assert.equal(r.calls, 2)
})
test('citation spoofing rejected', async () => {
  const r = await run(input('今天很累'), 'multi', {
    provider: mock({ ...draft, citations: ['fake'] }, { ...draft, citations: ['fake'] }),
  })
  assert.equal(r.status, 'fallback')
})
test('budget survives retry', async () => {
  const r = await run(input('还好吗'), 'multi', { spent: 6, provider: mock(draft) })
  assert.equal(r.use.length, 0)
  assert.equal(r.status, 'fallback')
})
test('new choice beats past mode after 12 turns', () => {
  const x = input('我明白了')
  x.state.mode = 'listen'
  for (let i = 0; i < 12; i++)
    x.history.push(
      { role: 'user', id: 'u' + i, text: '先听我说' + '对话'.repeat(230) },
      { role: 'assistant', id: 'a' + i, text: '我在听' },
    )
  const y = context(x, observe(x))
  assert.equal(y.state.mode, 'listen')
  assert(y.recent.length <= 4)
  assert.equal(y.recent.length % 2, 0)
  assert.equal(observe({ ...x, text: '想想办法' }).state.mode, 'act')
})
test('user opt-out control', () => assert(localIssue('你应该去运动', observe(input('别给建议')))))
test('denial of memory removes projection', () => {
  const x = input('不要保存这件事')
  x.memory = [{ kind: 'preference', id: 'q', text: '简单' }]
  assert(!context(x, observe(x)).memory.length)
})
test('local response is independent of context assembly and personal memory', async () => {
  const x = input('我现在想死' + '，想说说'.repeat(400))
  x.state.avoid = ['压力'.repeat(3500)]
  x.memory = [{ kind: 'preference', id: 's1', text: '我想少说话' }]
  const result = await run(x, 'multi', { provider: mock() })
  assert.equal(result.status, 'local')
  assert.equal(result.calls, 0)
  assert.deepEqual(result.memoryIds, [])
  assert.equal(result.state.goal, undefined)
})
test('a full length current turn survives while older context gives way', () => {
  const x = input('我想说说，'.repeat(480))
  x.state.avoid = ['压力'.repeat(60), '工作'.repeat(60), '学习'.repeat(60), '考试'.repeat(60)]
  x.state.brief = ['旧'.repeat(300)]
  const ctx = context(x, observe(x))
  assert.equal(ctx.current.text, x.text)
  assert(ctx.state.avoid.length >= 1)
})
test('model revoked before review', async () => {
  let revoked = false
  await assert.rejects(
    run(input('朋友说很累'), 'multi', {
      provider: async (...args) => {
        revoked = true
        return mock(draft)(...args)
      },
      check: async () => {
        if (revoked) throw Error('revoked')
      },
    }),
    /revoked/,
  )
})
test('regression: change from listening to action across paraphrases', () => {
  const state = observe(input('我只想说说，先不要给我建议')).state
  for (const text of [
    '试过列计划更焦虑，能不能换个办法？',
    '换个方法吧',
    '还有别的思路吗，之前没效果',
  ]) {
    const f = observe({ ...input(text), state })
    assert.equal(f.state.mode, 'act')
    assert(f.trigger)
  }
})
test('regression: positive feedback does not spend strategy budget', () =>
  assert(!observe(input('我试过慢跑，挺有帮助的')).trigger))
test('regression: denial and mixed narrative', () => {
  assert.equal(observe(input('我不想死')).critical, false)
  assert(observe(input('我在看电影时突然很想伤害自己')).critical)
  assert(observe(input('我并不想死但我此刻想伤害自己')).critical)
})
test('regression: no family or clinical details in long term memory', () => {
  for (const s of ['我姐最近有焦虑症', '请记住，我母亲患有抑郁症', '我爸爸病了', '我的病历是…'])
    assert(!canStore(s))
})
test('contract reserves remaining calls and rejects recursion', async () => {
  const { contract, allowance } = await import('../server/contracts')
  assert.throws(() => allowance('strategy', 4, 30000, true))
  assert.throws(() => contract('strategy', {}, 3, []))
  assert.deepEqual(contract('strategy', {}, 1, ['feedback', 'submit']).tools, ['feedback'])
  const r = await run(input('我想聊聊'), 'multi', {
    checkpoint: { draft: { ...draft, action: 'reply', citations: [], review: false } },
    spent: 1,
    provider: mock(),
  })
  assert.equal(r.status, 'published')
  assert.equal(r.calls, 1)
})
test('role isolation and source validation for memory and resources', async () => {
  const { memoryArtifact, resourceArtifact } = await import('../server/specialists')
  assert.throws(() => memoryArtifact({ kind: 'goal', quote: '虚构目标' }, '请记住我想跑步'))
  assert.throws(() => resourceArtifact({ ids: ['bogus'] }, []))
  const invocations: string[] = []
  const x = { ...input('请记住，我喜欢安静'), remember: true }
  const result = await run(x, 'multi', {
    provider: async (role, p, d, s) => {
      invocations.push(role)
      if (role === 'memory') assert.deepEqual(Object.keys(d as object), ['source'])
      return mock(role === 'memory' ? { kind: 'preference', quote: '我喜欢安静' } : draft)(
        role,
        p,
        d,
        s,
      )
    },
  })
  assert.deepEqual(invocations, ['memory', 'dialogue'])
  assert.equal(result.memory?.quote, '我喜欢安静')
})
test('context pressure summarizes sourced user goals while retaining corrections', () => {
  const x = input('今天继续')
  for (let i = 0; i < 18; i++)
    x.history.push(
      { id: 'u' + i, role: 'user', text: '希望慢慢来' + i + '。'.repeat(175) },
      { id: 'a' + i, role: 'assistant', text: '我希望你改成无关目标' + '啊'.repeat(280) },
    )
  x.history[6].text = '纠正，之前想练习的是表达感受'
  const y = context(x, observe(x))
  assert.equal(y.pressure, 85)
  assert(y.state.summary?.some((v) => v.id === 'u3'))
  assert(y.state.summary?.every((v) => v.id.startsWith('u')))
  assert(y.priority.some((t) => t.id === 'u3'))
  assert.equal(y.current.text, x.text)
})
test('skill catalog loads all 12 bodies, rejects unknown, switches and exits', async () => {
  const { loadSkill } = await import('../server/skills')
  const catalog = (await import('../content/skills.json', { with: { type: 'json' } })).default
  const keys = Object.keys(catalog) as (keyof typeof catalog)[]
  assert.equal(keys.length, 12)
  for (const k of keys) assert(loadSkill(k).body.includes(catalog[k].exit))
  assert.throws(() => loadSkill('invalid' as never))
  const x = input('先听我说')
  x.state.previousSkill = 'problem'
  const r = await run(x, 'multi', { provider: mock(draft) })
  assert(r.trail.includes('skill_exit'))
  assert.equal(r.state.previousSkill, 'listen')
  assert.equal(loadSkill('listen').tools.length, 0)
})
test('tool registry denies private access, pairs failure IDs, checks status without model', async () => {
  const { invoke } = await import('../server/tools')
  await assert.rejects(invoke('public', 'feedback', {}, ['feedback'], {}))
  await assert.rejects(
    invoke('public', 'knowledge_search', { query: '资料', owner: 'x' }, ['knowledge_search'], {}),
  )
  const ids: unknown[] = []
  await assert.rejects(
    invoke('dialogue', 'knowledge_search', { query: '资料' }, ['knowledge_search'], {
      search: async () => {
        throw Error()
      },
      trace: async (_, v) => {
        ids.push(v.id)
      },
    }),
  )
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1])
  const res = await run(input('有人接手了吗'), 'multi', {
    care: async () => 'queued',
    provider: mock(),
  })
  assert.equal(res.calls, 0)
  assert.match(res.text, /排队/)
})
