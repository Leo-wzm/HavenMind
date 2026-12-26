import assert from 'node:assert/strict'
import { after, before, test, type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import { act, snapshot } from '../../server/actions'
import { db, Failure, q, uid } from '../../server/db'
import { run } from '../../server/harness'
import { localResponses } from '../../server/local'
import { accept, claim, loadInput, newThread, publish } from '../../server/store'

const schema = 'ingress_epoch_' + uid().replaceAll('-', '')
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
    if (created && /^ingress_epoch_[a-f0-9]{32}$/.test(schema))
      await q('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  } finally {
    await db.end()
  }
})

async function setup(t: TestContext, model = true) {
  const owner = uid()
  await q("INSERT INTO accounts(id,handle,salt,pass,model) VALUES($1,$2,'x','x',$3)", [
    owner,
    uid(),
    model,
  ])
  t.after(async () => {
    await q('DELETE FROM ' + schema + '.accounts WHERE id=$1', [owner])
  })
  const thread = await newThread(owner)
  const before = await snapshot(owner, thread)
  await act(owner, { op: 'consent', model, remember: true, epoch: before.profile.epoch })
  const { profile } = await snapshot(owner, thread)
  const send = (text: string, options: Parameters<typeof accept>[4] = {}, key = uid()) =>
    accept(owner, thread, key, text, { expectedEpoch: profile.epoch, ...options })
  return { owner, thread, send, epoch: profile.epoch, old: before.profile.epoch }
}

const stale = (e: unknown) =>
  e instanceof Failure && e.status === 409 && e.message.includes('授权已变化')

test('stale or unbound drafts cannot persist text, create a candidate, or stop a newer turn', async (t) => {
  const { owner, thread, send, old, epoch } = await setup(t)
  const request = uid()
  for (const expectedEpoch of [old, null, epoch + 1]) {
    await assert.rejects(send('待确认的普通草稿', { expectedEpoch }, request), stale)
    await assert.rejects(send('请记住我希望回复简短一些', { expectedEpoch }), stale)
  }
  const unchanged = await snapshot(owner, thread)
  assert.equal(unchanged.messages.length, 0)
  assert.equal(unchanged.memory.length, 0)
  assert.equal(unchanged.active, undefined)
  const live = await send('待确认的普通草稿', {}, request)
  await assert.rejects(send('改为下周', { replace: live, expectedEpoch: old }), stale)
  await assert.rejects(send('还有一件事', { supplementTo: live, expectedEpoch: old }), stale)
  assert.equal((await snapshot(owner, thread)).active, live)
  await act(owner, { op: 'consent', epoch, model: false, remember: false })
  // A lost success response may be replayed, but does not start a second run.
  assert.equal(await send('待确认的普通草稿', {}, request), live)
  await assert.rejects(send('待确认的普通草稿'), stale)
  const final = await snapshot(owner, thread)
  assert.equal(final.messages.length, 1)
  assert.equal(final.messages[0].status, 'cancelled')
})

test('local safety and stop take priority over a stale draft or replaced turn', async (t) => {
  const { owner, thread, send, old } = await setup(t, false)
  const urgent = await send('我现在要伤害自己。', { expectedEpoch: old, replace: uid() })
  const saved = await snapshot(owner, thread)
  assert.equal(saved.messages.at(-1)?.text, localResponses.urgent)
  assert.equal(saved.messages.at(-1)?.run, urgent)
  assert.match(saved.messages[0].text, /未保存.*原文/)
  const stop = await send('结束对话', { expectedEpoch: null, supplementTo: uid() })
  const row = await claim()
  assert.equal(row.id, stop)
  const input = await loadInput(row)
  const result = await run(input, 'multi', { provider: async () => assert.fail('unexpected call') })
  assert.equal(result.status, 'local')
  assert.equal(result.calls, 0)
  await publish(row, input, result)
  assert.equal((await snapshot(owner, thread)).active, undefined)
})

for (const isolated of [true, false]) {
  test(
    'correction cannot widen a ' + (isolated ? 'manual' : 'detected') + ' private scope',
    async (t) => {
      const { owner, thread, send } = await setup(t)
      await act(owner, { op: 'save', kind: 'preference', text: '我希望回复简短一些' })
      const m = (await snapshot(owner, thread)).memory[0]
      await act(owner, { op: 'confirm', id: m.id, version: m.version })
      const prior = await send(isolated ? '今天有点忙' : '我朋友说最近很忙', { isolated })
      await assert.rejects(send('下周还有一次', { supplementTo: prior }), /独立消息不能/)
      const replace = await send('其实是明天', { replace: prior, isolated: false })
      const row = await claim()
      assert.equal(row.id, replace)
      assert.equal(row.scope, 'once')
      const input = await loadInput(row)
      assert.equal(input.isolated, true)
      assert.equal(input.memory.length + input.history.length + input.feedback.length, 0)
      await send('请记住我希望多提问', { replace })
      const saved = await snapshot(owner, thread)
      assert.equal(saved.messages.at(-1)?.text, localResponses.disabled)
      assert.equal(
        saved.messages.every((msg) => msg.isolated),
        true,
      )
      assert.equal(saved.memory.length, 1)
      assert.equal(saved.memory[0].id, m.id)
      assert.equal(saved.memory[0].status, 'active')
    },
  )
}
test('read-time expiry hides a title, conversation, active work and draft even without a worker', async (t) => {
  const { owner, thread, send } = await setup(t)
  const id = await send('明天想和大家谈谈答辩的安排。')
  await act(owner, { op: 'preview', text: '用户核对之前的摘要' })
  const start = await snapshot(owner, thread)
  assert(start.conversations[0].title.includes('明天'))
  assert.equal(start.active, id)
  assert.equal(start.messages.length, 1)
  assert.equal(start.handoff.length, 1)
  await q("UPDATE runs SET created=now()-interval '31 days' WHERE id=$1", [id])
  await q("UPDATE handoff SET created=now()-interval '25 hours' WHERE owner=$1", [owner])
  const after = await snapshot(owner, thread)
  assert.equal(after.conversations[0].title, '历史对话')
  assert.equal(after.active, undefined)
  assert.equal(after.messages.length + after.handoff.length, 0)
})
test('one UI snapshot cannot mix a queued message with a concurrent completed run', async (t) => {
  const { owner, thread, send } = await setup(t)
  const id = await send('我想慢慢讲一讲')
  const writer = await db.connect()
  let changed = false
  try {
    // A second, real connection commits between reading the thread and its run.
    db.once('acquire', (c) => {
      const query = c.query.bind(c)
      c.query = (async (sql: string, args: unknown[]) => {
        const ret = await query(sql, args)
        if (/FROM messages m JOIN runs/.test(sql)) {
          c.query = query
          await writer.query("UPDATE runs SET status='cancelled' WHERE id=$1", [id])
          changed = true
        }
        return ret
      }) as typeof c.query
    })
    const during = await snapshot(owner, thread)
    assert(changed)
    assert.equal(during.messages[0].status, 'queued')
    assert.equal(during.active, id)
    const after = await snapshot(owner, thread)
    assert.equal(after.messages[0].status, 'cancelled')
    assert.equal(after.active, undefined)
  } finally {
    writer.release()
  }
})
