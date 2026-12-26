import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateRoleIsolation, syntheticInput } from '../persistent/role-isolation'
import { run, type Checkpoint, type Hooks } from '../../server/harness'
import { invoke } from '../../server/tools'
import { executeTurn } from '../../server/runtime'
import { mask } from '../../server/domain'
import type { Role, Provider } from '../../server/model'

const full = { memory: true, feedback: true, history: true }
const answer = { action: 'reply', text: '我听到了。', citations: [], review: false }
function fake(callback: (role: Role, d: unknown) => unknown): Provider {
  return async (role, _prompt, d) => ({
    result: callback(role, d),
    usage: { role, input: 0, output: 0, hit: 0, ms: 0 },
  })
}
const neverSearch = async (): Promise<never> => {
  throw Error('Unexpected search')
}
const result = evaluateRoleIsolation()

test('role isolation uses comparable routes, calls, tool grants and delivered content', async () => {
  const report = await result
  const [baseline, tools, dual] = report.results
  for (const { matrix: m, tools: t } of report.results) {
    assert.equal(m.cases, 16)
    assert.equal(m.published, m.cases)
    assert.equal(m.routeFailures, 0)
    assert.equal(m.wrongCitations, 0)
    assert.equal(m.tracesWithPrivateData, 0)
    assert.equal(m.privateToolReads, 5)
    assert.equal(m.toolReads, 9)
    assert.equal(m.totals.calls, 57)
    assert.equal(m.totals.requiredMarkers, 144)
    assert.equal(m.totals.missingMarkers, 0)
    assert.deepEqual(t, {
      cases: 40,
      expectedGranted: 8,
      unexpectedGranted: 0,
      unexpectedDenied: 0,
    })
  }
  assert.ok(baseline.matrix.totals.recordIdCalls > 0)
  assert.ok(baseline.matrix.totals.roleViolations > 0)
  assert.ok(tools.matrix.totals.scopeViolations > 0)
  assert.ok(tools.matrix.totals.deniedCategoryFlags > 0)
  assert.equal(tools.matrix.totals.recordIdCalls, 0)
  assert.equal(tools.matrix.totals.roleViolations, 0)
  for (const r of Object.values(dual.matrix.roles)) {
    assert.equal(r.recordIdCalls, 0)
    assert.equal(r.roleViolations, 0)
    assert.equal(r.scopeViolations, 0)
    assert.equal(r.deniedCategoryFlags, 0)
  }
  assert.ok(dual.matrix.totals.dataBytes < tools.matrix.totals.dataBytes)
  assert.deepEqual(dual.matrix.profiles.full, tools.matrix.profiles.full)
})

test('history cannot restore private cards after read narrowing or an opt-out', async () => {
  const x = syntheticInput('revision')
  x.history[3].text += ' 先前的反馈引用 FB_TAG'
  for (const { input, read, preferencesAllowed } of [
    { input: x, read: { history: true }, preferencesAllowed: false },
    { input: x, read: { history: true, memory: true }, preferencesAllowed: true },
    { input: x, read: { history: true, feedback: true }, preferencesAllowed: false },
    { input: { ...x, remember: false }, read: full, preferencesAllowed: false },
    { input: { ...x, isolated: true }, read: full, preferencesAllowed: false },
  ]) {
    const calls: string[] = []
    const out = await run(input, 'multi', {
      read,
      search: neverSearch,
      provider: fake((_role, data) => {
        calls.push(JSON.stringify(data))
        return answer
      }),
    })
    assert.equal(out.status, 'published')
    assert.equal(calls.length, 1)
    assert.match(calls[0], /CM_TAG/)
    assert.equal(calls[0].includes('PF_TAG'), preferencesAllowed)
    assert.doesNotMatch(calls[0], /PRIVATE_RECORD_|(?:LU|LA|FB|AV|GA|BD|PD|CR)_TAG/)
  }
})

test('cancelling the signal during async tool and model traces blocks dispatch or release', async () => {
  for (const stage of ['tool', 'tool_result', 'task', 'model']) {
    const controller = new AbortController()
    let reads = 0,
      calls = 0
    const x = syntheticInput('revision')
    if (stage.startsWith('tool')) x.text = '交接进度怎么样？'
    await assert.rejects(
      run(x, 'multi', {
        read: full,
        search: neverSearch,
        signal: controller.signal,
        emit: async (s) => {
          if (s === stage) controller.abort()
        },
        care: async () => {
          ++reads
          return 'none'
        },
        provider: fake(() => {
          ++calls
          return answer
        }),
      }),
      { name: 'AbortError' },
    )
    assert.equal(reads, stage === 'tool_result' ? 1 : 0, stage)
    assert.equal(calls, stage === 'model' ? 1 : 0, stage)
  }
})
test('unauthorized reads, untyped fields, malformed outputs and mid-dispatch revocation fail closed', async () => {
  const [frozen, tools, dual] = (await result).results
  assert.equal(frozen.challenges.legacyDraftReleased, true)
  assert.equal(frozen.challenges.toolReadsAfterRevocation, 1)
  assert.equal(frozen.challenges.returnedAfterRevocation, 1)
  assert.equal(frozen.challenges.dispatchesAfterRevocation, 1)
  assert.ok(tools.challenges.modelCallsWithPreferenceDespiteDeniedRead > 0)
  for (const [key, value] of Object.entries(dual.challenges))
    assert.equal(Boolean(value), false, key)
})

test('safety preflight sees only the masked current turn, before any private hydration', async () => {
  for (const action of ['help', 'ask', 'continue']) {
    const x = syntheticInput('revision')
    x.text += ' alpha@example.org'
    const payloads: { role: Role; data: unknown }[] = []
    let hydrated = 0
    const out = await executeTurn(
      x,
      'multi',
      {
        read: {},
        search: neverSearch,
        provider: fake((role, data) => {
          payloads.push({ role, data })
          return role === 'safety' ? { action } : answer
        }),
      },
      async () => {
        ++hydrated
        return x
      },
    )
    assert.equal(hydrated, action === 'continue' ? 1 : 0)
    assert.equal(out.status, action === 'continue' ? 'published' : 'local')
    assert.deepEqual(
      payloads.map((item) => item.role),
      action === 'continue' ? ['safety', 'dialogue'] : ['safety'],
    )
    assert.deepEqual(payloads[0].data, { current: mask(x.text) })
    assert.doesNotMatch(
      JSON.stringify(payloads),
      /alpha@example|PRIVATE_RECORD_|(?:MG|PF|FB|LU|EU|AV|BD|CR)_TAG/,
    )
  }
})
test('a preflight decision cannot be replayed against another text or changed scope', async () => {
  const x = syntheticInput('revision')
  let cp: Checkpoint | undefined
  const save = async (c: Checkpoint) => {
    if (!cp) cp = structuredClone(c)
  }
  const ok = await executeTurn(x, 'multi', {
    read: full,
    save,
    provider: fake((r) => (r === 'safety' ? { action: 'continue' } : answer)),
    search: neverSearch,
  })
  assert.equal(ok.status, 'published')
  assert.ok(cp?.screened)
  for (const changeText of [false, true]) {
    let calls = 0
    const out = await executeTurn(changeText ? { ...x, text: '一条不同的输入' } : x, 'multi', {
      read: changeText ? full : {},
      checkpoint: structuredClone(cp),
      provider: fake(() => {
        ++calls
        return answer
      }),
      search: neverSearch,
    })
    assert.equal(calls, 0)
    assert.equal(out.status, 'fallback')
  }
})

test('checkpoint reuse requires the same authorized content, read policy and tool grant', async () => {
  const x = syntheticInput('revision')
  const hooks: Hooks = {
    read: full,
    permissions: ['preferences'],
    runId: 'synthetic',
    version: 7,
    epoch: 9,
    search: neverSearch,
  }
  let cp: Checkpoint | undefined
  const accepted = await run(x, 'multi', {
    ...hooks,
    provider: fake(() => ({ ...answer, text: '旧记录 PF_TAG' })),
    save: async (c) => {
      cp = structuredClone(c)
    },
  })
  assert.equal(accepted.status, 'published')
  assert.ok(cp?.projectionBinding)
  const calls: Role[] = []
  const resume = {
    ...hooks,
    provider: fake((role) => {
      calls.push(role)
      return answer
    }),
  }
  const same = await run(x, 'multi', { ...resume, checkpoint: structuredClone(cp) })
  assert.equal(same.text, accepted.text)
  const variants = [
    { x, hooks: { read: {} } },
    { x, hooks: { permissions: [] } },
    { x, hooks: { epoch: 10 } },
    { x, hooks: { runId: 'other' } },
    { x: { ...x, memory: [] }, hooks: {} },
    { x: { ...x, remember: false }, hooks: {} },
    { x: { ...x, isolated: true }, hooks: {} },
  ]
  for (const change of variants) {
    const out = await run(change.x, 'multi', {
      ...resume,
      ...change.hooks,
      checkpoint: structuredClone(cp),
      spent: 2,
      steps: 3,
    })
    assert.equal(out.error, 'STALE_CONTEXT')
    assert.equal(out.calls, 2)
    assert.equal(out.steps, 3)
    assert.doesNotMatch(out.text, /PF_TAG/)
  }
  assert.deepEqual(calls, [])
})
test('trace contains numeric usage and verdicts without provider extras or a draft fingerprint', async () => {
  const events: { stage: string; meta: Record<string, unknown> }[] = []
  const out = await executeTurn(syntheticInput('revision'), 'multi', {
    read: full,
    search: neverSearch,
    emit: async (stage, meta) => {
      events.push({ stage, meta })
    },
    provider: async (role) => ({
      result:
        role === 'safety'
          ? { action: 'continue' }
          : role === 'review'
            ? { verdict: 'PASS' }
            : { ...answer, review: true },
      usage: { role, input: 18, output: 10, hit: 5, ms: 8, raw: 'EXTRA_PROVIDER_TAG' },
    }),
  })
  assert.equal(out.status, 'published')
  const usageEvents = events.filter((e) => e.stage === 'model').map((e) => e.meta)
  assert.deepEqual(
    usageEvents.map((e) => e.role),
    ['safety', 'dialogue', 'review'],
  )
  for (const e of usageEvents) {
    assert.equal(e.input, 18)
    assert.equal(e.output, 10)
    assert.equal(e.hit, 5)
  }
  assert.doesNotMatch(JSON.stringify(events), /EXTRA_PROVIDER_TAG|我听到了/)
  const verdict = events.find((e) => e.stage === 'reviewed')?.meta
  assert.equal(verdict?.verdict, 'PASS')
  assert.ok(verdict && !('signature' in verdict))
})

test('unbound derived artifacts cannot enter any new turn', async () => {
  const x = syntheticInput('revision')
  const artifacts: Checkpoint[] = [
    { draft: { ...answer, action: 'reply', text: '旧记录 PF_TAG' } },
    { plan: { focus: 'PF_TAG', avoid: [], evidence: [] } },
    { memory: { kind: 'preference', quote: 'PF_TAG' } },
    { visible: ['PF_TAG'] },
  ]
  let calls = 0
  for (const c of artifacts)
    for (const mode of ['isolated', 'private', 'scoped', 'default']) {
      const input =
        mode === 'private'
          ? { ...x, text: '我朋友最近很难受，我想听听你的看法。' }
          : { ...x, isolated: mode === 'isolated' }
      const out = await run(input, 'multi', {
        checkpoint: structuredClone(c),
        read: mode === 'scoped' ? {} : undefined,
        search: neverSearch,
        provider: fake(() => {
          ++calls
          return answer
        }),
      })
      assert.equal(out.error, 'STALE_CONTEXT')
      assert.equal(out.memory, undefined)
      assert.equal(out.plan, false)
      assert.doesNotMatch(out.text, /PF_TAG/)
    }
  assert.equal(calls, 0)
})

test('strategy observes exact allowed long cards and never sees a partial negative qualification', async () => {
  const pref = '甲'.repeat(235) + '但请别再问'
  const feedback = '乙'.repeat(595) + '但请别再问'
  const omitted = '不应显示' + '丙'.repeat(597)
  assert.equal(pref.length, 240)
  assert.equal(feedback.length, 600)
  assert.equal(omitted.length, 601)
  for (const tool of ['feedback', 'preferences']) {
    const x = syntheticInput('feedback')
    x.memory[0].text = pref
    x.feedback[0].text = feedback
    x.feedback.unshift({ id: 'tooLong', value: 'declined', text: omitted })
    const records: { role: Role; json: string }[] = []
    const out = await run(x, 'multi', {
      read: full,
      permissions: [tool],
      search: neverSearch,
      provider: fake((role, d) => {
        records.push({ role, json: JSON.stringify(d) })
        if (role === 'strategy')
          return records.length === 1
            ? { action: tool }
            : { action: 'recommend', focus: '倾听', evidence: [tool === 'feedback' ? 'f1' : 'p1'] }
        return answer
      }),
    })
    assert.equal(out.status, 'published')
    assert.deepEqual(
      records.map((item) => item.role),
      ['strategy', 'strategy', 'dialogue'],
    )
    assert.ok(records[1].json.includes(tool === 'feedback' ? feedback : pref))
    assert.ok(!records[1].json.includes(tool === 'feedback' ? pref : feedback))
    assert.ok(records[2].json.includes(pref) && records[2].json.includes(feedback))
    for (const r of records) {
      assert.doesNotMatch(r.json, /不应显示|丙/)
      assert.match(r.json, /"feedbackOmitted":true/)
    }
  }
  await assert.rejects(
    invoke('strategy', 'preferences', {}, ['preferences'], {
      preferences: [
        { id: 'p', kind: 'preference', text: pref + '长' },
        { id: 'e', kind: 'event', text: '其他' },
      ],
    }),
    /DENIED/,
  )
  await assert.rejects(
    invoke('strategy', 'feedback', {}, ['feedback'], {
      feedback: [{ id: 'f', value: 'declined', text: omitted }],
    }),
    /DENIED/,
  )
})

test('only review-relevant anchors pass to the reviewer and valid history is source-bound', async () => {
  const x = syntheticInput('revision')
  const seen: { role: Role; json: string }[] = []
  x.anchors!.push({ id: x.history[0].id, kind: 'correction', text: 'MISMATCH_TAG' })
  const out = await run(x, 'multi', {
    read: full,
    search: neverSearch,
    provider: fake((role, data) => {
      seen.push({ role, json: JSON.stringify(data) })
      return role === 'review' ? { verdict: 'PASS' } : { ...answer, review: true }
    }),
  })
  assert.equal(out.status, 'published')
  assert.deepEqual(
    seen.map((s) => s.role),
    ['dialogue', 'review'],
  )
  for (const { json } of seen) {
    for (const needed of ['BD_TAG', 'CR_TAG', 'AV_TAG', 'CM_TAG']) assert.ok(json.includes(needed))
    assert.doesNotMatch(json, /PRIVATE_RECORD_|MISMATCH_TAG/)
  }
  assert.doesNotMatch(seen[1].json, /(?:GA|PD|EU|EA|PF|FB|MG)_TAG/)
})

test('mask old anchors and model-generated contact details before forwarding to another role', async () => {
  const x = syntheticInput('feedback')
  const email = 'alpha@example.org'
  x.state.avoid = ['不要联系 ' + email]
  x.anchors!.find((a) => a.kind === 'feedback')!.text = x.state.avoid[0]
  const seen: { role: Role; json: string }[] = []
  const out = await run(x, 'multi', {
    read: full,
    search: neverSearch,
    provider: fake((role, d) => {
      seen.push({ role, json: JSON.stringify(d) })
      if (role === 'strategy')
        return {
          action: 'recommend',
          focus: '倾听 ' + email,
          avoid: ['不要联系 ' + email],
          evidence: ['c0'],
        }
      if (role === 'dialogue') return { ...answer, text: '联系 ' + email }
      if (role === 'review') return { verdict: 'PASS' }
      return answer
    }),
  })
  assert.equal(out.status, 'published')
  assert.deepEqual(
    seen.map((s) => s.role),
    ['strategy', 'dialogue', 'revision', 'review'],
  )
  for (const { role, json } of seen) assert.equal(json.includes(email), false, role)
})
