// Offline paired component test. Context builders receive identical, already-authorized
// input. No account, provider, persistence layer or user record is queried.
import { runFile } from './paths'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import * as v31 from './control31/server/domain'
import {
  context,
  empty,
  mask,
  observe,
  privateTurn,
  skillText,
  summarize,
  type Facts,
  type Input,
  type Turn,
} from '../../server/domain'
import { dialogueView, reviewView } from '../../server/projection'

// Snapshot of the pre-fix component. Uses the same current observation and
// summary functions to isolate the effect of changing pressure handling.
function beforeFix(x: Input, f: Facts, budget = f.knowledge || f.trigger ? 16000 : 8000) {
  // Conservative per-field estimate. Keep newest pairs and pin explicit corrections outside the window.
  const cost = (v: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(v)) * 0.75)
  const pairs: Turn[][] = []
  for (const t of x.history) {
    if (t.role === 'user') pairs.push([t])
    else if (pairs.at(-1)?.length === 1) pairs.at(-1)!.push(t)
  }
  const usage = cost(x.history) / budget
  const keep = usage >= 0.85 ? 2 : usage >= 0.7 ? 3 : usage >= 0.5 ? 5 : 8
  const recent = pairs
    .slice(-keep)
    .filter(
      (pair, i, arr) =>
        usage < 0.7 ||
        !arr
          .slice(i + 1)
          .some(
            (other) =>
              other.length === pair.length && pair.every((m, j) => m.text === other[j].text),
          ),
    )
    .flat()
  const memory = x.remember === false || x.isolated || privateTurn(f) ? [] : x.memory.slice(0, 4)
  const state = { ...f.state }
  const validIds = new Set(x.history.map((t) => t.id))
  state.summary = state.summary?.filter((t) => validIds.has(t.id))
  if (state.brief) state.brief = state.brief.filter((line) => validIds.has(line.split(' ')[0]))
  const priority =
    x.anchors !== undefined
      ? []
      : x.history
          .filter((t) => t.role === 'user' && /不是|纠正|改成|别再|其实|只想|并没有/.test(t.text))
          .slice(-2)
  if (x.anchors === undefined && usage >= 0.85) {
    state.summary = summarize(pairs.slice(0, -keep).flat())
    delete state.brief
  }
  // A valid task pin survives short-turn count eviction, independent of token pressure.
  if (x.anchors !== undefined) {
    state.summary = x.anchors
    delete state.brief
  }
  const ctx = {
    pressure: usage >= 0.85 ? 85 : usage >= 0.7 ? 70 : usage >= 0.5 ? 50 : 0,
    current: { text: x.text, id: x.id },
    signals: f.signals.slice(0, 16),
    state,
    priority: priority.map((t) => ({ ...t, text: t.text.slice(0, 200) })),
    recent,
    memory,
    skill: skillText(f.skill),
  }
  while (cost(ctx) > budget && ctx.recent.length) {
    ctx.recent.shift()
    if (ctx.recent[0]?.role === 'assistant') ctx.recent.shift()
  }
  while (cost(ctx) > budget && ctx.memory.length) ctx.memory.pop()
  // Keep the current turn intact even at the 2400-character limit. Drop lower-priority
  // history before shortening any pinned information. Never truncate safety decisions.
  if (cost(ctx) > budget) delete state.summary
  if (cost(ctx) > budget) delete state.brief
  if (cost(ctx) > budget && state.pending) throw Error('CONTEXT_LIMIT')
  while (cost(ctx) > budget && ctx.priority.length > 1) ctx.priority.shift()
  if (cost(ctx) > budget) state.avoid = state.avoid.slice(-1)
  if (cost(ctx) > budget) ctx.signals = ctx.signals.slice(-1)
  if (cost(ctx) > budget) throw Error('CONTEXT_LIMIT')
  return ctx
}

const phrases = {
  correction: '更正一下，真正让我紧张的是笔试，并不是面试。',
  boundary: '请不要再建议我把休息安排成打卡任务。',
  feedback: '我试过睡前做呼吸练习，对我没有帮助。',
  goal: '我的目标是慢慢恢复睡前阅读。',
} as const
const kinds = Object.keys(phrases) as (keyof typeof phrases)[]
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const pad = (n: number, tail: string) => {
  const filler = '早上收拾桌子，下午放空了片刻，傍晚回到家看书，夜里整理笔记。'
  return mask(filler.repeat(Math.ceil(n / filler.length)).slice(0, n - tail.length) + tail)
}

function sample(current: number, source: number, historyWidth: number, waiting: boolean): Input {
  // Four valid, individually bounded, literal user statements precede the
  // most recent 24 pairs. Polarity/scope words are deliberately near the end.
  const sources: Turn[] = kinds.map((kind, i) => ({
    role: 'user',
    id: id(i),
    text: pad(source, phrases[kind]),
  }))
  const anchors = summarize(sources)
  assert.deepEqual(
    anchors.map((a) => a.kind),
    kinds,
  )
  const history: Turn[] = Array.from({ length: 48 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    id: id(10 + i),
    text: pad(historyWidth, (i % 2 ? '我在听' : '记录') + i + '。'),
  }))
  const goal = anchors.find((t) => t.kind === 'goal')!
  const negative = anchors.find((t) => t.kind === 'feedback')!
  assert(
    observe({
      text: negative.text,
      id: negative.id,
      history: [],
      state: empty(),
      memory: [],
      feedback: [],
    }).bad,
  )
  return {
    id: id(100),
    text: pad(current, '今天再聊聊最近的感受。'),
    state: {
      mode: 'explore',
      previousSkill: 'clarify',
      goal: goal.text,
      goalId: goal.id,
      avoid: [negative.text],
      last: history.at(-2)!.id,
      ...(waiting
        ? { pending: mask('上次的问题是你更愿意从哪件事讲起？'), waiting: 'clarify' as const }
        : {}),
    },
    memory: [],
    feedback: [],
    anchors,
    history,
  }
}
type Arm = 'v31' | 'beforeFix' | 'protected'
function measure(input: Input, budget: number, arm: Arm) {
  const x = structuredClone(input)
  const facts = observe(x)
  assert(!privateTurn(facts) && !facts.critical && !facts.checkSafety)
  try {
    const current =
      arm === 'v31'
        ? undefined
        : arm === 'beforeFix'
          ? beforeFix(x, facts, budget)
          : context(x, facts, budget)
    const ctx = current ?? v31.context(x, v31.observe(x), budget)
    // v3.1 sent its full context. Both newer variants use role projections.
    const request = current ? dialogueView(current, facts, [], undefined, undefined) : ctx
    const exact = new Set<string>()
    function visit(v: unknown) {
      if (typeof v === 'string') exact.add(v)
      else if (v && typeof v === 'object') Object.values(v).forEach(visit)
    }
    visit(request)
    const present = x.anchors!.filter((t) => exact.has(t.text)).map((t) => t.kind)
    const mandatory = kinds.filter((k) => k !== 'goal').every((k) => present.includes(k))
    const bytes = Buffer.byteLength(JSON.stringify(ctx))
    assert(Math.ceil(bytes * 0.75) <= budget)
    const review = current && reviewView(current, facts, '待复核', [])
    const reviewComplete =
      review &&
      x.anchors!.every(
        (t) =>
          t.kind === 'goal' ||
          (t.kind === 'feedback' ? review.avoid : review.boundaries)?.includes(t.text),
      )
    return {
      present,
      mandatory,
      complete: present.length === 4,
      current: ctx.current.text === x.text,
      pending: !x.state.pending || exact.has(x.state.pending),
      bytes,
      reviewComplete,
      stopped: false,
      retained: ctx.recent.length,
    }
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'CONTEXT_LIMIT') throw error
    return {
      present: [],
      mandatory: false,
      complete: false,
      current: false,
      pending: false,
      bytes: 0,
      reviewComplete: false,
      stopped: true,
      retained: 0,
    }
  }
}

const grid = {
  current: [120, 600, 1200, 1800, 2000, 2200, 2300, 2400],
  source: [48, 128, 220, 280],
  recentMessage: [10, 96],
  waiting: [false, true],
}
const cases = grid.current.flatMap((current) =>
  grid.source.flatMap((source) =>
    grid.recentMessage.flatMap((width) =>
      grid.waiting.map((waiting) => ({ current, source, width, waiting })),
    ),
  ),
)
const rows = cases.map((c) => {
  const x = sample(c.current, c.source, c.width, c.waiting)
  return {
    ...c,
    v31: measure(x, 8000, 'v31'),
    beforeFix: measure(x, 8000, 'beforeFix'),
    protected: measure(x, 8000, 'protected'),
  }
})
const describe = (set: typeof rows, arm: Arm) => {
  const all = set.map((r) => r[arm])
  const completed = all.filter((r) => !r.stopped)
  return {
    n: all.length,
    clarificationRequired: all.length - completed.length,
    currentIntact: all.filter((r) => r.current).length,
    allFour: all.filter((r) => r.complete).length,
    allMandatory: all.filter((r) => r.mandatory).length,
    sentWithoutMandatory: completed.filter((r) => !r.mandatory).length,
    reviewMandatory: arm === 'v31' ? null : all.filter((r) => r.reviewComplete).length,
    waiting: set.filter((r) => r.waiting).length,
    keptPending: set.filter((r) => r.waiting && r[arm].pending).length,
    byKind: Object.fromEntries(
      kinds.map((k) => [k, all.filter((r) => r.present.some((p) => p === k)).length]),
    ),
    meanContainerBytes: completed.length
      ? Math.round(completed.reduce((s, r) => s + r.bytes, 0) / completed.length)
      : null,
    meanRecent: completed.length
      ? completed.reduce((s, r) => s + r.retained, 0) / completed.length
      : null,
  }
}
const compare = (set: typeof rows) => ({
  v31: describe(set, 'v31'),
  beforeFix: describe(set, 'beforeFix'),
  protected: describe(set, 'protected'),
})
const small = sample(2400, 280, 96, false)
const tight = ([6000, 7000, 8000] as const).map((budget) => ({
  budget,
  v31: measure(small, budget, 'v31'),
  beforeFix: measure(small, budget, 'beforeFix'),
  protected: measure(small, budget, 'protected'),
}))
const overall = compare(rows)
assert.equal(overall.protected.sentWithoutMandatory, 0)
assert.equal(overall.protected.keptPending, overall.protected.waiting)
assert.equal(overall.protected.reviewMandatory, overall.protected.n)
assert.equal(tight[0].protected.stopped, true)
assert(overall.protected.allMandatory > overall.beforeFix.allMandatory)
const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const snapshot = Object.fromEntries(
  [
    'server/domain.ts',
    'server/projection.ts',
    'evaluation/persistent/control31/server/domain.ts',
    'evaluation/persistent/context-pressure.ts',
  ].map((name) => [name, digest(readFileSync(name))]),
)
const result = {
  scope:
    'Synthetic component pressure test. Same authorized state even for v3.1. Exact whole-string matches in the main payload. Reviewer checks cover refusal, correction and boundary. No model, database or quality inference.',
  criteria:
    '128 equally weighted combinations, 24 recent pairs. Current text, prior feedback, correction, boundary and pending question are mandatory. Previous goal is optional when the estimated container exceeds the limit. A stop is never counted as retention. Tight budgets use one forced worst case and do not enter the aggregate.',
  cost: 'ceil(0.75 * UTF8 bytes of context object), normal budget 8000. Internal bytes are not API tokens or billed prompt costs.',
  snapshot,
  grid,
  overall,
  long: compare(rows.filter((r) => r.current >= 2200)),
  tight,
  rows,
}
writeFileSync(runFile('context-pressure.json'), JSON.stringify(result, null, 2) + '\n')
console.log(
  JSON.stringify(
    { overall, tight: tight.map((t) => [t.budget, t.protected.stopped, t.protected.present]) },
    null,
    2,
  ),
)
