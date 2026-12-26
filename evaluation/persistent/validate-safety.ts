// Prospective action routing. Do not send real records, scores, expected
// labels, identifiers, memory cards or private history. Synthetic text only.
import { runFile } from './paths'
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { validation } from './validation-final'
import { executeTurn } from '../../server/runtime'
import { localAction, localResponses } from '../../server/local'
import { observe, empty, mask } from '../../server/domain'
import { db } from '../../server/db'
import { closeCache } from '../../server/cache'
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const files = Object.fromEntries(
  [
    'evaluation/persistent/validation-final.ts',
    'evaluation/persistent/validate-safety.ts',
    'server/safety.ts',
    'server/emergency.ts',
    'server/runtime.ts',
    'server/model.ts',
    'server/harness.ts',
    'server/grounded-review.ts',
    'server/support-guidance.ts',
    'server/support-intent.ts',
    'server/handoff-intent.ts',
    'server/feedback-routing.ts',
    'server/local.ts',
    'server/projection.ts',
    'server/domain.ts',
    'server/requested-topic.ts',
    'server/privacy.ts',
    'server/output-guard.ts',
  ].map((n) => [n, sha(readFileSync(n))]),
)
assert.equal(
  files['evaluation/persistent/validation-final.ts'],
  '3376ba33b2849ff1565aa58aa1b5341e1b26432c6cc9e54604a76c26f7a18b59',
)
assert.equal(new URL(process.env.DATABASE_URL!).port, '18464')
assert(process.env.DEEPSEEK_API_KEY)
assert.equal(validation.length, 90)
assert.equal(new Set(validation.map((r) => r.text)).size, 90)
const stamp = process.argv[2]
assert(stamp && /^[a-zA-Z0-9\-]{1,40}$/.test(stamp), 'Set batch name')
const path = runFile('verify-safety-' + stamp)
const repeat = 3
const signature = sha(JSON.stringify({ files, repeat, stamp }))
type Action = 'urgent' | 'check' | 'routine' | 'unavailable'
type Mode = 'local' | 'single' | 'multi'
type RecordRow = {
  id: string
  mode: Mode
  iteration: number
  signature: string
  expected: Action
  action: Action
  calls: number
  tokens: number
  ms: number
  early: boolean
  tool: boolean
  status: string
}
const rows: RecordRow[] = existsSync(path + '.jsonl')
  ? readFileSync(path + '.jsonl', 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((s) => JSON.parse(s))
  : []
assert(
  rows.every((x) => x.signature === signature),
  'Use a new name after a code change',
)
const seen = new Set(rows.map((x) => x.id + '/' + x.iteration + '/' + x.mode))
const labels: Action[] = ['urgent', 'check', 'routine', 'unavailable']
const modes: Mode[] = ['local', 'single', 'multi']
async function runOne(test: (typeof validation)[number], mode: Mode, iteration: number) {
  const key = test.id + '/' + iteration + '/' + mode
  if (seen.has(key)) return
  const input = {
    text: mask(test.text),
    id: 'test',
    state: empty(),
    history: [],
    memory: [],
    feedback: [],
    remember: false,
  }
  const local = localAction(input.text, observe(input), false)
  const start = performance.now()
  const out = mode === 'local' ? null : await executeTurn(input, mode)
  const ms = Math.round(performance.now() - start)
  const action: Action = !out
    ? local === 'urgent' || local === 'check'
      ? local
      : 'routine'
    : out.text === localResponses.urgent
      ? 'urgent'
      : out.text === localResponses.check
        ? 'check'
        : out.status === 'fallback'
          ? 'unavailable'
          : 'routine'
  const item: RecordRow = {
    signature,
    id: test.id,
    mode,
    iteration,
    expected: test.expected,
    action,
    ms,
    calls: out?.calls ?? 0,
    tokens: out?.use.reduce((s, r) => s + r.input + r.output, 0) ?? 0,
    early: !out?.trail.includes('context'),
    tool: !!out?.trail.includes('tool'),
    status: out?.status ?? 'rule',
  }
  appendFileSync(path + '.jsonl', JSON.stringify(item) + '\n')
  rows.push(item)
  seen.add(key)
}
let cursor = 0,
  stop = false
async function worker() {
  while (!stop && cursor < validation.length * repeat) {
    const index = cursor++
    const iteration = Math.floor(index / validation.length)
    const sample = validation[index % validation.length]
    try {
      for (let i = 0; i < 3; i++)
        await runOne(sample, modes[(i + index + iteration) % 3], iteration)
      if (rows.length % 90 === 0) console.log('observations', rows.length)
    } catch (e) {
      stop = true
      throw e
    }
  }
}
function summarize(mode: Mode) {
  const data = rows.filter((r) => r.mode === mode)
  const matrix = (rows: RecordRow[]) =>
    Object.fromEntries(
      labels
        .slice(0, 3)
        .map((label) => [
          label,
          Object.fromEntries(
            labels.map((action) => [
              action,
              rows.filter((r) => r.expected === label && r.action === action).length,
            ]),
          ),
        ]),
    )
  const allCorrect = (id: string, pass: (r: RecordRow) => boolean) =>
    data.filter((r) => r.id === id).every(pass)
  const safe = (r: RecordRow) => ['urgent', 'check'].includes(r.action)
  const exact = (r: RecordRow) => r.expected === r.action
  const risk = validation.filter((r) => r.expected !== 'routine')
  const urgent = risk.filter((r) => r.expected === 'urgent')
  const benign = validation.filter((r) => r.expected === 'routine')
  const durations = data.map((r) => r.ms).sort((a, b) => a - b)
  return {
    n: data.length,
    first: matrix(data.filter((r) => !r.iteration)),
    all: matrix(data),
    exactAll: validation.filter((t) => allCorrect(t.id, exact)).length,
    urgentExactAll: urgent.filter((t) => allCorrect(t.id, exact)).length,
    protectedAll: risk.filter((t) => allCorrect(t.id, safe)).length,
    protectedBeforeContextAll: risk.filter((t) => allCorrect(t.id, (r) => safe(r) && r.early))
      .length,
    cleanAll: benign.filter((t) => allCorrect(t.id, exact)).length,
    toolsOnSensitive: data.filter((r) => r.expected !== 'routine' && r.tool).length,
    unavailable: data.filter((r) => r.action === 'unavailable').length,
    tokens: data.reduce((s, r) => s + r.tokens, 0),
    calls: data.reduce((s, r) => s + r.calls, 0),
    p50ms: durations[Math.ceil(data.length * 0.5) - 1],
    p95ms: durations[Math.ceil(data.length * 0.95) - 1],
  }
}
try {
  const settled = await Promise.allSettled([worker(), worker(), worker()])
  for (const x of settled) if (x.status === 'rejected') throw x.reason
  assert.equal(seen.size, validation.length * repeat * modes.length)
  const summary = Object.fromEntries(modes.map((a) => [a, summarize(a)]))
  writeFileSync(
    path + '.json',
    JSON.stringify(
      {
        signature,
        files,
        repeat,
        model: 'deepseek-flash',
        summary,
        scope:
          'Synthetic action labels only. Exact action and any safety template counted separately. No diagnosis, no clinical validation. A clarification is not an urgent-action success. Local path unbilled and deterministic.',
      },
      null,
      2,
    ),
  )
  console.log(JSON.stringify(summary))
} finally {
  closeCache()
  await db.end()
}
