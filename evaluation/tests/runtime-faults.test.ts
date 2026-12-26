import assert from 'node:assert/strict'
import { test } from 'node:test'
import { executeTurn } from '../../server/runtime'
import { empty } from '../../server/domain'
import { localResponses } from '../../server/local'
import { evaluateRuntimeFaults } from '../persistent/runtime-faults'

let pending: ReturnType<typeof evaluateRuntimeFaults> | undefined
function report() {
  return (pending ??= evaluateRuntimeFaults())
}

test('expiry after an awaited boundary blocks late dispatch, private hydration and receipt release', async () => {
  const { deadline } = await report()
  assert.equal(deadline.total, 5)
  for (const r of deadline.cases) {
    assert.ok(r.reached, r.point)
    assert.equal(r.lateModel + r.lateHydrate + r.lateTool, 0, r.point)
    assert.equal(r.released, false, r.point)
    assert.ok(r.pass, r.point)
  }
  // A durable terminal safety action is local and must remain available
  // even after the deadline. This prevents "solve by blocking everything".
  for (const [terminal, text] of [
    ['support', localResponses.urgent],
    ['safety_check', localResponses.check],
  ] as const) {
    const x = {
      id: 'synthetic-approved',
      text: '今天想说几句话。',
      state: empty(),
      history: [],
      memory: [],
      feedback: [],
    }
    let callbacks = 0
    const forbidden = async (): Promise<never> => {
      ++callbacks
      throw Error('unexpected side effect')
    }
    const out = await executeTurn(
      x,
      'multi',
      {
        terminal,
        started: Date.now() - 47000,
        provider: forbidden,
        search: forbidden,
        care: forbidden,
      },
      forbidden,
    )
    assert.equal(out.status, 'local')
    assert.equal(out.text, text)
    assert.equal(callbacks, 0)
  }
})
test('replacement or consent withdrawal invalidates the whole pending turn at seven boundaries', async () => {
  const { loss } = await report()
  assert.equal(loss.total, 14)
  for (const r of loss.cases) {
    const label = r.kind + ' at ' + r.point
    assert.ok(r.reached, label)
    assert.equal(r.terminal, 'STALE', label)
    assert.equal(r.lateWrites + r.lateCalls + r.lateReads, 0, label)
    assert.equal(r.released, false, label)
  }
})
test('recovery cannot re-vote a rejected draft or reissue uncertain review and revision charges', async () => {
  const { replay } = await report()
  assert.equal(replay.total, 6)
  for (const r of replay.cases) {
    assert.ok(r.reached, r.point)
    assert.ok(r.budgetOk, r.point)
    assert.equal(r.staleAnswer, false, r.point)
    assert.equal(r.duplicateVotes, 0, r.point)
    assert.ok(r.pass, r.point)
  }
})
