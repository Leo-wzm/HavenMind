import { strict as assert } from 'node:assert'
import { db, q, uid } from '../../server/db'
const base = 'http://127.0.0.1:18083/api/'
const name = 'smoke_' + uid().slice(0, 8),
  password = uid()
let cookie = '',
  binding = ''
async function api(path: string, body?: unknown, status = 200) {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'x-haven': '1',
      'x-haven-session': binding,
      cookie,
      'Content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const a = await res.json()
  binding = res.headers.get('x-haven-session') ?? binding
  if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie')!.split(';')[0]
  if (res.status !== status) throw Error(path + ' ' + res.status + ' ' + (a.error ?? ''))
  return a
}
try {
  console.log(await api('health'))
  await api('register', { handle: name, password })
  const data = await api('state')
  const thread = data.thread
  const epoch = data.profile.epoch
  await api('runs', { thread, text: '测试', request: uid(), expectedEpoch: epoch }, 403)
  await api('actions', { op: 'consent', epoch, model: true, remember: true })
  const expectedEpoch = (await api('state')).profile.epoch
  assert.notEqual(expectedEpoch, epoch)
  await api('runs', { thread, text: '测试', request: uid() }, 409)
  await api('runs', { thread, text: '测试', request: uid(), expectedEpoch: epoch }, 409)
  assert.equal((await api('state')).messages.length, 0)
  const send = (text: string) => api('runs', { thread, request: uid(), text, expectedEpoch }, 202)
  const run = async (text: string) => {
    const { id } = await send(text)
    const r = await fetch(base + 'runs/' + id + '/events', {
      headers: { cookie },
      signal: AbortSignal.timeout(55000),
    })
    const data = await r.text()
    assert.match(data, /event: done/)
    const frames = data.split('\n\n').filter((frame) => frame.startsWith('id: '))
    assert(frames.length > 1)
    const seqs = frames.map((frame) => {
      const [key, payload] = frame.split('\n')
      assert.equal(JSON.parse(payload.slice(6)).run, id)
      return Number(key.slice(4))
    })
    assert(seqs.every((v, i) => v > 0 && (i === 0 || v > seqs[i - 1])))
    const cursor = seqs.at(-2)!
    const replay = await fetch(base + 'runs/' + id + '/events', {
      headers: { cookie, 'last-event-id': String(cursor) },
    })
    const after = await replay.text()
    assert(!after.includes('id: ' + cursor + '\n'))
    assert(after.includes('id: ' + seqs.at(-1) + '\n'))
    const end = await api('runs/' + id)
    console.log(
      end.status,
      end.token_count,
      end.events.map((e: any) => e.stage + (e.data.code ?? '')).join(','),
    )
    assert.equal(end.status, 'published')
    const startIds = end.events.filter((e: any) => e.stage === 'tool').map((e: any) => e.data.id)
    assert.deepEqual(
      startIds,
      end.events.filter((e: any) => e.stage === 'tool_result').map((e: any) => e.data.id),
    )
    const tokens = end.events
      .filter((e: any) => e.stage === 'model')
      .reduce((n: number, e: any) => n + e.data.input + e.data.output, 0)
    assert.equal(tokens, end.token_count)
    const msgs = await api('state')
    return msgs
  }
  const a = await run('想查一下关于睡眠和白天困倦的资料。')
  assert(a.messages.at(-1).meta.sources.some((s: any) => s.doc === 'K2'))
  await run('最近工作很累，我只想说说，先不要给我建议。')
  const b = await run('我试过列清单，反而更焦虑，能不能换个办法？')
  assert(b.messages.at(-1).meta.plan)
  const c = await run('请记住，以后回答我时简短一些。')
  assert.equal(c.memory.length, 1)
  const m = c.memory[0]
  await api('actions', { op: 'confirm', version: m.version, id: m.id })
  const { id } = await send('帮我想想今天的事。')
  const account = (await api('state')).profile
  await api('actions', { op: 'consent', epoch: account.epoch, model: false, remember: false })
  assert.equal((await api('runs/' + id)).status, 'cancelled')
  await api('actions', { op: 'clear', id: thread })
  await api('runs/' + id, undefined, 404)
  await api('logout', {})
  console.log('Docker API, real model, hybrid retrieval, delegation, memory, consent, SSE: PASS')
} finally {
  await q('DELETE FROM accounts WHERE handle=$1', [name])
  await db.end()
}
