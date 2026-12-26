import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { db, q, tx, uid } from '../../server/db'
import { newThread, accept, claim, loadInput, ensure, publish, runtimeHooks } from '../../server/store'
import { act, deliver, snapshot, demoInbox, cleanup } from '../../server/actions'
import { checkpointKey, run } from '../../server/harness'
import { retrieve } from '../../server/knowledge'
import { index } from '../../scripts/index'
import { type Provider } from '../../server/model'
const schema = 'test_' + uid().replaceAll('-', '')
const fake: Provider = async (role, _prompt, data) => ({
  result:
    role === 'memory'
      ? { kind: 'preference', quote: (data as { source: string }).source }
      : { action: 'reply', text: '听起来今天并不轻松。' },
  usage: { role, input: 20, output: 10, hit: 0, ms: 1 },
})
const account = async () => {
  const id = uid()
  await q(
    "INSERT INTO accounts(id,handle,salt,pass,model,remember) VALUES($1,$2,'x','x',true,true)",
    [id, uid()],
  )
  return { id, tid: await newThread(id) }
}
before(async () => {
  process.env.PGOPTIONS = '-c search_path=' + schema + ',public'
  const [r] = await q('SELECT current_database() AS db')
  assert.equal(r.db, 'havenmind_v3')
  await q('CREATE SCHEMA ' + schema)
  // PGOPTIONS also isolates every pooled connection without racing client.query.
  await q('SET search_path TO ' + schema + ', public')
  await q(readFileSync('server/schema.sql', 'utf8'))
  await index()
})
after(async () => {
  if (/^test_[a-f0-9]{32}$/.test(schema)) await q('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  await db.end()
})
async function processOne() {
  const r = await claim()
  assert(r)
  const x = await loadInput(r)
  const result = await run(x, 'multi', {
    ...runtimeHooks(r, new AbortController().signal),
    provider: fake,
  })
  await publish(r, x, result)
  return { r, x, result }
}
test('isolated DB schema', async () =>
  assert.equal((await q('select current_schema() as s'))[0].s, schema))
test('idempotency, content conflict, tenant isolation', async () => {
  const a = await account(),
    b = await account(),
    key = uid()
  const ids = await Promise.all(
    Array.from({ length: 4 }, () => accept(a.id, a.tid, key, '同一请求')),
  )
  assert.equal(new Set(ids).size, 1)
  await assert.rejects(accept(a.id, a.tid, key, '其他内容'))
  await assert.rejects(accept(b.id, a.tid, uid(), '串号'))
  await assert.rejects(snapshot(b.id, a.tid))
  await processOne()
  assert.equal((await snapshot(a.id)).messages.length, 2)
})
test('late answer cannot be published after correction', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '想聊一下')
  const old = await claim(),
    x = await loadInput(old)
  await accept(a.id, a.tid, uid(), '改口了，只想说说')
  await assert.rejects(publish(old, x, await run(x, 'multi', { provider: fake })))
  await processOne()
  const s = await snapshot(a.id)
  assert.equal(s.messages.filter((m) => m.role === 'assistant').length, 1)
})
test('lease takeover fences old worker and preserves budget', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '想聊一下')
  const first = await claim()
  await runtimeHooks(first, new AbortController().signal).reserve('dialogue', 120)
  await q("UPDATE runs SET until_ts=now()-interval '10 seconds' WHERE id=$1", [first.id])
  const second = await claim()
  assert.equal(second.id, first.id)
  assert.notEqual(second.lease, first.lease)
  assert.equal(second.calls, 1)
  await assert.rejects(ensure(first))
  await act(a.id, { op: 'cancel', id: first.id })
})
test('new consent invalidates pending calls and old updates', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '需要聊聊')
  const r = await claim()
  await act(a.id, { op: 'consent', epoch: 1, model: false, remember: true })
  await assert.rejects(runtimeHooks(r, new AbortController().signal).reserve('review', 200))
  await assert.rejects(act(a.id, { op: 'consent', epoch: 1, model: true, remember: true }))
  assert.equal((await q('SELECT calls FROM runs WHERE id=$1', [r.id]))[0].calls, 0)
})
test('per-item confirmation, cross-user protection, replacement and forgetting', async () => {
  const a = await account(),
    b = await account()
  await act(a.id, { op: 'save', text: '喜欢简短', kind: 'preference' })
  const [m] = (await snapshot(a.id)).memory
  await assert.rejects(act(b.id, { op: 'confirm', id: m.id, version: 1 }))
  await act(a.id, { op: 'confirm', id: m.id, version: 1 })
  await assert.rejects(act(a.id, { op: 'forget', id: m.id, version: 1 }))
  await act(a.id, { op: 'save', text: '希望详细解释', kind: 'preference', replace: m.id })
  const m2 = (await snapshot(a.id)).memory.find((v) => v.status === 'proposed')!
  await act(a.id, { op: 'confirm', id: m2.id, version: 1 })
  assert.equal((await snapshot(a.id)).memory[0].text, '希望详细解释')
  assert.equal((await snapshot(b.id)).memory.length, 0)
  await act(a.id, { op: 'forget', id: m2.id, version: 2 })
  assert.equal((await snapshot(a.id)).memory.length, 0)
})
test('source deletion cannot restore a personal memory from a different conversation', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '请记住我偏好简短回复')
  await processOne()
  const [m] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: m.id, version: m.version })
  const other = await newThread(a.id)
  await accept(a.id, other, uid(), '我今天很忙')
  const p = await processOne()
  assert.equal(p.x.memory.length, 1)
  await act(a.id, { op: 'clear', id: a.tid })
  await accept(a.id, other, uid(), '你好')
  const r = await processOne()
  assert.equal(r.x.memory.length, 0)
  assert.equal(r.x.history.length, 0)
})
test('multi-turn history inherits memory dependencies and drops them after revocation', async () => {
  const a = await account()
  await act(a.id, { op: 'save', text: '希望减少工作压力', kind: 'goal' })
  const [m] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: m.id, version: m.version })
  await accept(a.id, a.tid, uid(), '想聊聊我的工作压力')
  assert.equal((await processOne()).x.memory.length, 1)
  // A neutral follow-up inherits access dependencies. Third-party messages are tested separately.
  await accept(a.id, a.tid, uid(), '最近也比较忙')
  const second = await processOne()
  assert.equal(second.x.memory.length, 0)
  assert.equal(second.x.history.length, 2)
  const rows = await q('SELECT memory FROM uses_memory WHERE run=$1', [second.r.id])
  assert.deepEqual(
    rows.map((row) => row.memory),
    [m.id],
  )
  await act(a.id, { op: 'forget', id: m.id, version: m.version + 1 })
  await accept(a.id, a.tid, uid(), '我们换个话题吧')
  const third = await processOne()
  assert.equal(third.x.history.length, 0)
  assert.equal(third.x.memory.length, 0)
})
test('local-only support never becomes model history on a later turn', async () => {
  const a = await account()
  await act(a.id, { op: 'consent', epoch: 1, model: false, remember: false })
  const local = await accept(a.id, a.tid, uid(), '我现在想伤害自己')
  const [first] = await q('SELECT status,calls FROM runs WHERE id=$1', [local])
  assert.equal(first.status, 'local')
  assert.equal(first.calls, 0)
  assert.equal(await claim(), undefined)
  assert(
    !(await snapshot(a.id)).messages.some((m) => m.role === 'user' && m.text.includes('伤害自己')),
  )
  await act(a.id, { op: 'consent', epoch: 2, model: true, remember: false })
  await accept(a.id, a.tid, uid(), '换个话题')
  const next = await processOne()
  assert.equal(next.x.history.length, 0)
  assert.equal(next.x.state.goal, undefined)
})
test('no hidden proposal when user refuses storage', async () => {
  const a = await account()
  const id = await accept(a.id, a.tid, uid(), '不用记住这件事情')
  assert.equal((await q('SELECT status FROM runs WHERE id=$1', [id]))[0].status, 'local')
  assert.equal(await claim(), undefined)
  assert(!(await snapshot(a.id)).messages.some((m) => m.text.includes('不用记住这件事情')))
  assert.equal((await snapshot(a.id)).memory.length, 0)
})
test('demo preview, double confirmation, two competing delivery attempts, withdrawal', async () => {
  const a = await account(),
    b = await account()
  const res = await act(a.id, { op: 'preview', text: '希望交流' })
  const id = String(res.id)
  const req = { op: 'submit', id, version: 1 } as const
  assert.equal((await q('SELECT * FROM jobs WHERE ref=$1', [id])).length, 0)
  await assert.rejects(act(b.id, req))
  await Promise.all([act(a.id, req), act(a.id, req)])
  await Promise.all([deliver(), deliver()])
  assert.equal((await q('SELECT * FROM receipts WHERE ref=$1', [id])).length, 1)
  assert.equal((await snapshot(a.id)).handoff[0].status, 'simulated')
  await act(a.id, { op: 'withdraw', id, version: 3 })
  assert.equal((await snapshot(a.id)).handoff.length, 0)
})
test('demo inbox requires a receipt, separates acknowledgement, hides withdrawals', async () => {
  const a = await account(),
    b = await account()
  const id = String((await act(a.id, { op: 'preview', text: '只分享我的摘要' })).id)
  assert.deepEqual(await demoInbox(a.id), [])
  await act(a.id, { op: 'submit', id, version: 1 })
  await assert.rejects(act(a.id, { op: 'demo_ack', id, version: 2 }))
  await deliver()
  assert.deepEqual(await demoInbox(b.id), [])
  const [entry] = await demoInbox(a.id)
  assert.equal(entry.body, '只分享我的摘要')
  assert(!('owner' in entry))
  await assert.rejects(act(b.id, { op: 'demo_ack', id, version: 3 }))
  await assert.rejects(act(a.id, { op: 'demo_close', id, version: 3 }))
  await Promise.all([1, 2].map(() => act(a.id, { op: 'demo_ack', id, version: 3 })))
  const [acked] = await demoInbox(a.id)
  assert(acked.acknowledged)
  assert.equal(acked.version, 4)
  await act(a.id, { op: 'demo_close', id, version: 4 })
  assert((await demoInbox(a.id))[0].closed)
  await act(a.id, { op: 'withdraw', id, version: 5 })
  assert.deepEqual(await demoInbox(a.id), [])
  await assert.rejects(act(a.id, { op: 'demo_ack', id, version: 6 }))
})
test('dead letter and demo status change atomically', async () => {
  const a = await account()
  const id = String((await act(a.id, { op: 'preview', text: '测试' })).id)
  await act(a.id, { op: 'submit', id, version: 1 })
  for (let i = 0; i < 3; i++) {
    await q('UPDATE jobs SET available=now() WHERE ref=$1', [id])
    await deliver(true)
  }
  assert.equal((await snapshot(a.id)).handoff[0].status, 'failed')
  assert.equal((await q('SELECT status FROM jobs WHERE ref=$1', [id]))[0].status, 'dead')
})
test('Chinese vector + lexical retrieval, no irrelevant content, unpublish', async () => {
  const source = await retrieve('睡眠不好 白天很困倦')
  assert.equal(source[0].doc, 'K2')
  assert.equal(source[0].mode, 'hybrid')
  assert.equal((await retrieve('火星上有几座工厂')).length, 0)
  assert.equal((await retrieve('睡眠', false))[0].mode, 'bm25')
  await q("UPDATE knowledge SET active=false WHERE doc='K2'")
  assert(!(await retrieve('睡眠')).some((s) => s.doc === 'K2'))
})
test('MCP stdio public knowledge only, no private calls', async () => {
  const client = new Client({ name: 'smoke', version: '1.0.0' })
  const pipe = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'scripts/mcp.ts'],
  })
  await client.connect(pipe)
  try {
    const names = (await client.listTools({})).tools.map((t) => t.name)
    assert.deepEqual(names.sort(), ['knowledge_search', 'resource_search'])
    const result = await client.callTool({
      name: 'knowledge_search',
      arguments: { query: '压力和焦虑的区别' },
    })
    assert.match(JSON.stringify(result.content), /nimh.nih.gov/)
    const denied = await client
      .callTool({ name: 'care.submit', arguments: {} })
      .catch(() => ({ isError: true }))
    assert(denied.isError)
  } finally {
    await client.close()
  }
})
test('regression: resume after real expired lease and publish once', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '想聊一下')
  const r = await claim()
  const hooks = runtimeHooks(r, new AbortController().signal)
  await hooks.reserve('strategy', 120)
  await hooks.save({
    projectionBinding: checkpointKey(await loadInput(r), 'multi', hooks, true),
    plan: { focus: '倾听', avoid: [], evidence: ['t'] },
  })
  await q(
    "UPDATE runs SET started=clock_timestamp()-interval '56 seconds',until_ts=clock_timestamp()-interval '1 second' WHERE id=$1",
    [r.id],
  )
  const next = await processOne()
  assert.equal(next.result.status, 'published')
  assert(next.result.plan)
  assert.equal(next.result.calls, 2)
  await assert.rejects(ensure(r))
  assert.equal((await snapshot(a.id)).messages.length, 2)
})
test('regression: rejection excludes derived turns, even before confirmation', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '请记住我喜欢蓝色笔记本')
  await processOne()
  const [m] = (await snapshot(a.id)).memory
  await accept(a.id, a.tid, uid(), '复述之前的事情')
  const second = await processOne()
  await act(a.id, { op: 'forget', id: m.id, version: m.version })
  await accept(a.id, a.tid, uid(), '今天如何')
  const third = await processOne()
  assert(!second.x.history.length || !third.x.history.some((t) => t.id === second.x.id))
})
test('task lifecycle: clarify, correct, resume and close', async () => {
  const a = await account()
  const send = (text: string) => accept(a.id, a.tid, uid(), text)
  await send('帮我查一下资料')
  const one = await processOne()
  assert.equal(one.result.calls, 0)
  assert.equal(one.result.state.waiting, 'topic')
  await send('压力')
  const stale = await claim()
  await send('改成睡眠')
  await assert.rejects(ensure(stale))
  const r = await claim(),
    x = await loadInput(r)
  assert.equal(r.task, one.r.task)
  assert.equal(r.task_version, 3)
  assert.equal(x.state.waiting, 'topic')
  const out = await run(x, 'multi', {
    search: async () => [],
    provider: async (role) => ({
      ...(await fake(role, '', {}, new AbortController().signal)),
      result: { action: 'reply', text: '没有找到相应资料。' },
    }),
  })
  assert(out.trail.includes('resumed') && out.trail.includes('retrieved'))
  await publish(r, x, out)
  await send('结束对话')
  const end = await processOne()
  assert.equal(end.result.status, 'local')
  await send('重新开始')
  const fresh = await processOne()
  assert.notEqual(fresh.r.task, one.r.task)
  assert.equal(fresh.x.history.length, 0)
})
test('memory conflict automatically suspends old value and rejection restores it', async () => {
  const a = await account()
  await act(a.id, { op: 'save', text: '请简短回答', kind: 'preference', days: 7 })
  const [old] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: old.id, version: 1 })
  await act(a.id, { op: 'save', text: '希望详细一些', kind: 'preference' })
  const rows = (await snapshot(a.id)).memory
  assert(rows.some((m) => m.status === 'suspended' && m.id === old.id))
  const next = rows.find((m) => m.status === 'proposed')!
  assert.equal(next.replaced, old.id)
  await act(a.id, { op: 'forget', id: next.id, version: 1 })
  assert.equal((await snapshot(a.id)).memory[0].status, 'active')
  await assert.rejects(act(a.id, { op: 'save', text: '我母亲患有抑郁症', kind: 'event' }))
})
test('rerank, provenance and version fencing at publish', async () => {
  const hits = await retrieve('哀伤 丧亲 失去')
  assert.equal(hits[0].doc, 'K13')
  assert(hits[0].rank && hits[0].revision?.length === 64)
  assert.equal(new Set(hits.map((h) => h.doc)).size, hits.length)
  const a = await account()
  await accept(a.id, a.tid, uid(), '想说说')
  const r = await claim(),
    x = await loadInput(r)
  const out = await run(x, 'multi', { provider: fake })
  await assert.rejects(
    publish(r, x, { ...out, sources: [{ ...hits[0], revision: 'obsolete' }] }),
    /SOURCE_CHANGED/,
  )
  await publish(r, x, { ...out, sources: hits })
})
test('assigned inbox: only confirmed recipient with active grant may see or acknowledge', async () => {
  const a = await account(),
    b = await account(),
    other = await account()
  const recipient = (await snapshot(b.id)).profile.handle
  const cmd = { op: 'preview' as const, recipient, text: '我愿意分享的摘要' }
  await assert.rejects(act(a.id, cmd))
  await q('INSERT INTO operators(account) VALUES($1),($2)', [b.id, other.id])
  const id = String((await act(a.id, cmd)).id)
  assert.equal((await demoInbox(b.id)).length, 0)
  await act(a.id, { op: 'submit', id, version: 1 })
  await deliver()
  assert.equal((await demoInbox(a.id)).length, 0)
  assert.equal((await demoInbox(other.id)).length, 0)
  const [msg] = await demoInbox(b.id)
  assert.equal(msg.body, cmd.text)
  assert(!('owner' in msg))
  await assert.rejects(act(a.id, { op: 'demo_ack', id, version: 3 }))
  await q('UPDATE operators SET enabled=false WHERE account=$1', [b.id])
  assert.equal((await demoInbox(b.id)).length, 0)
  await assert.rejects(act(b.id, { op: 'demo_ack', id, version: 3 }))
  await q('UPDATE operators SET enabled=true WHERE account=$1', [b.id])
  await assert.rejects(act(b.id, { op: 'demo_ack', id, version: 3 }))
  assert.equal((await demoInbox(b.id)).length, 0)
  await act(a.id, { op: 'withdraw', id, version: 3 })
  const fresh = String((await act(a.id, cmd)).id)
  await act(a.id, { op: 'submit', id: fresh, version: 1 })
  await deliver()
  await act(b.id, { op: 'demo_ack', id: fresh, version: 3 })
  assert.equal((await q('SELECT actor FROM receipts WHERE ref=$1', [fresh]))[0].actor, b.id)
  await act(a.id, { op: 'withdraw', id: fresh, version: 4 })
  assert.equal((await demoInbox(b.id)).length, 0)
})
test('revoking an unrelated event keeps an unfinished support task alive', async () => {
  const a = await account()
  await act(a.id, { op: 'save', text: '周六参观画展', kind: 'event' })
  const [m] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: m.id, version: 1 })
  await accept(a.id, a.tid, uid(), '先听我说')
  const one = await processOne()
  assert.equal(one.x.memory.length, 0)
  await act(a.id, { op: 'forget', id: m.id, version: 2 })
  await accept(a.id, a.tid, uid(), '继续')
  const two = await processOne()
  assert.equal(two.r.task, one.r.task)
  assert.equal(two.x.state.mode, 'listen')
})
test('expiry between reading and calling invalidates a confirmed dependency', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '请记住我偏好简短回复')
  await processOne()
  const [m] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: m.id, version: m.version })
  await accept(a.id, a.tid, uid(), '继续')
  const r = await claim()
  assert.equal((await loadInput(r)).memory.length, 1)
  await q("UPDATE memories SET expires=now()-interval '1 second' WHERE owner=$1", [a.id])
  await assert.rejects(ensure(r))
  await act(a.id, { op: 'cancel', id: r.id })
})
test('worker outage: reclaim after heartbeat stops, draft replay avoids duplicate model', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '我想说说今天的工作')
  const row = await claim()
  const input = await loadInput(row)
  const hooks = runtimeHooks(row, new AbortController().signal)
  await hooks.reserve('dialogue', 80)
  await hooks.save({
    projectionBinding: checkpointKey(input, 'multi', hooks, true),
    draft: { action: 'reply', text: '工作有些辛苦。', review: false, citations: [] },
  })
  // Do not renew or alter the lease. Let the actual clock expire it.
  await new Promise((resolve) => setTimeout(resolve, 10250))
  const next = await processOne()
  assert.equal(next.r.id, row.id)
  assert.equal(next.result.text, '工作有些辛苦。')
  assert.equal(next.result.status, 'published')
  assert.equal(next.result.calls, 1)
  assert.equal(next.result.use.length, 0)
  await assert.rejects(ensure(row))
})
test('audit: clearing a pending replacement restores the independent prior preference', async () => {
  const a = await account()
  await act(a.id, { op: 'save', kind: 'preference', text: '我希望简短回复' })
  const [old] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: old.id, version: 1 })
  await accept(a.id, a.tid, uid(), '请记住我希望详细回答')
  await processOne()
  const paused = (await snapshot(a.id)).memory
  assert.equal(paused.find((v) => v.id === old.id)?.status, 'suspended')
  assert(paused.some((v) => v.replaced === old.id))
  await act(a.id, { op: 'clear', id: a.tid })
  const remaining = (await snapshot(a.id)).memory
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].status, 'active')
})
test('audit: deleting original source cancels a dependent pending edit', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '请记住我偏好简短回复')
  await processOne()
  const [original] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: original.id, version: 1 })
  await act(a.id, { op: 'save', kind: 'preference', text: '希望详细解释', replace: original.id })
  await act(a.id, { op: 'clear', id: a.tid })
  assert.equal((await snapshot(a.id)).memory.length, 0)
})
test('audit: expiry of an original invalidates a longer-lived pending edit', async () => {
  const a = await account()
  await act(a.id, { op: 'save', kind: 'preference', text: '简短回答', days: 1 })
  const [original] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: original.id, version: 1 })
  await act(a.id, {
    op: 'save',
    kind: 'preference',
    text: '详细回答',
    replace: original.id,
    days: 30,
  })
  await q("UPDATE memories SET expires=now()-interval '1 second' WHERE id=$1", [original.id])
  await cleanup()
  assert.equal((await snapshot(a.id)).memory.length, 0)
})
test('audit: permission revoked after preview prevents delivery', async () => {
  const a = await account(),
    b = await account()
  await q('INSERT INTO operators(account) VALUES($1)', [b.id])
  const recipient = (await snapshot(b.id)).profile.handle
  const id = String((await act(a.id, { op: 'preview', recipient, text: '模拟摘要' })).id)
  await q('UPDATE operators SET enabled=false WHERE account=$1', [b.id])
  await assert.rejects(act(a.id, { op: 'submit', id, version: 1 }))
  assert.equal((await q('SELECT id FROM jobs WHERE ref=$1', [id])).length, 0)
  await q('UPDATE operators SET enabled=true WHERE account=$1', [b.id])
  await assert.rejects(act(a.id, { op: 'submit', id, version: 1 }))
  const newId = String((await act(a.id, { op: 'preview', recipient, text: '新模拟摘要' })).id)
  await act(a.id, { op: 'submit', id: newId, version: 1 })
  await q('UPDATE operators SET enabled=false WHERE account=$1', [b.id])
  await deliver()
  assert.deepEqual((await q('SELECT status,attempts FROM jobs WHERE ref=$1', [newId]))[0], {
    status: 'dead',
    attempts: 1,
  })
  assert.equal((await q('SELECT status FROM handoff WHERE id=$1', [newId]))[0].status, 'failed')
  assert.equal((await q('SELECT ref FROM receipts WHERE ref=$1', [newId])).length, 0)
})
test('audit: cannot approve stale candidate before the scheduled cleanup', async () => {
  const a = await account()
  await act(a.id, { op: 'save', kind: 'preference', text: '简短回答' })
  const [old] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: old.id, version: 1 })
  const { id } = await act(a.id, {
    op: 'save',
    kind: 'preference',
    text: '详细回答',
    replace: old.id,
  })
  await q("UPDATE memories SET expires=now()-interval '2 seconds' WHERE id=$1", [old.id])
  await assert.rejects(act(a.id, { op: 'confirm', id: String(id), version: 1 }))
  assert.equal((await snapshot(a.id)).memory.length, 0)
  await cleanup()
  const [edited] = await q('SELECT status,body FROM memories WHERE id=$1', [id])
  assert.equal(edited.status, 'revoked')
  assert.equal(edited.body, null)
})
test('audit: confirmed independent edit survives deletion of previous source', async () => {
  const a = await account()
  await accept(a.id, a.tid, uid(), '请记住我希望简短回答')
  await processOne()
  const [old] = (await snapshot(a.id)).memory
  await act(a.id, { op: 'confirm', id: old.id, version: 1 })
  const { id } = await act(a.id, {
    op: 'save',
    kind: 'preference',
    text: '现在希望详细解释',
    replace: old.id,
  })
  await act(a.id, { op: 'confirm', id: String(id), version: 1 })
  await act(a.id, { op: 'clear', id: a.tid })
  const [current] = (await snapshot(a.id)).memory
  assert.equal(current.id, id)
  assert.equal(current.status, 'active')
})
