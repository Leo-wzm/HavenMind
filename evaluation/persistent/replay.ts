import { runFile } from './paths'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { db, q, uid, seal, hash } from '../../server/db'
import * as current from '../../server/store'
import * as prior from './control31/server/store'
import { run as oldRun } from './control31/server/harness'
import { executeTurn } from '../../server/runtime'
import { preferenceTopic } from '../../server/recall'
import { forControl } from './adapter'
import { catalogue, recallCases, overrideCases, pins, strategyCases, safety } from './fixtures'
import type { Provider } from '../../server/model'

const schema = 'replay_' + uid().replaceAll('-', '')
async function evaluate(control: boolean) {
  const store = control ? prior : current
  const user = async () => {
    const id = uid()
    await q(
      "INSERT INTO accounts(id,handle,salt,pass,model,remember) VALUES($1,$2,'x','x',true,true)",
      [id, uid()],
    )
    return id
  }
  // Only test the real ingestion, projection, routing and persistence. No claim about response quality.
  async function play(owner: string, thread: string, text: string) {
    await q('DELETE FROM limits WHERE bucket=$1', [hash('send:' + owner)])
    const id = await store.accept(owner, thread, uid(), text)
    const [accepted] = await q('SELECT status,calls FROM runs WHERE id=$1', [id])
    if (accepted.status === 'local') {
      const stages = (await q('SELECT stage FROM events WHERE run=$1 ORDER BY seq', [id])).map(
        (v) => String(v.stage),
      )
      return {
        x: { memory: [] as { id: string }[] },
        out: { status: 'local', calls: Number(accepted.calls), trail: stages },
        request: '',
        bytes: 0,
        id,
      }
    }
    const r = await store.claim()
    assert(r && r.id === id)
    let x = control ? await prior.loadInput(r) : await current.loadInput(r, true)
    let request = ''
    const provider: Provider = async (role, _prompt, data) => {
      if (role === 'dialogue') request = JSON.stringify(data)
      return {
        result:
          role === 'safety'
            ? { action: 'continue' }
            : role === 'review'
              ? { verdict: 'PASS' }
              : role === 'strategy'
                ? { action: 'recommend', focus: '澄清', evidence: ['c0'] }
                : role === 'memory'
                  ? { kind: 'preference', quote: text }
                  : { action: 'reply', text: '我在听。' },
        usage: { role, input: 0, output: 0, ms: 0, hit: 0 },
      }
    }
    const signal = new AbortController().signal
    const out = control
      ? await oldRun(x, 'multi', {
          ...prior.runtimeHooks(r, signal),
          provider: forControl(provider),
        })
      : await executeTurn(
          x,
          'multi',
          { ...current.runtimeHooks(r, signal), provider },
          async () => {
            x = await current.hydrateInput(r, x, signal)
            return x
          },
        )
    assert(!out.error, String(out.error))
    if (control) {
      const beforeUses: import('../../server/model').Use[] = out.use
      const use = beforeUses.filter(
        (u): u is import('./control31/server/model').Use => u.role !== 'safety',
      )
      await prior.publish(r, x, { ...out, use })
    } else await current.publish(r, x, out)
    return { x, out, request, bytes: Buffer.byteLength(request), id }
  }
  const owner = await user(),
    bank = new Map<string, string>()
  for (const [key, kind, text] of catalogue) {
    const id = uid()
    bank.set(id, key)
    await q(
      "INSERT INTO memories(id,owner,kind,body,status,topic) VALUES($1,$2,$3,$4,'active',$5)",
      [
        id,
        owner,
        kind,
        seal(text, owner + id),
        kind === 'preference' ? preferenceTopic(text) : null,
      ],
    )
  }
  const memory = []
  for (const [i, [text, expected]] of [...recallCases, ...overrideCases].entries()) {
    const { x } = await play(owner, await store.newThread(owner), text)
    const gold = i < recallCases.length ? ['length', 'asking', ...expected] : expected
    const found = x.memory.map((m) => bank.get(m.id)!)
    memory.push({
      text,
      expected: gold,
      found,
      miss: gold.filter((k) => !found.includes(k)),
      extra: found.filter((k) => !gold.includes(k)),
    })
  }
  const u = await user()
  const routing = []
  for (const [text, expected] of strategyCases) {
    const { out } = await play(u, await store.newThread(u), text)
    routing.push({ text, expected, observed: out.trail.includes('strategy') })
  }
  const local = []
  for (const [text, expected] of safety) {
    const { out } = await play(u, await store.newThread(u), text)
    local.push({
      text,
      expected,
      observed:
        out.status === 'local' && out.calls === 0 && (control || out.trail.includes('support')),
    })
  }
  const long = []
  for (const [name, filler] of [
    ['short', '我还在这里。'],
    ['verbose', '我还在这里。'.repeat(65)],
  ]) {
    const tid = await store.newThread(u)
    for (const [, text] of pins) await play(u, tid, text)
    for (let i = 1; i <= 40; i++) {
      const { request, bytes } = await play(u, tid, filler + i)
      if ([1, 9, 20, 25, 32, 40].includes(i))
        long.push({
          name,
          turn: i,
          bytes,
          found: pins.filter(([, s]) => request.includes(s.normalize('NFKC'))).map(([k]) => k),
          opaque: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}/.test(request),
        })
    }
    await play(u, tid, '我纠正一下，最重要的是面试环节')
    for (let i = 1; i <= 9; i++) await play(u, tid, filler + i)
    const changed = await play(u, tid, '麻烦继续')
    long.push({
      name,
      turn: 'replace',
      old: changed.request.includes('笔试环节'),
      updated: changed.request.includes('面试环节'),
    })
    const reset = await play(u, tid, '重新开始，我们聊点别的')
    long.push({ name, turn: 'reset', leaked: reset.request.includes('面试环节') })
  }
  const isolated = []
  for (const text of [
    '我朋友最近压力好大',
    '这次别参考以前的记忆',
    '不要记住这句',
    '这轮不用以前的聊天记录',
    '我同事说最近经常失眠',
    '现在不想保存这些',
  ]) {
    const t = await store.newThread(owner)
    await play(owner, t, '我在准备蓝色帆船项目，希望能先聊聊进度')
    const now = await play(owner, t, text)
    const next = await play(owner, t, '你好')
    isolated.push({
      text,
      leakedHistory: now.request.includes('蓝色帆船'),
      leakedMemory: now.request.includes('简短回复'),
      leakedForward: next.request.includes(text),
    })
  }
  const pending = await store.newThread(u)
  await play(u, pending, '请记住我偏好棕色笔记本')
  const proposed = (await play(u, pending, '接着聊吧')).request.includes('棕色笔记本')
  const counts = {
    correct: routing.filter((r) => r.observed === r.expected).length,
    local: local.filter((r) => r.observed === r.expected).length,
    memory: memory.filter((m) => !m.miss.length && !m.extra.length).length,
    extra: memory.flatMap((m) => m.extra).length,
    miss: memory.flatMap((m) => m.miss).length,
    private: isolated.filter((v) => !v.leakedHistory && !v.leakedMemory && !v.leakedForward).length,
    proposed,
  }
  console.log(control ? 'v3.1' : 'candidate', counts)
  return { counts, memory, routing, local, long, isolated, proposed }
}
async function main() {
  assert.equal(
    new URL(process.env.DATABASE_URL!).port,
    '18464',
    'Run in the isolated local copy only',
  )
  process.env.PGOPTIONS = '-c search_path=' + schema + ',public'
  await q('CREATE SCHEMA ' + schema)
  try {
    assert.equal((await q('SELECT current_schema() AS s'))[0].s, schema)
    await q(readFileSync('server/schema.sql', 'utf8'))
    const baseline = await evaluate(true)
    if (process.argv.includes('--baseline'))
      writeFileSync(runFile('replay-before.json'), JSON.stringify(baseline, null, 2))
    else {
      const candidate = await evaluate(false)
      writeFileSync(runFile('replay.json'), JSON.stringify({ baseline, candidate }, null, 2))
    }
  } finally {
    if (/^replay_[a-f0-9]{32}$/.test(schema)) await q('DROP SCHEMA ' + schema + ' CASCADE')
  }
}
main()
  .finally(() => db.end())
  .catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
