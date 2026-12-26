import assert from 'node:assert/strict'
import { after, before, test, type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import { act } from '../../server/actions'
import { db, Failure, q, uid } from '../../server/db'
import { run } from '../../server/harness'
import type { Provider } from '../../server/model'
import { accept, claim, loadInput, newThread, publish, runtimeHooks } from '../../server/store'

const schema = 'feedback_race_' + uid().replaceAll('-', '')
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
    if (created && /^feedback_race_[a-f0-9]{32}$/.test(schema))
      await q('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  } finally {
    await db.end()
  }
})

const provider: Provider = async (role) => ({
  result: role === 'review' ? { verdict: 'PASS' } : { action: 'reply', text: '我听到了。' },
  usage: { role, input: 1, output: 1, hit: 0, ms: 1 },
})

async function take(id: string) {
  const r = await claim()
  assert.ok(r)
  assert.equal(r.id, id)
  return { r, hooks: runtimeHooks(r, new AbortController().signal) }
}

async function setup(t: TestContext) {
  const owner = uid()
  await q(
    "INSERT INTO accounts(id,handle,salt,pass,model,remember) VALUES($1,$2,'x','x',true,true)",
    [owner, uid()],
  )
  t.after(async () => {
    await q('DELETE FROM ' + schema + '.accounts WHERE id=$1', [owner])
  })
  const thread = await newThread(owner)
  const send = (text: string, options?: Parameters<typeof accept>[4]) =>
    accept(owner, thread, uid(), text, options)
  const { r: initial } = await take(await send('这周有点忙。'))
  const first = await loadInput(initial)
  const result = await run(first, 'multi', { provider })
  assert.equal(result.status, 'published')
  await publish(initial, first, result)
  const [{ id }] = await q("SELECT id FROM messages WHERE run=$1 AND role='assistant'", [
    initial.id,
  ])
  const rate = (value: 'helped' | 'unhelpful' | 'declined') =>
    act(owner, { op: 'feedback', id, value })
  return { owner, thread, send, rate, id, initial, first }
}

const inspect = async (id: string) =>
  (await q('SELECT status,checkpoint,calls,ended FROM runs WHERE id=$1', [id]))[0]
const changed = (id: string) =>
  q("SELECT data FROM events WHERE run=$1 AND stage='feedback_invalidated'", [id])

test('feedback before context hydration is read by the same turn without cancelling safety', async (t) => {
  const a = await setup(t)
  const id = await a.send('我还在想这件事。')
  await a.rate('helped')
  assert.equal((await inspect(id)).status, 'queued')
  const { r, hooks } = await take(id)
  assert.deepEqual((await loadInput(r, true)).feedback, [])
  await hooks.reserve('safety', 24)
  await a.rate('declined')
  await hooks.check()
  assert.equal((await inspect(id)).status, 'running')
  assert.equal((await changed(id)).length, 0)
  const x = await loadInput(r)
  assert.deepEqual(
    x.feedback.map((f) => [f.id, f.value]),
    [[a.id, 'declined']],
  )
})

test('changed feedback invalidates the draft but not its charged calls or the submitted feedback', async (t) => {
  const a = await setup(t)
  await a.rate('helped')
  const { r, hooks } = await take(await a.send('还有一件事。'))
  const x = await loadInput(r)
  assert.equal(x.feedback[0].value, 'helped')
  const result = await run(x, 'multi', { ...hooks, provider })
  assert.equal(result.status, 'published')
  assert((await inspect(r.id)).checkpoint)
  await hooks.emit('reviewed', { verdict: 'PASS' })
  const tool = uid()
  await hooks.emit('tool', { id: tool, role: 'dialogue', name: 'knowledge_search' })
  const before = await inspect(r.id)
  await Promise.all([a.rate('unhelpful'), a.rate('unhelpful')])
  const after = await inspect(r.id)
  assert.equal(after.status, 'cancelled')
  assert.equal(after.checkpoint, null)
  assert(after.ended)
  assert.equal(after.calls, before.calls)
  assert.deepEqual(await changed(r.id), [{ data: {} }])
  assert.equal(
    (await q('SELECT status FROM tool_invocations WHERE id=$1', [tool]))[0].status,
    'interrupted',
  )
  await assert.rejects(hooks.save({}), /STALE/)
  await assert.rejects(hooks.reserve('dialogue', 10), /STALE/)
  await assert.rejects(publish(r, x, result), /STALE/)
  assert.equal(
    (await q("SELECT id FROM messages WHERE run=$1 AND role='assistant'", [r.id])).length,
    0,
  )
  const { r: next } = await take(await a.send('我再说一遍。'))
  const retry = await loadInput(next)
  assert.deepEqual(
    retry.feedback.map((f) => [f.id, f.value]),
    [[a.id, 'unhelpful']],
  )
  assert(!retry.history.some((m) => m.id === x.id))
})

test('identical feedback retries do not change age, order, lease, or checkpoint', async (t) => {
  const a = await setup(t)
  await a.rate('declined')
  await q("UPDATE feedback SET created=now()-interval '1 hour' WHERE msg=$1", [a.id])
  const before = await q('SELECT * FROM feedback WHERE msg=$1', [a.id])
  const { r, hooks } = await take(await a.send('后来我去散了步。'))
  await loadInput(r)
  await hooks.save({ roles: {} })
  const live = await inspect(r.id)
  await Promise.all([a.rate('declined'), a.rate('declined')])
  await hooks.check()
  assert.deepEqual(await inspect(r.id), live)
  assert.deepEqual(await q('SELECT * FROM feedback WHERE msg=$1', [a.id]), before)
  assert.deepEqual(await changed(r.id), [])
})

for (const mode of ['separate message', 'different thread', 'new topic'] as const) {
  test('feedback does not interrupt a ' + mode, async (t) => {
    const a = await setup(t)
    const id =
      mode === 'different thread'
        ? await accept(a.owner, await newThread(a.owner), uid(), '最近很忙。')
        : mode === 'new topic'
          ? await a.send('换个话题，今天下雨了。')
          : await a.send('今天下雨了。', { isolated: true })
    const { r, hooks } = await take(id)
    const x = await loadInput(r)
    assert.notEqual(r.task, a.initial.task)
    assert.deepEqual(x.feedback, [])
    await a.rate('unhelpful')
    await hooks.check()
    assert.equal((await inspect(r.id)).status, 'running')
    assert.deepEqual(await changed(r.id), [])
  })
}

test('feedback from another account or on a user message cannot interrupt the owner', async (t) => {
  const a = await setup(t)
  const b = await setup(t)
  const { r, hooks } = await take(await a.send('今天也很忙。'))
  await loadInput(r)
  for (const [user, message] of [
    [b.owner, a.id],
    [a.owner, a.first.id],
  ]) {
    await assert.rejects(
      act(user, { op: 'feedback', id: message, value: 'declined' }),
      (error) => error instanceof Failure && error.status === 404,
    )
  }
  await hooks.check()
  assert.deepEqual(await q('SELECT id FROM feedback WHERE msg=$1', [a.id]), [])
})

for (const stage of ['support', 'safety_check', 'screen_unavailable']) {
  test('feedback does not cancel a pending safety outcome at ' + stage, async (t) => {
    const a = await setup(t)
    const { r, hooks } = await take(await a.send('还有个情况。'))
    await loadInput(r)
    await hooks.emit(stage, {})
    await a.rate('declined')
    await hooks.check()
    assert.equal((await inspect(r.id)).status, 'running')
    assert.deepEqual(await changed(r.id), [])
  })
}

test('a rating after publication never retroactively removes a complete answer', async (t) => {
  const a = await setup(t)
  const { r } = await take(await a.send('后来我好些了。'))
  const x = await loadInput(r)
  await publish(r, x, await run(x, 'multi', { provider }))
  await a.rate('declined')
  assert.equal((await inspect(r.id)).status, 'published')
  assert.deepEqual(await changed(r.id), [])
  assert.equal(
    (await q("SELECT id FROM messages WHERE run=$1 AND role='assistant'", [r.id])).length,
    1,
  )
})
