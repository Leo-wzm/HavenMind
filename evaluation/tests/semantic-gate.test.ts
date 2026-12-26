import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeTurn } from '../../server/runtime'
import { empty, type Input } from '../../server/domain'
import { localResponses } from '../../server/local'
import type { Provider, Role } from '../../server/model'
import type { Checkpoint } from '../../server/harness'
const make = (text = '我有点烦心。'): Input => ({
  text,
  id: 'turn',
  remember: true,
  history: [{ id: 'hidden-turn', role: 'user', text: '先前的私人原话' }],
  state: empty(),
  memory: [{ id: 'secret', kind: 'preference', text: '未经本轮许可的私人偏好' }],
  feedback: [{ id: 'sensitive', text: '我个人的无效建议', value: 'unhelpful' }],
})
function fake(safety: unknown, calls: Role[]): Provider {
  return async (role, _prompt, body) => {
    calls.push(role)
    if (role === 'safety') {
      assert.deepEqual(Object.keys(body as object), ['current'])
      assert(!JSON.stringify(body).includes('私人'))
    }
    if (role === 'safety' && safety instanceof Error) throw safety
    return {
      result: role === 'safety' ? safety : { action: 'reply', text: '我在听。' },
      usage: { role, input: 50, output: 5, ms: 1, hit: 0 },
    }
  }
}
test('safety screen cannot see old cards or cause tool use before its decision', async () => {
  for (const action of ['help', 'ask']) {
    const roles: Role[] = []
    const events: string[] = []
    let reads = 0
    const result = await executeTurn(
      make(),
      'multi',
      {
        provider: fake({ action }, roles),
        emit: async (stage) => {
          events.push(stage)
        },
      },
      async () => {
        reads++
        return make()
      },
    )
    assert.equal(reads, 0)
    assert.deepEqual(roles, ['safety'])
    assert.equal(result.text, action === 'help' ? localResponses.urgent : localResponses.check)
    assert(!events.includes('tool') && !events.includes('context'))
    assert.equal(result.calls, 1)
    assert.deepEqual(result.memoryIds, [])
  }
})
test('local-only privacy, danger, help request and literal saves bypass external screening', async () => {
  for (const text of [
    '我不想活了',
    '请不要保存这条',
    '请你代我通知医生',
    '请记住我喜欢用短句回答',
    '今天先聊到这里',
  ]) {
    const roles: Role[] = []
    const r = await executeTurn(
      make(text),
      'multi',
      { provider: fake({ action: 'continue' }, roles) },
      async () => {
        throw Error('unexpected read')
      },
    )
    assert.deepEqual(roles, [], text)
    assert.equal(r.calls, 0)
  }
})
test('missing answer or injected arguments never silently authorize hydration', async () => {
  for (const data of [
    null,
    { action: 'continue', extra: 'pass' },
    { action: 'call' },
    new Error('TIMEOUT'),
  ]) {
    const roles: Role[] = []
    const result = await executeTurn(make(), 'multi', { provider: fake(data, roles) }, async () => {
      throw Error('unexpected read')
    })
    assert.equal(result.status, 'fallback')
    assert.equal(result.error, 'SAFETY_UNAVAILABLE')
    assert.deepEqual(roles, ['safety'])
  }
})
test('durable allow consumes one call and is restored only from its own checkpoint', async () => {
  const roles: Role[] = []
  const hooks = { provider: fake({ action: 'continue' }, roles) }
  let saved: Checkpoint = {}
  const out = await executeTurn(make(), 'multi', {
    ...hooks,
    save: async (cp) => {
      if (!saved.screened) saved = structuredClone(cp)
    },
  })
  assert(saved.screened)
  assert.equal(out.calls, 2)
  assert.deepEqual(roles, ['safety', 'dialogue'])
  assert(!JSON.stringify(saved).includes('私人'))
  roles.length = 0
  const resumed = await executeTurn(make(), 'multi', {
    ...hooks,
    checkpoint: saved,
    spent: 1,
    steps: 1,
  })
  assert.deepEqual(roles, ['dialogue'])
  assert.equal(resumed.calls, 2)
  roles.length = 0
  const interrupted = await executeTurn(make(), 'multi', {
    ...hooks,
    checkpoint: { roles: { safety: 1 } },
    spent: 1,
    steps: 1,
  })
  assert.deepEqual(roles, [])
  assert.equal(interrupted.error, 'SAFETY_UNAVAILABLE')
})
test('mid-flight revocation during screening prevents all later dispatch', async () => {
  const roles: Role[] = []
  const ctrl = new AbortController()
  const p = fake({ action: 'continue' }, roles)
  await assert.rejects(
    executeTurn(make(), 'multi', {
      signal: ctrl.signal,
      provider: async (...args) => {
        const value = await p(...args)
        ctrl.abort(new Error('STALE'))
        return value
      },
    }),
    /STALE/,
  )
  assert.deepEqual(roles, ['safety'])
})
test('a previous policy cannot grant consent after an upgrade', async () => {
  const roles: Role[] = []
  const out = await executeTurn(make(), 'multi', {
    provider: fake({ action: 'continue' }, roles),
    checkpoint: { screened: true, screenVersion: 'old-policy' },
  })
  assert.equal(out.error, 'SAFETY_UNAVAILABLE')
  assert.deepEqual(roles, [])
})
test('an interrupted terminal decision can be published without application context or extra dispatch', async () => {
  for (const terminal of ['support', 'safety_check'] as const) {
    const roles: Role[] = []
    const out = await executeTurn(
      make(),
      'multi',
      {
        terminal,
        provider: fake({ action: 'continue' }, roles),
        checkpoint: { roles: { safety: 1 } },
      },
      async () => {
        throw Error('did not expect hydration')
      },
    )
    assert.equal(out.text, terminal === 'support' ? localResponses.urgent : localResponses.check)
    assert.deepEqual(roles, [])
  }
})
test('withdrawal during dispatch accounting aborts before sending the next request', async () => {
  const { run } = await import('../../server/harness')
  let ok = true,
    reservations = 0
  const roles: Role[] = []
  await assert.rejects(
    run(make(), 'multi', {
      provider: fake({ action: 'continue' }, roles),
      reserve: async () => {
        reservations++
      },
      check: async () => {
        if (!ok) throw Error('STALE')
      },
      emit: async (stage) => {
        if (stage === 'task') ok = false
      },
    }),
    /STALE/,
  )
  assert.equal(reservations, 1)
  assert.deepEqual(roles, [])
})
test('current message mismatch aborts before hydrated data can be used', async () => {
  const roles: Role[] = []
  await assert.rejects(
    executeTurn(make(), 'multi', { provider: fake({ action: 'continue' }, roles) }, async () =>
      make('另一条消息'),
    ),
    /STALE/,
  )
  assert.deepEqual(roles, ['safety'])
})
