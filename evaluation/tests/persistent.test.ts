import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { readFileSync } from 'node:fs'
import { db, uid, q, open } from '../../server/db'
import { accept, claim, loadInput, newThread, publish, ensure, runtimeHooks } from '../../server/store'
import { act, snapshot } from '../../server/actions'
import { checkpointKey, run } from '../../server/harness'
import { empty, observe, type Input, type State } from '../../server/domain'
import { memoryArtifact } from '../../server/specialists'
import { recall } from '../../server/recall'
import { classify } from '../../server/session'
import type { Provider } from '../../server/model'
const schema = 'persist_' + uid().replaceAll('-', '')
before(async () => {
  process.env.PGOPTIONS = '-c search_path=' + schema + ',public'
  assert.equal((await q('SELECT current_database() AS d'))[0].d, 'havenmind_v3')
  await q('CREATE SCHEMA ' + schema)
  assert.equal((await q('SELECT current_schema() AS s'))[0].s, schema)
  await q(readFileSync('server/schema.sql', 'utf8'))
})
after(async () => {
  if (/^persist_[a-f0-9]{32}$/.test(schema)) await q('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  await db.end()
})
const user = async () => {
  const owner = uid()
  await q(
    "INSERT INTO accounts(id,handle,salt,pass,model,remember) VALUES($1,$2,'x','x',true,true)",
    [owner, uid()],
  )
  const thread = await newThread(owner)
  return {
    owner,
    thread,
    send: (s: string, options?: Parameters<typeof accept>[4], key = uid()) =>
      accept(owner, thread, key, s, options),
  }
}
const fake: Provider = async (role, _p, d) => ({
  result:
    role === 'review'
      ? { verdict: 'PASS' }
      : role === 'strategy'
        ? { action: 'recommend', focus: '倾听', evidence: ['c0'] }
        : role === 'memory'
          ? { kind: 'preference', quote: (d as any).source }
          : { action: 'reply', text: '我在听。' },
  usage: { role, input: 10, output: 4, hit: 0, ms: 1 },
})
async function finish(expected: string) {
  const r = await claim()
  assert.equal(r.id, expected)
  const x = await loadInput(r)
  const result = await run(x, 'multi', {
    ...runtimeHooks(r, new AbortController().signal),
    provider: fake,
  })
  assert(!result.error)
  await publish(r, x, result)
  return { r, x, result }
}
const stub = (text: string): Input => ({
  text,
  id: uid(),
  memory: [],
  feedback: [],
  history: [],
  state: empty(),
})
test('concurrent supplements have a single winner and cannot publish the pre-merge draft', async () => {
  const a = await user(),
    first = await a.send('我的汇报推迟了')
  const old = await claim(),
    input = await loadInput(old)
  const draft = await run(input, 'multi', { provider: fake })
  const tries = await Promise.allSettled(
    ['明天再说', '只是想说说'].map((t) => a.send(t, { supplementTo: first })),
  )
  assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 1)
  const best = tries.find((t) => t.status === 'fulfilled')!
  const merged = await finish(best.value)
  assert.match(merged.x.text, /^我的汇报推迟了\n(?:明天再说|只是想说说)$/)
  await assert.rejects(publish(old, input, draft))
  assert.equal((await snapshot(a.owner)).messages.filter((m) => m.role === 'assistant').length, 1)
})
test('supplement retry is idempotent and cannot be replayed as a replacement', async () => {
  const a = await user(),
    prior = await a.send('我有些紧张'),
    key = uid()
  const extra = '尤其到了晚上'
  const id = await a.send(extra, { supplementTo: prior }, key)
  await finish(id)
  assert.equal(await a.send(extra, { supplementTo: prior }, key), id)
  await assert.rejects(a.send(extra, { replace: prior }, key))
  await assert.rejects(a.send(extra, { supplementTo: prior }))
  await assert.rejects(a.send(extra, { replace: id }))
})
test('explicit replacement discards the outstanding words and isolates tabs', async () => {
  const a = await user(),
    b = await user()
  const prior = await a.send('错误原话')
  await assert.rejects(b.send('另一账号', { supplementTo: prior }))
  await assert.rejects(
    accept(a.owner, await newThread(a.owner), uid(), '另一线程', { supplementTo: prior }),
  )
  const fixed = await a.send('实际的经历', { replace: prior })
  assert.equal((await finish(fixed)).x.text, '实际的经历')
  const next = await finish(await a.send('继续'))
  assert(!JSON.stringify(next.x).includes('错误原话'))
})
test('oversize, stale, mixed scope, and authorization changes never revive an earlier run', async () => {
  const a = await user()
  const prior = await a.send('原'.repeat(2400))
  await assert.rejects(a.send('多一字', { supplementTo: prior }))
  await assert.rejects(a.send('合并', { supplementTo: prior, isolated: true }))
  await q("UPDATE runs SET created=now()-interval '2 minutes' WHERE id=$1", [prior])
  await assert.rejects(a.send('迟到', { supplementTo: prior }))
  const v = await a.send('私密', { isolated: true })
  await assert.rejects(a.send('能合并吗', { supplementTo: v }))
  const { profile } = await snapshot(a.owner)
  await act(a.owner, { op: 'consent', model: true, remember: false, epoch: profile.epoch })
  await assert.rejects(a.send('上次的', { supplementTo: v }))
})
test('local priority outranks stale supplement or correction', async () => {
  const a = await user()
  const id = await a.send('我不想死却已经吞了很多药', { supplementTo: uid() })
  const [next] = await q('SELECT status,calls FROM runs WHERE id=$1', [id])
  assert.equal(next.status, 'local')
  assert.equal(next.calls, 0)
  assert.equal(await claim(), undefined)
  const stop = await finish(await a.send('结束对话', { replace: uid() }))
  assert.equal(stop.result.status, 'local')
})
test('only the current message in either direction, no memory write, earlier task resumes', async () => {
  const a = await user()
  await finish(await a.send('我只想说说今天的橙色马甲'))
  for (const [t, opt] of [
    ['我朋友说橙汁不好喝', false],
    ['请记住我喜欢看书', true],
    ['别用过去的聊天记录', false],
  ] as const) {
    const id = await a.send(t, { isolated: opt })
    if (opt) {
      const [row] = await q('SELECT status,calls FROM runs WHERE id=$1', [id])
      assert.equal(row.status, 'local')
      assert.equal(row.calls, 0)
      continue
    }
    const isolated = await finish(id)
    assert.equal(
      isolated.x.history.length + isolated.x.feedback.length + isolated.x.memory.length,
      0,
    )
    assert.deepEqual(isolated.x.state, empty())
  }
  const next = await finish(await a.send('继续'))
  assert.equal(next.x.history.length, 2)
  assert.equal(next.x.state.mode, 'listen')
  assert(!JSON.stringify(next.x).includes('橙汁'))
  assert.equal((await snapshot(a.owner)).memory.length, 0)
})
test('unconfirmed card never appears through prior state or feedback, confirmation enables it', async () => {
  const a = await user()
  await finish(await a.send('请记住我喜欢简短回复'))
  const [m] = (await snapshot(a.owner)).memory
  const next = await finish(await a.send('先说说'))
  assert(!JSON.stringify(next.x).includes('简短'))
  assert.equal((await q('SELECT 1 FROM memory_sources WHERE run=$1', [next.r.id])).length, 0)
  await act(a.owner, { op: 'confirm', id: m.id, version: m.version })
  assert.equal((await finish(await a.send('我最近有一点累'))).x.memory.length, 1)
})
test('only references are persisted for task pins and expired sources are rechecked', async () => {
  const a = await user()
  const first = await finish(await a.send('纠正一下，是橄榄球训练'))
  const [raw] = await q('SELECT detail FROM support_tasks WHERE id=$1', [first.r.task])
  const state = open<State>(raw.detail, a.owner + first.r.task)
  assert.equal(state.pins?.[0]?.id, first.x.id)
  assert(!JSON.stringify(state).includes('橄榄球'))
  await q("UPDATE runs SET created=now()-interval '31 days' WHERE id=$1", [first.r.id])
  const resumed = await finish(await a.send('接着说吧'))
  assert(!JSON.stringify(resumed.x).includes('橄榄球'))
})
test('reclaim charges an interrupted call even without a result checkpoint', async () => {
  const a = await user()
  await a.send('我想说说这件事')
  const r = await claim()
  const signal = new AbortController().signal
  await runtimeHooks(r, signal).reserve('revision', 30)
  await q("UPDATE runs SET until_ts=now()-interval '1 second' WHERE id=$1", [r.id])
  const second = await claim()
  await assert.rejects(ensure(r))
  const recovered = runtimeHooks(second, signal)
  assert.equal(recovered.checkpoint.roles?.revision, 1)
  await assert.rejects(recovered.reserve('revision', 20), /ROLE_LIMIT/)
  assert.equal(second.calls, 1)
  assert.equal(second.reserved, 30)
  await act(a.owner, { op: 'cancel', id: r.id })
})
test('private identifiers never enter dialogue, strategy, revision or reviewer requests', async () => {
  const x = stub('列计划没有帮助，请换个办法')
  x.history = [
    { role: 'user', id: uid(), text: '我在加班' },
    { role: 'assistant', id: uid(), text: '列计划' },
  ]
  x.memory = [{ id: uid(), kind: 'preference', text: '简短回复' }]
  x.feedback = [{ id: uid(), value: 'unhelpful', text: '列计划' }]
  let checks = 0
  const requests: string[] = []
  const out = await run(x, 'multi', {
    provider: async (role, p, d, s) => {
      requests.push(JSON.stringify(d))
      const base = await fake(role, p, d, s)
      if (role === 'dialogue')
        base.result = { action: 'reply', text: '今天听起来很忙', review: true }
      if (role === 'review' && !checks++)
        base.result = { verdict: 'REVISE', span: 's1', fix: '不推测' }
      return base
    },
  })
  assert.equal(out.status, 'published')
  assert.equal(checks, 2)
  for (const id of [x.id, ...x.history.map((t) => t.id), x.feedback[0].id, x.memory[0].id])
    assert(!requests.join().includes(id))
})
test('source excluded by pressure cannot be cited, even from a resumed draft', async () => {
  const x = stub('请查一下睡眠资料')
  for (let n = 0; n < 13; n++)
    x.history.push(
      { role: 'user', text: '很长的历史内容'.repeat(90), id: uid() },
      { role: 'assistant', text: '好的', id: uid() },
    )
  const sources = ['s1', 's2', 's3'].map((id) => ({
    id,
    doc: id,
    text: '正常资料',
    source: 'NHS',
    mode: 'hybrid',
    title: '睡眠',
    url: 'https://www.nhs.uk/topic',
    sha256: id,
  }))
  const out = await run(x, 'multi', {
    checkpoint: {
      projectionBinding: checkpointKey(x, 'multi', {}, true),
      sources,
      draft: { action: 'reply', citations: ['s3'], text: '错误引用', review: false },
    },
    provider: async (...a) => ({
      ...(await fake(...a)),
      result: { action: 'reply', text: '再次错引', citations: ['s3'] },
    }),
  })
  assert.equal(out.status, 'fallback')
  assert.equal(out.sources.length, 0)
})
test('memory quote cannot remove a qualifier or turn a refusal into a preference', () => {
  for (const [text, quote] of [
    ['请记住我不喜欢列清单', '喜欢列清单'],
    ['请记住只有周末愿意早起', '愿意早起'],
    ['请记住除非我提出，别给建议', '别给建议'],
  ]) {
    assert.throws(() => memoryArtifact({ quote, kind: 'preference' }, text))
  }
  assert.equal(
    memoryArtifact({ kind: 'preference', quote: '我不喜欢列清单' }, '请记住，我不喜欢列清单').quote,
    '我不喜欢列清单',
  )
})
test('current user can override a global preference without mutating the card', () => {
  const bank = [{ id: 'p', kind: 'preference', text: '回复简洁点' }]
  for (const q of ['这次详细讲讲', '只看本条', '请不要记下这件事']) {
    assert.deepEqual(recall(q, classify(q), bank), [])
  }
  assert.deepEqual(recall('你好', classify('你好'), bank), bank)
})
test('tool policy denial stays local, isolating state even with injected data', async () => {
  const x = stub('我朋友说最近很累')
  x.history = [{ role: 'user', id: uid(), text: '旧内容' }]
  x.memory = [{ id: uid(), text: '旧偏好', kind: 'goal' }]
  x.state.goal = '旧目标'
  x.feedback = [{ id: uid(), text: '旧反馈', value: 'unhelpful' }]
  const payloads: string[] = []
  const out = await run(x, 'multi', {
    provider: async (...args) => {
      payloads.push(JSON.stringify(args[2]))
      return fake(...args)
    },
  })
  assert(observe(x).third)
  assert.equal(out.status, 'published')
  assert(!payloads.join('').includes('旧'))
})
