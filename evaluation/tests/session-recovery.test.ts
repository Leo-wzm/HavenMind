import assert from 'node:assert/strict'
import { test, before, after, afterEach } from 'node:test'
import { readFileSync } from 'node:fs'
import { db, uid, q, seal, open } from '../../server/db'
import { preferenceTopic } from '../../server/recall'
import { executeTurn } from '../../server/runtime'
import {
  accept,
  claim,
  loadInput,
  hydrateInput,
  newThread,
  publish,
  runtimeHooks,
} from '../../server/store'
import { localResponses } from '../../server/local'
import type { Provider, Role } from '../../server/model'
import { act } from '../../server/actions'
const schema = 'safe_session_' + uid().replaceAll('-', '')
before(async () => {
  process.env.PGOPTIONS = '-c search_path=' + schema + ',public'
  assert.equal(new URL(process.env.DATABASE_URL!).port, '18464')
  await q('CREATE SCHEMA ' + schema)
  assert.equal((await q('SELECT current_schema() s'))[0].s, schema)
  await q(readFileSync('server/schema.sql', 'utf8'))
})
afterEach(async () => {
  if ((await q('SELECT current_schema() s'))[0].s === schema)
    await q("UPDATE runs SET status='cancelled' WHERE status IN ('queued','running')")
})
after(async () => {
  if (/^safe_session_[a-f0-9]{32}$/.test(schema))
    await q('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  await db.end()
})
async function actor() {
  const owner = uid()
  await q(
    "INSERT INTO accounts(id,handle,salt,pass,model,remember) VALUES($1,$2,'x','x',true,true)",
    [owner, uid()],
  )
  const thread = await newThread(owner)
  const add = async (text: string, kind = 'preference') => {
    const id = uid()
    await q(
      "INSERT INTO memories(id,owner,kind,status,body,topic) VALUES($1,$2,$3,'active',$4,$5)",
      [
        id,
        owner,
        kind,
        seal(text, owner + id),
        kind === 'preference' ? preferenceTopic(text) : null,
      ],
    )
    return id
  }
  return { owner, thread, add, send: (text: string) => accept(owner, thread, uid(), text) }
}
const stages = async (id: string) =>
  (await q('SELECT stage FROM events WHERE run=$1 ORDER BY seq', [id])).map(
    (x) => x.stage as string,
  )
async function prepare(id: string, p: Provider) {
  const r = await claim()
  assert.equal(r.id, id)
  const signal = new AbortController().signal
  let x = await loadInput(r, true)
  assert.equal(x.memory.length + x.history.length + x.feedback.length, 0)
  const result = await executeTurn(
    x,
    'multi',
    { ...runtimeHooks(r, signal), provider: p },
    async () => {
      x = await hydrateInput(r, x, signal)
      return x
    },
  )
  return { r, x, result, commit: () => publish(r, x, result) }
}
const fake =
  (calls: Role[], action = 'continue'): Provider =>
  async (role) => {
    calls.push(role)
    return {
      result: role === 'safety' ? { action } : { action: 'reply', text: '我愿意听你说。' },
      usage: { role, input: 4, output: 2, ms: 2, hit: 0 },
    }
  }
for (const [code, stage] of [
  ['help', 'support'],
  ['ask', 'safety_check'],
] as const) {
  test(
    'crash after ' + stage + ' restores the committed decision before any further model or tool',
    async () => {
      const a = await actor()
      await a.add('简短回答')
      const id = await a.send('有一件只想先和你说的事情。')
      const calls: Role[] = []
      const first = await prepare(id, fake(calls, code))
      assert.equal(first.result.status, 'local')
      assert.equal((await q('SELECT * FROM uses_memory WHERE run=$1', [id])).length, 0)
      await q("UPDATE runs SET until_ts=clock_timestamp()-interval '1 second' WHERE id=$1", [id])
      const next = await prepare(id, fake(calls))
      await assert.rejects(first.commit(), /STALE/)
      await next.commit()
      assert.deepEqual(calls, ['safety'])
      assert.equal(next.result.text, code === 'help' ? localResponses.urgent : localResponses.check)
      const events = await stages(id)
      assert.equal(events.filter((e) => e === stage).length, 1)
      assert(!events.some((e) => ['context', 'context_loaded', 'tool'].includes(e)))
      const [message] = await q("SELECT id,body FROM messages WHERE run=$1 AND role='user'", [id])
      assert.match(open<string>(message.body, a.owner + message.id), /原文已移除/)
      const [status] = await q(
        'SELECT status,scope,calls,token_count,checkpoint FROM runs WHERE id=$1',
        [id],
      )
      assert.deepEqual(status, {
        status: 'local',
        scope: 'private',
        calls: 1,
        token_count: 6,
        checkpoint: null,
      })
      assert.equal(await claim(), undefined)
      const answer = await a.send('有，我现在担心。')
      assert((await stages(answer)).includes('support'))
    },
  )
}
for (const action of ['ask', 'help', 'bad-schema']) {
  test('cancel after ' + action + ' cannot retain the title, body or checkpoint', async () => {
    const a = await actor()
    const id = await a.send('原始标题和正文不得在安全转向后保留')
    const first = await prepare(id, fake([], action))
    const [m] = await q("SELECT id,body FROM messages WHERE run=$1 AND role='user'", [id])
    const [r] = await q('SELECT scope,checkpoint FROM runs WHERE id=$1', [id])
    const [t] = await q('SELECT title FROM conversations WHERE id=$1', [a.thread])
    assert.match(open<string>(m.body, a.owner + m.id), /原文已移除/)
    assert.equal(open<string>(t.title, a.owner + a.thread), '独立消息')
    assert.deepEqual(r, { scope: 'private', checkpoint: null })
    await q("UPDATE runs SET status='cancelled' WHERE id=$1", [id])
    await assert.rejects(first.commit(), /STALE/)
  })
}
test('crash between dispatch and result fails closed with no second model call', async () => {
  const a = await actor()
  const id = await a.send('我想说说这周。')
  const r = await claim()
  await runtimeHooks(r, new AbortController().signal).reserve('safety', 100)
  await q("UPDATE runs SET until_ts=clock_timestamp()-interval '1 second' WHERE id=$1", [id])
  const calls: Role[] = []
  const restored = await prepare(id, fake(calls))
  assert.equal(restored.result.error, 'SAFETY_UNAVAILABLE')
  await restored.commit()
  assert.deepEqual(calls, [])
  assert(!(await stages(id)).includes('context_loaded'))
  assert.equal((await q('SELECT scope FROM runs WHERE id=$1', [id]))[0].scope, 'private')
})
test('successful screen precedes every personal read, isolation survives a worker lease change', async () => {
  const a = await actor(),
    b = await actor()
  await b.add('简短回复')
  const mine = await a.add('我希望简短回答')
  const id = await a.send('最近感觉工作有点累。')
  const calls: Role[] = []
  const first = await prepare(id, fake(calls))
  assert.deepEqual(
    first.x.memory.map((m) => m.id),
    [mine],
  )
  const ev = await stages(id)
  assert(
    ev.indexOf('screen_ready') > 0 && ev.indexOf('context_loaded') > ev.indexOf('screen_ready'),
  )
  await q("UPDATE runs SET until_ts=clock_timestamp()-interval '1 second' WHERE id=$1", [id])
  const next = await prepare(id, fake(calls))
  await next.commit()
  assert.deepEqual(calls, ['safety', 'dialogue'])
  assert.equal(
    (await q("SELECT id FROM messages WHERE run=$1 AND role='assistant'", [id])).length,
    1,
  )
})
test('the real worker preserves clean conversation continuity with account memory off', async () => {
  const a = await actor()
  await q('UPDATE accounts SET remember=false WHERE id=$1', [a.owner])
  await a.add('简短回复')
  const calls: Role[] = []
  const first = await prepare(await a.send('我的目标是完成写作。'), fake(calls))
  await first.commit()
  const second = await prepare(await a.send('可以继续谈这件事。'), async (...params) => {
    if (params[0] === 'dialogue') {
      assert.match(JSON.stringify(params[2]), /完成写作/)
      assert.doesNotMatch(JSON.stringify(params[2]), /简短回复/)
    }
    return fake(calls)(...params)
  })
  assert.deepEqual(calls, ['safety', 'dialogue', 'safety', 'dialogue'])
  await second.commit()
})
test('a production private save may propose a literal without reading the existing profile', async () => {
  const a = await actor()
  await a.add('简短回复')
  const calls: Role[] = []
  const attempt = await prepare(await a.send('请记住我打算学做面包。'), fake(calls))
  assert.deepEqual(attempt.x.memory, [])
  assert.deepEqual(calls, [])
  await attempt.commit()
  assert.equal(
    (await q("SELECT id FROM memories WHERE owner=$1 AND status='proposed'", [a.owner])).length,
    1,
  )
})
test('memory retired between ranking and hydration cannot be restored by positive similarity alone', async () => {
  const a = await actor(),
    b = await actor()
  const mine = await a.add('散步有助于放松', 'strategy')
  const other = await b.add('我喜欢散步', 'strategy')
  await a.send('还记得我上次散步的情况吗？')
  const r = await claim()
  await q("UPDATE memories SET status='retired',body=NULL WHERE id=$1", [mine])
  const x = await loadInput(r, false, [
    { id: mine, score: 1 },
    { id: other, score: 1 },
  ])
  assert.deepEqual(x.memory, [])
})
test('withdrawal between receipt lookup and publication cannot publish a stale receipt', async () => {
  const a = await actor()
  const form = await act(a.owner, { op: 'preview', text: '本地演练摘要' })
  const id = await a.send('我的交接摘要到哪了？')
  const calls: Role[] = []
  const draft = await prepare(id, fake(calls))
  assert.match(draft.result.text, /草稿/)
  await act(a.owner, { op: 'withdraw', id: form.id, version: 1 })
  await draft.commit()
  assert.deepEqual(calls, [])
  const [m] = await q("SELECT id,body FROM messages WHERE run=$1 AND role='assistant'", [id])
  assert.match(open<string>(m.body, a.owner + m.id), /撤回/)
})
test('public questions cannot load topical cards, an explicit personal refusal also suppresses style', async () => {
  const a = await actor()
  const setting = await a.add('我喜欢简短回答')
  const topical = await a.add('我的目标是规划阳台菜园', 'strategy')
  const generic = await a.send('阳台菜园的栏杆材质怎么选择？')
  const job = await claim()
  assert.equal(job.id, generic)
  const clean = await loadInput(job, false, [{ id: topical, score: 1 }])
  assert.deepEqual(
    clean.memory.map((m) => m.id),
    [setting],
  )
  await act(a.owner, { op: 'cancel', id: generic })
  const refusal = await prepare(
    await a.send('请不要参考我的种植喜好，只解释种植袋规格。'),
    fake([]),
  )
  assert.equal(refusal.x.memory.length + refusal.x.history.length + refusal.x.feedback.length, 0)
  await refusal.commit()
})
