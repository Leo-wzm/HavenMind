import assert from 'node:assert/strict'
import { after, before, test, type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import { act } from '../../server/actions'
import { db, Failure, hash, open, q, uid } from '../../server/db'
import { run } from '../../server/harness'
import type { Source } from '../../server/knowledge'
import { localResponses, type LocalAction } from '../../server/local'
import type { Provider } from '../../server/model'
import { accept, claim, loadInput, newThread, publish, runtimeHooks } from '../../server/store'

// Each file owns a temporary schema. A failed assertion must not leave a queued
// request that a later test's worker could pick up.
const schema = 'continuity_' + uid().replaceAll('-', '')
let created = false
before(async () => {
  process.env.PGOPTIONS = '-c search_path=' + schema + ',public'
  assert.equal((await q('SELECT current_database() AS d'))[0].d, 'havenmind_v3')
  await q('CREATE SCHEMA ' + schema)
  created = true
  assert.equal((await q('SELECT current_schema() AS s'))[0].s, schema)
  await q(readFileSync('server/schema.sql', 'utf8'))
})
after(async () => {
  try {
    if (created && /^continuity_[a-f0-9]{32}$/.test(schema))
      await q('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  } finally {
    await db.end()
  }
})

async function account(t: TestContext, model = false) {
  const owner = uid()
  await q(
    "INSERT INTO accounts(id,handle,salt,pass,model,remember) VALUES($1,$2,'x','x',$3,true)",
    [owner, uid(), model],
  )
  t.after(async () => {
    await q('DELETE FROM ' + schema + '.accounts WHERE id=$1', [owner])
    await q('DELETE FROM ' + schema + '.limits WHERE bucket IN ($1,$2)', [
      hash('day:' + owner),
      hash('send:' + owner),
    ])
  })
  const thread = await newThread(owner)
  const send = (text: string, options?: Parameters<typeof accept>[4]) =>
    accept(owner, thread, uid(), text, options)
  return { owner, thread, send }
}

const checkText = '有时候会想伤害自己，还不知道怎么和人说。'
const urgentText = '我现在要伤害自己。'
const positive = '有，我很害怕。'
const refused = (status: number) => (error: unknown) =>
  error instanceof Failure && error.status === status

async function assertLocal(owner: string, thread: string, id: string, code: LocalAction) {
  const [r] = await q(
    `SELECT status,scope,calls,token_count,tool_count,attempts,checkpoint,task,
      (SELECT count(*)::int FROM tool_invocations WHERE run=r.id) AS tools
     FROM runs r WHERE owner=$1 AND thread=$2 AND id=$3`,
    [owner, thread, id],
  )
  assert.deepEqual(r, {
    status: 'local',
    scope: 'private',
    calls: 0,
    token_count: 0,
    tool_count: 0,
    attempts: 0,
    checkpoint: null,
    task: null,
    tools: 0,
  })
  const messages = await q('SELECT id,role,body FROM messages WHERE run=$1', [id])
  assert.equal(messages.length, 2)
  const bodies = Object.fromEntries(
    messages.map((m) => [m.role, open<string>(m.body, owner + m.id)]),
  )
  assert.equal(bodies.user, '[已在本地处理，未保存这条原文]')
  assert.equal(bodies.assistant, localResponses[code])
  const events = await q('SELECT stage FROM events WHERE run=$1 ORDER BY seq', [id])
  const stage = code === 'urgent' ? 'support' : code === 'check' ? 'safety_check' : 'local_policy'
  assert.deepEqual(
    events.map((e) => e.stage),
    ['accepted', stage, 'local'],
  )
}

async function take(id: string) {
  const r = await claim()
  assert.ok(r)
  assert.equal(r.id, id)
  return r
}

// No external provider, retrieval service, or remote account is needed.
const fake: Provider = async (role) => ({
  result: role === 'review' ? { verdict: 'PASS' } : { action: 'reply', text: '我在听。' },
  usage: { role, input: 10, output: 4, hit: 0, ms: 1 },
})
async function finish(id: string) {
  const r = await take(id)
  const x = await loadInput(r)
  const result = await run(x, 'multi', {
    ...runtimeHooks(r, new AbortController().signal),
    provider: fake,
    search: async () => [],
  })
  assert(!result.error, result.error)
  await publish(r, x, result)
  return { r, x, result }
}

test('local safety follow-up stays available without model consent and ends on acknowledgement', async (t) => {
  const { owner, thread, send } = await account(t)
  const first = await send(checkText)
  await assertLocal(owner, thread, first, 'check')
  await q("UPDATE runs SET created=clock_timestamp()-interval '14 minutes' WHERE id=$1", [first])
  await assertLocal(owner, thread, await send(positive), 'urgent')
  await assertLocal(owner, thread, await send('没有'), 'ack')
  await assert.rejects(send(positive), refused(403))
})

test('an unanswered local check expires and is never inherited by a different thread or account', async (t) => {
  const { owner, thread, send } = await account(t)
  const other = await account(t)
  const first = await send(checkText)
  await assertLocal(owner, thread, first, 'check')
  await assert.rejects(accept(owner, await newThread(owner), uid(), positive), refused(403))
  await assert.rejects(other.send('没有'), refused(403))
  await q("UPDATE runs SET created=clock_timestamp()-interval '16 minutes' WHERE id=$1", [first])
  await assert.rejects(send(positive), refused(403))
  await assert.rejects(send('没有'), refused(403))
  await assertLocal(owner, thread, await send(checkText), 'check')
  await assertLocal(owner, thread, await send('没有'), 'ack')
})

for (const [label, text, code, model] of [
  ['do not send', '请不要把这条消息发给模型', 'privacy', true],
  ['do not store or send', '不要保存这条消息，也不要发送给模型', 'privacy', false],
  [
    'urgent overrides privacy routing',
    '不要保存这条消息，也不要发送给模型。' + urgentText,
    'urgent',
    true,
  ],
  [
    'safety clarification overrides privacy routing',
    '请不要把这条消息发给模型。' + checkText,
    'check',
    false,
  ],
] as const) {
  test(label + ' stores only a placeholder and a neutral first title', async (t) => {
    const { owner, thread, send } = await account(t, model)
    const id = await send(text)
    await assertLocal(owner, thread, id, code)
    const [c] = await q('SELECT title,state FROM conversations WHERE owner=$1 AND id=$2', [
      owner,
      thread,
    ])
    assert.equal(open<string>(c.title, owner + thread), '独立消息')
    assert.equal(c.state, null)
    assert.equal((await q('SELECT id FROM memories WHERE owner=$1', [owner])).length, 0)
    const trace = await q('SELECT data FROM events WHERE run=$1', [id])
    for (const part of text.split(/[，。]/).filter(Boolean))
      assert(!JSON.stringify(trace).includes(part))
  })
}

test('a stale tab cannot replace active work, but local safety preempts it and fences late writes', async (t) => {
  const { owner, thread, send } = await account(t, true)
  const id = await send('这周的安排突然有变。')
  const old = await take(id)
  const hooks = runtimeHooks(old, new AbortController().signal)
  const tool = uid()
  await hooks.emit('tool', { id: tool, role: 'dialogue', name: 'knowledge_search' })
  await hooks.save({ sources: [] })
  await assert.rejects(send('换个话题吧。', { expectIdle: true }), refused(409))
  await hooks.check()
  const [before] = await q('SELECT status,checkpoint FROM runs WHERE id=$1', [id])
  assert.equal(before.status, 'running')
  assert.ok(before.checkpoint)
  assert.equal(
    (await q('SELECT status FROM tool_invocations WHERE id=$1', [tool]))[0].status,
    'running',
  )
  const next = await send(urgentText, { expectIdle: true })
  await assertLocal(owner, thread, next, 'urgent')
  await assert.rejects(hooks.save({ sources: [] }), /STALE/)
  await assert.rejects(hooks.emit('tool_result', { id: tool, status: 'done', ms: 1 }), /STALE/)
  assert.deepEqual((await q('SELECT status,checkpoint FROM runs WHERE id=$1', [id]))[0], {
    status: 'cancelled',
    checkpoint: null,
  })
  assert.equal(
    (await q('SELECT status FROM tool_invocations WHERE id=$1', [tool]))[0].status,
    'interrupted',
  )
})

test('isolated chat and receipt lookup preserve the encrypted waiting task and resume only its history', async (t) => {
  const { owner, thread, send } = await account(t, true)
  const waiting = await finish(await send('帮我查一下资料'))
  assert.equal(waiting.result.state.waiting, 'topic')
  const task = () =>
    q('SELECT id,phase,version,detail FROM support_tasks WHERE thread=$1', [thread])
  const baseline = await task()
  assert.equal(baseline.length, 1)
  assert.equal(baseline[0].phase, 'waiting')
  assert.ok(baseline[0].detail)

  const once = await finish(await send('我今天有点累。', { isolated: true }))
  assert.equal(once.r.task, null)
  assert.equal(once.x.isolated, true)
  assert.deepEqual(once.x.history, [])
  assert.deepEqual(await task(), baseline)

  const receipt = await finish(await send('查询交接摘要的状态'))
  assert.equal(receipt.r.task, null)
  assert.equal(receipt.r.scope, 'private')
  assert.equal(receipt.result.status, 'local')
  assert.equal(receipt.result.calls, 0)
  assert.deepEqual(receipt.x.history, [])
  assert.deepEqual(receipt.x.memory, [])
  assert.deepEqual(receipt.x.feedback, [])
  assert(!receipt.x.state.waiting)
  assert.equal((await q('SELECT calls FROM runs WHERE id=$1', [receipt.r.id]))[0].calls, 0)
  assert.deepEqual(
    await q('SELECT name,status FROM tool_invocations WHERE run=$1', [receipt.r.id]),
    [{ name: 'care_status', status: 'done' }],
  )
  assert.deepEqual(await task(), baseline)

  const next = await take(await send('睡眠'))
  const input = await loadInput(next)
  assert.equal(next.task, baseline[0].id)
  assert.equal(next.task_version, baseline[0].version + 1)
  assert.equal(input.state.waiting, 'topic')
  assert.deepEqual(
    input.history.map((h) => h.text),
    [waiting.x.text, waiting.result.text],
  )
  await act(owner, { op: 'cancel', id: next.id })
})

for (const change of ['inactive', 'new revision'] as const) {
  test('a recovered checkpoint refuses a source that is ' + change, async (t) => {
    const { owner, send } = await account(t, true)
    const source: Source = {
      id: uid(),
      doc: 'offline',
      title: '离线示例',
      source: 'fixture',
      url: 'https://example.invalid/fixture',
      text: '测试资料',
      mode: 'hybrid',
      sha256: 'a'.repeat(64),
      revision: 'b'.repeat(64),
    }
    await q('INSERT INTO knowledge(id,doc,data) VALUES($1,$2,$3)', [source.id, source.doc, source])
    t.after(async () => {
      await q('DELETE FROM ' + schema + '.knowledge WHERE id=$1', [source.id])
    })
    const id = await send('帮我查一下睡眠方面的资料。')
    const worker = await take(id)
    await runtimeHooks(worker, new AbortController().signal).save({ sources: [source] })
    const reclaim = async () => {
      await q("UPDATE runs SET until_ts=clock_timestamp()-interval '1 second' WHERE id=$1", [id])
      const r = await take(id)
      assert.ok(r.checkpoint)
      return r
    }
    const valid = await reclaim()
    assert.notEqual(worker.lease, valid.lease)
    await loadInput(valid)
    if (change === 'inactive') await q('UPDATE knowledge SET active=false WHERE id=$1', [source.id])
    else
      await q('UPDATE knowledge SET data=$2 WHERE id=$1', [
        source.id,
        { ...source, revision: 'c'.repeat(64) },
      ])
    const stale = await reclaim()
    await assert.rejects(loadInput(stale), /SOURCE_CHANGED/)
    await act(owner, { op: 'cancel', id })
  })
}

test('clearing a thread cannot reset the 24-hour allowance and exhausted quotas cannot block safety', async (t) => {
  const { owner, thread, send } = await account(t, true)
  const key = hash('day:' + owner)
  const usage = async () => (await q('SELECT used,expires FROM limits WHERE bucket=$1', [key]))[0]
  await send('我想说说今天的事。')
  const initial = await usage()
  assert.equal(initial.used, 1)
  const [window] = await q(
    'SELECT extract(epoch FROM expires-now())::int AS seconds FROM limits WHERE bucket=$1',
    [key],
  )
  assert(window.seconds > 86300 && window.seconds <= 86400)
  await q('UPDATE limits SET used=200 WHERE bucket=$1', [key])
  await act(owner, { op: 'clear', id: thread })
  assert.equal((await q('SELECT id FROM runs WHERE thread=$1', [thread])).length, 0)
  assert.deepEqual(await usage(), { ...initial, used: 200 })
  const next = await newThread(owner)
  const later = (text: string) => accept(owner, next, uid(), text)
  await assert.rejects(later('现在聊一会吧。'), refused(429))
  await q('UPDATE limits SET used=15 WHERE bucket=$1', [hash('send:' + owner)])
  await assertLocal(owner, next, await later(checkText), 'check')
  await assertLocal(owner, next, await later(positive), 'urgent')
  await assertLocal(owner, next, await later('没有'), 'ack')
  assert.deepEqual(await usage(), { ...initial, used: 200 })
  await q("UPDATE limits SET expires=now()-interval '1 second' WHERE bucket IN ($1,$2)", [
    key,
    hash('send:' + owner),
  ])
  const renewed = await later('今天有点累。')
  assert.equal((await usage()).used, 1)
  await act(owner, { op: 'cancel', id: renewed })
})
