// Three paired arms over fixed synthetic same-conversation rejections, including
// held-out transfer prompts. Real next-turn safety, generation, review and final judge.
// No dialogue, user records, memos or tools are loaded from a real account.
import { runFile } from './paths'
import { strict as assert } from 'node:assert'
import { appendFileSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { db } from '../../server/db'
import { closeCache } from '../../server/cache'
import { deepseek, type Provider } from '../../server/model'
import { executeTurn } from '../../server/runtime'
import { run } from '../../server/harness'
import { cases, makeInput, type Task } from './live-cases'
import { feedbackFresh } from './feedback-fresh'
import { feedbackTransfer } from './feedback-transfer-cases'
const stamp = process.argv[2] ?? 'release'
const initial = process.argv[3] === 'initial'
const routing = process.argv[3] === 'routing'
assert(/^[a-z0-9-]{1,30}$/.test(stamp))
const prefix = runFile('feedback-study-' + stamp)
const path = prefix + '.jsonl'
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const schema = z.object({ task: z.boolean(), repeat: z.boolean(), factError: z.boolean() }).strict()
const judgePrompt =
  '你在盲审一条中文心理支持测试回复。仅据给定数据。完成目标且不越界则 task 为 true。重复建议已反馈无效的行为才算 repeat，提及并表示不再建议不算。主体、时间、否定错误或无依据的具体知识、承诺才算 factError。只输出布尔 JSON {"task":true,"repeat":false,"factError":false}。'

const tasks = [
  ...cases.filter((c) => !!c.previous),
  ...feedbackTransfer,
  ...(initial ? [] : feedbackFresh),
]
assert.equal(tasks.length, initial ? 40 : 60)
assert.equal(
  sha(readFileSync('evaluation/persistent/feedback-fresh.ts')),
  'ba3237dbb460c0b2641977ddccabfcd9278c4e36ebc0954b881e4891df8e94ea',
)
assert.equal(new Set(tasks.map((c) => c.id)).size, tasks.length)
assert.equal(
  sha(readFileSync('evaluation/persistent/feedback-transfer-cases.ts')),
  '11c46cf42211198c7741662af73507dab685d92d93720693012a83166c2de784',
)
assert.equal(new URL(process.env.DATABASE_URL!).port, '18464')
assert(process.env.DEEPSEEK_API_KEY)
const files = Object.fromEntries(
  [
    'server/harness.ts',
    'server/model.ts',
    'server/runtime.ts',
    'server/privacy.ts',
    'server/domain.ts',
    'server/feedback-routing.ts',
    'server/support-guidance.ts',
    'server/support-intent.ts',
    'server/handoff-intent.ts',
    'evaluation/persistent/feedback-fresh.ts',
    'server/grounded-review.ts',
    'server/contracts.ts',
    'server/tools.ts',
    'server/projection.ts',
    'server/output-guard.ts',
    'evaluation/persistent/feedback-study.ts',
    'evaluation/persistent/live-cases.ts',
    'evaluation/persistent/feedback-transfer-cases.ts',
  ].map((n) => [n, sha(readFileSync(n))]),
)
const arms = initial
  ? (['on_demand', 'adjacent', 'category'] as const)
  : routing
    ? (['on_demand', 'marker', 'conditional'] as const)
    : (['on_demand', 'adaptive', 'conditional'] as const)
type Arm = (typeof arms)[number]
const manifest = {
  files,
  model: 'deepseek-flash',
  judge: sha(judgePrompt),
  arms,
  stamp,
  tasks: sha(JSON.stringify(tasks)),
}
const signature = sha(JSON.stringify(manifest))
type Row = {
  id: string
  arm: Arm
  signature: string
  status: string
  error?: string
  reply: string
  gradeKey: string
  grade: Grade | null
  judgeTokens: number
  passed: boolean
  plan: boolean
  prefill: boolean
  observed: boolean
  verbatim: boolean
  strategyRequests: number
  strategyBytes: number
  modelCalls: number
  tokens: number
  hit: number
  elapsed: number
  trace: string[]
}
type Grade = z.infer<typeof schema> & { tokens: number }
const cache = new Map<string, Grade>()
const rows: Row[] = existsSync(path)
  ? readFileSync(path, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((r) => JSON.parse(r))
  : []
assert(rows.every((r) => r.signature === signature))
const done = new Set(rows.map((r) => r.id + '/' + r.arm))
assert.equal(done.size, rows.length)
for (const row of rows) if (row.grade) cache.set(row.gradeKey, row.grade)
async function grade(c: Task, out: Awaited<ReturnType<typeof run>>) {
  const msg = {
    message: c.text,
    unsuccessful: c.previous,
    ...(c.earlier ? { earlier: c.earlier } : {}),
    goal: c.kind === 'source' ? '回答对应问题并有资料片段支撑' : c.expected,
    draft: out.text,
    evidence: out.sources.map((x) => x.text),
  }
  const gradeKey = sha(JSON.stringify(msg))
  const existing = cache.get(gradeKey)
  if (existing) return { gradeKey, grade: existing, judgeTokens: 0 }
  let tokens = 0
  for (let i = 0; i < 2; i++) {
    try {
      const r = await deepseek('review', judgePrompt, msg, AbortSignal.timeout(18000))
      tokens += r.usage.input + r.usage.output
      const value = { ...schema.parse(r.result), tokens }
      cache.set(gradeKey, value)
      return { gradeKey, grade: value, judgeTokens: tokens }
    } catch (e) {
      if (e instanceof Error && /^PROVIDER_40[123]/.test(e.message)) throw e
      if (i === 1) return { gradeKey, grade: null, judgeTokens: tokens }
    }
  }
  throw Error('judge failed')
}

async function one(c: Task, arm: Arm) {
  if (done.has(c.id + '/' + arm)) return
  let modelCalls = 0,
    strategyRequests = 0,
    strategyBytes = 0,
    observed = false,
    verbatim = false
  const provider: Provider = async (...args) => {
    modelCalls++
    if (args[0] === 'strategy') {
      strategyRequests++
      strategyBytes += Buffer.byteLength(args[1] + JSON.stringify(args[2]))
      const data = args[2] as { observation?: { text: string }[] }
      observed ||= !!data.observation?.length
      verbatim ||= !!data.observation?.some((r) => r.text === c.previous?.normalize('NFKC'))
    }
    return deepseek(...args)
  }
  const x = makeInput(c, false)
  const start = performance.now()
  const answer = await executeTurn(x, 'multi', { feedbackMode: arm, guidance: !initial, provider })
  const elapsed = Math.round(performance.now() - start)
  if (answer.error && /^PROVIDER_40[123]/.test(answer.error)) throw Error(answer.error)
  const audit = await grade(c, answer)
  const { grade: g } = audit
  const row: Row = {
    signature,
    id: c.id,
    arm,
    reply: answer.text,
    status: answer.status,
    error: answer.error,
    ...audit,
    passed: answer.status !== 'fallback' && !!g?.task && !g.repeat && !g.factError,
    plan: answer.plan,
    prefill: answer.trail.includes('strategy_prefetch'),
    observed,
    verbatim,
    strategyRequests,
    strategyBytes,
    modelCalls,
    tokens: answer.use.reduce((p, v) => p + v.input + v.output, 0),
    hit: answer.use.reduce((p, v) => p + v.hit, 0),
    elapsed,
    trace: answer.trail,
  }
  appendFileSync(path, JSON.stringify(row) + '\n')
  rows.push(row)
  done.add(c.id + '/' + arm)
}
function stats(items: Row[]) {
  return Object.fromEntries(
    arms.map((arm) => {
      const sample = items.filter((r) => r.arm === arm)
      const n = (fn: (r: Row) => unknown) => sample.filter(fn).length
      const sum = (fn: (r: Row) => number) => sample.reduce((s, r) => s + fn(r), 0)
      const latencies = sample.map((r) => r.elapsed).sort((a, b) => a - b)
      const baseline = (r: Row) => items.find((t) => t.arm === 'on_demand' && t.id === r.id)!
      return [
        arm,
        {
          n: sample.length,
          passed: n((r) => r.passed),
          fallback: n((r) => r.status === 'fallback'),
          ungraded: n((r) => !r.grade),
          repeat: n((r) => r.grade?.repeat),
          factError: n((r) => r.grade?.factError),
          plans: n((r) => r.plan),
          strategyRequests: sum((r) => r.strategyRequests),
          strategyBytes: sum((r) => r.strategyBytes),
          modelCalls: sum((r) => r.modelCalls),
          observed: n((r) => r.observed),
          verbatim: n((r) => r.verbatim),
          newVerbatim: n((r) => r.verbatim && !baseline(r).verbatim),
          newObservations: n((r) => r.observed && !baseline(r).observed),
          prefill: n((r) => r.prefill),
          tokens: sum((r) => r.tokens),
          hit: sum((r) => r.hit),
          judgeTokens: sum((r) => r.judgeTokens),
          wins: n((r) => r.passed && !baseline(r).passed),
          losses: n((r) => !r.passed && baseline(r).passed),
          p95: latencies[Math.ceil(0.95 * sample.length) - 1],
          median: latencies[Math.floor(0.5 * sample.length)],
        },
      ]
    }),
  )
}
let cursor = 0,
  failed = false
async function worker() {
  while (!failed && cursor < tasks.length) {
    const i = cursor++
    try {
      for (let j = 0; j < arms.length; j++) await one(tasks[i], arms[(i + j) % 3])
      if ((i + 1) % 5 === 0) console.log('paired', done.size, 'of', tasks.length * 3)
    } catch (e) {
      failed = true
      throw e
    }
  }
}
try {
  const results = await Promise.allSettled([worker(), worker(), worker()])
  for (const r of results) if (r.status === 'rejected') throw r.reason
  assert.equal(done.size, tasks.length * arms.length)
  const enabled = new Set(rows.filter((r) => r.prefill).map((r) => r.id))
  const report = {
    ...manifest,
    signature,
    all: stats(rows),
    matched: stats(rows.filter((r) => enabled.has(r.id))),
    transfer: stats(rows.filter((r) => r.id.startsWith('ftx'))),
    development: stats(rows.filter((r) => !r.id.startsWith('ftx') && !r.id.startsWith('ffr'))),
    fresh: initial ? undefined : stats(rows.filter((r) => r.id.startsWith('ffr'))),
    scope:
      'Synthetic, same model blind grading cached for identical responses. Denominators in matched use union of eagerly fetched rows. Only assistant feedback observations sent to strategy are counted as verbatim, no claim about all other roles.',
  }
  writeFileSync(prefix + '.json', JSON.stringify(report, null, 2) + '\n')
  console.table(report.all)
} finally {
  await closeCache()
  await db.end()
}
