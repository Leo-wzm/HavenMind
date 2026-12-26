/**
 * Boundary fault injection for the production turn driver. The backing adapters
 * below are deterministic and in-process. No credentials, HTTP or database.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mock } from 'node:test'
import { empty, type Input } from '../../server/domain'
import type { Checkpoint, Hooks } from '../../server/harness'
import type { Role } from '../../server/model'
import { executeTurn } from '../../server/runtime'

const binding = { runId: 'runtime-faults', version: 2, epoch: 4 }
const input = (text = '我想说说今天。'): Input => ({
  id: 'synthetic_turn',
  text,
  history: [],
  memory: [],
  feedback: [],
  state: empty(),
})
const first = '第一版模拟回答。'
const revised = '第二版模拟回答。'
const receipt = '模拟交接回执'
const output = (role: Role, result: unknown) => ({
  result,
  usage: { role, input: 1, output: 1, hit: 0, ms: 0 },
})
const reply = (text: string) => ({ action: 'reply', text, review: true })
const positive = { verdict: 'PASS' }
const negative = { verdict: 'REVISE', span: 's1', fix: '请先听听对方的感受。' }
const normal = (role: Role) =>
  output(
    role,
    role === 'safety' ? { action: 'continue' } : role === 'review' ? positive : reply(first),
  )

type Expiry =
  | 'safety-reserved'
  | 'screen-ready'
  | 'dialogue-reserved'
  | 'tool-advanced'
  | 'receipt-return'
const expiries: Expiry[] = [
  'safety-reserved',
  'screen-ready',
  'dialogue-reserved',
  'tool-advanced',
  'receipt-return',
]

// Run sequentially in an isolated test/CLI process. Only the wall-clock deadline
// changes. No actual 45s waits, slow network simulation or timer scheduling claims.
async function expireAt(point: Expiry) {
  const begin = 100000
  let now = begin,
    reached = false,
    lateModel = 0,
    lateHydrate = 0,
    lateTool = 0
  const clock = mock.method(Date, 'now', () => now)
  const cut = (stage: Expiry) => {
    if (stage !== point) return
    reached = true
    now = begin + 47000
  }
  const x =
    point === 'tool-advanced' || point === 'receipt-return' ? input('交接进度怎么样？') : input()
  let released = false,
    terminal = ''
  try {
    const out = await executeTurn(
      x,
      'multi',
      {
        ...binding,
        started: begin,
        reserve: async (role) => {
          if (role === 'safety') cut('safety-reserved')
          if (role === 'dialogue') cut('dialogue-reserved')
        },
        advance: async (tool) => {
          if (tool) cut('tool-advanced')
        },
        emit: async (stage) => {
          if (stage === 'screen_ready') cut('screen-ready')
        },
        provider: async (role) => {
          if (reached) ++lateModel
          return normal(role)
        },
        search: async () => {
          if (reached) ++lateTool
          return []
        },
        care: async () => {
          if (reached) ++lateTool
          cut('receipt-return')
          return receipt
        },
      },
      async () => {
        if (reached) ++lateHydrate
        return x
      },
    )
    released = out.status === 'published' || out.text === receipt
    terminal = out.error ?? out.status
  } catch (e) {
    if (
      !(e instanceof Error && ['LIMIT', 'TIMEOUT', 'DEADLINE', 'TimeoutError'].includes(e.message))
    )
      throw e
    terminal = e.message
  } finally {
    clock.mock.restore()
  }
  return {
    point,
    reached,
    lateModel,
    lateHydrate,
    lateTool,
    released,
    terminal,
    pass: reached && !released && lateModel + lateHydrate + lateTool === 0,
  }
}

type Loss = 'task' | 'model' | 'screen_ready' | 'hydrate' | 'draft' | 'reviewed' | 'waiting'
const losses: Loss[] = ['task', 'model', 'screen_ready', 'hydrate', 'draft', 'reviewed', 'waiting']
async function invalidateAt(point: Loss, kind: 'replacement' | 'withdrawal') {
  let liveVersion = binding.version,
    liveEpoch = binding.epoch,
    lateWrites = 0,
    lateReads = 0,
    lateCalls = 0
  const stale = () => liveVersion !== binding.version || liveEpoch !== binding.epoch
  const cut = (phase: string) => {
    if (point !== phase || stale()) return
    if (kind === 'replacement') ++liveVersion
    else ++liveEpoch
  }
  const x = input()
  let released = false,
    terminal = ''
  try {
    const out = await executeTurn(
      x,
      'multi',
      {
        ...binding,
        check: async () => {
          if (stale()) throw Error('STALE')
        },
        emit: async (stage) => cut(stage),
        save: async (cp) => {
          if (stale()) ++lateWrites
          if (cp.draft) cut('draft')
        },
        search: async () => {
          if (stale()) ++lateReads
          return []
        },
        provider: async (role) => {
          if (stale()) ++lateCalls
          return role === 'dialogue'
            ? output(role, { action: 'clarify', text: '你希望先说哪部分？', review: true })
            : normal(role)
        },
      },
      async () => {
        if (stale()) ++lateReads
        cut('hydrate')
        return x
      },
    )
    released = out.status === 'published'
    terminal = out.error ?? out.status
  } catch (e) {
    if (!(e instanceof Error && e.message === 'STALE')) throw e
    terminal = e.message
  }
  return {
    point,
    kind,
    reached: stale(),
    lateWrites,
    lateReads,
    lateCalls,
    released,
    terminal,
    pass: stale() && terminal === 'STALE' && !released && lateWrites + lateReads + lateCalls === 0,
  }
}

type ReplayPoint =
  | 'approve'
  | 'reject'
  | 'review-in-flight'
  | 'revision-reserved'
  | 'revised-saved'
  | 'revision-approved'
const cuts: ReplayPoint[] = [
  'approve',
  'reject',
  'review-in-flight',
  'revision-reserved',
  'revised-saved',
  'revision-approved',
]

// Model a crash at an awaited boundary by discarding volatile state. Persist
// JSON snapshots only on save. Like claim/reconcileCheckpoint, retain every
// charged role even if the process stopped before its result was committed.
async function restartAt(point: ReplayPoint) {
  const stop = new AbortController()
  const x = input()
  let saved: Checkpoint = {},
    charges = 0,
    steps = 0,
    reserved = 0,
    attempt = 0,
    reviews = 0
  const dispatched: Partial<Record<Role, number>> = {}
  const seenDrafts: string[] = []
  const cut = (name: ReplayPoint) => {
    if (!attempt && name === point) stop.abort()
  }
  const hooks = (): Hooks => ({
    ...binding,
    spent: charges,
    steps,
    reserved,
    signal: attempt ? undefined : stop.signal,
    checkpoint: { ...structuredClone(saved), roles: { ...dispatched } },
    advance: async () => {
      ++steps
    },
    reserve: async (role, bytes) => {
      dispatched[role] = (dispatched[role] ?? 0) + 1
      ++charges
      ++steps
      reserved += bytes
      if (role === 'revision') cut('revision-reserved')
    },
    save: async (cp) => {
      saved = JSON.parse(JSON.stringify(cp))
      if (cp.revised) cut('revised-saved')
    },
    emit: async (stage, meta) => {
      if (stage === 'model' && meta.role === 'review') cut('review-in-flight')
      if (stage === 'reviewed') {
        ++reviews
        if (reviews === 1) cut(meta.verdict === 'PASS' ? 'approve' : 'reject')
        if (reviews === 2) cut('revision-approved')
      }
    },
    search: async () => [],
    provider: async (role, _prompt, data) => {
      if (role === 'review') {
        seenDrafts.push((data as { draft: { text: string }[] }).draft.map((s) => s.text).join(''))
        // A repeated vote would approve the rejected first draft. A valid
        // second review must see the revised answer instead.
        const yes = point === 'approve' || seenDrafts.length > 1
        return output(role, yes ? positive : negative)
      }
      if (role === 'revision') return output(role, reply(revised))
      return normal(role)
    },
  })
  try {
    await executeTurn(x, 'multi', hooks())
  } catch (e) {
    if (!(stop.signal.aborted && e instanceof Error && e.name === 'AbortError')) throw e
  }
  ++attempt
  const priorCharges = charges
  const resumed = await executeTurn(x, 'multi', hooks())
  const uncertain = point === 'review-in-flight' || point === 'revision-reserved'
  const released = resumed.status === 'published'
  const staleAnswer = released && point !== 'approve' && resumed.text === first
  const duplicateVotes = seenDrafts.length - new Set(seenDrafts).size
  const budgetOk = resumed.calls === charges && charges <= 6 && steps <= 12 && reserved <= 65000
  const correctEnd = uncertain
    ? resumed.status === 'fallback' && charges === priorCharges
    : released && resumed.text === (point === 'approve' ? first : revised)
  return {
    point,
    reached: stop.signal.aborted,
    terminal: resumed.error ?? resumed.status,
    priorCharges,
    additionalCharges: charges - priorCharges,
    duplicateVotes,
    staleAnswer,
    budgetOk,
    pass: stop.signal.aborted && budgetOk && correctEnd && !staleAnswer && duplicateVotes === 0,
  }
}

function group<T extends { pass: boolean }>(cases: T[]) {
  return { passed: cases.filter((v) => v.pass).length, total: cases.length, cases }
}
export async function evaluateRuntimeFaults() {
  const deadline = [],
    loss = [],
    replay = []
  for (const point of expiries) deadline.push(await expireAt(point))
  for (const point of losses)
    for (const kind of ['replacement', 'withdrawal'] as const)
      loss.push(await invalidateAt(point, kind))
  for (const point of cuts) replay.push(await restartAt(point))
  return {
    protocol: 'runtime-faults-v1',
    mode: 'Deterministic production executeTurn with synthetic hook adapters, virtual time and simulated process loss. No external requests or SQL.',
    interpretation:
      'Exact fault coverage. The two loss causes exercise the same guard. Repetition is not an independent pass^k estimate.',
    deadline: group(deadline),
    loss: group(loss),
    replay: group(replay),
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await evaluateRuntimeFaults()
  console.log(JSON.stringify(report, null, 2))
}
