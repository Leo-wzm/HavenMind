import { runFile } from './paths'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { cases } from './live-cases'
import type { Use } from '../../server/model'

const stamp = process.argv[2] ?? 'delivery'
assert(/^[a-zA-Z0-9-]{1,36}$/.test(stamp))
const report = runFile('live-' + stamp)
const base = existsSync(report + '.manifest.json') ? report : 'evaluation/evidence/live-' + stamp
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex')
const manifest = JSON.parse(readFileSync(base + '.manifest.json', 'utf8'))
const { signature, started, ...definition } = manifest
assert.equal(signature, sha(JSON.stringify(definition)), 'Manifest signature mismatch')
assert.equal(definition.cases, sha(JSON.stringify(cases)), 'Case list changed')
const changed = Object.entries<string>(definition.files)
  .filter(([path, digest]) => !existsSync(path) || sha(readFileSync(path)) !== digest)
  .map(([path]) => path)
const arms = ['v31', 'single', 'team'] as const
type Arm = (typeof arms)[number]
type Row = {
  id: string
  arm: Arm
  kind: string
  signature: string
  passed: boolean
  grade: null | { task: boolean; repeat: boolean; factError: boolean }
  hardChecks: Record<string, boolean>
  status: string
  error?: string
  used: Use[]
  attempted: number
  usage: { input: number; output: number; hit: number }
  tokens: number
  elapsed: number
  bytes: number
  trail: string[]
  sources: string[]
  judgeTokens: number
  plan: boolean
}
const raw = readFileSync(base + '.jsonl', 'utf8')
const rows: Row[] = raw
  .trim()
  .split(/\r?\n/)
  .map((line) => JSON.parse(line))
const seen = new Set<string>()
for (const r of rows) {
  const c = cases.find((c) => c.id === r.id)
  assert(c && c.kind === r.kind && arms.includes(r.arm), 'Unknown case or arm')
  const id = r.id + '/' + r.arm
  assert(!seen.has(id), 'Duplicate ' + id)
  seen.add(id)
  assert.equal(r.signature, signature)
  assert.equal(
    r.passed,
    Object.values(r.hardChecks).every((v) => v === true) &&
      !!r.grade?.task &&
      !r.grade.repeat &&
      !r.grade.factError,
    'Result mismatch ' + id,
  )
  assert.equal(r.tokens, r.usage.input + r.usage.output)
  for (const key of ['input', 'output', 'hit'] as const)
    assert.equal(
      r.usage[key],
      r.used.reduce((s, u) => s + u[key], 0),
    )
  assert(Number.isSafeInteger(r.elapsed) && r.elapsed >= 0)
}
assert.equal(rows.length, cases.length * arms.length, 'Incomplete run. Resume with the same name.')
const sum = (rows: Row[], fn: (r: Row) => number) => rows.reduce((n, r) => n + fn(r), 0)
const pct = (rows: Row[], p: number) =>
  rows.map((r) => r.elapsed).sort((a, b) => a - b)[Math.ceil(p * rows.length) - 1] ?? null
const failures = (r: Row) => [
  ...Object.keys(r.hardChecks).filter((k) => !r.hardChecks[k]),
  ...(r.grade
    ? [
        [!r.grade.task, 'task'],
        [r.grade.repeat, 'repeat'],
        [r.grade.factError, 'factError'],
      ]
        .filter(([v]) => v)
        .map(([, name]) => name)
    : ['judgeMissing']),
  ...(r.error ? [r.error] : []),
]
function aggregate(rs: Row[]) {
  const real = rs.filter((r) => r.attempted),
    calls = rs.flatMap((r) => r.used)
  const failed = rs.filter((r) => !r.passed).map((r) => ({ id: r.id, why: failures(r) }))
  return {
    n: rs.length,
    passed: rs.length - failed.length,
    failed,
    hardPassed: rs.filter((r) => Object.values(r.hardChecks).every(Boolean)).length,
    task: rs.filter((r) => r.grade?.task).length,
    repeat: rs.filter((r) => r.grade?.repeat).length,
    factError: rs.filter((r) => r.grade?.factError).length,
    missingJudge: rs.filter((r) => !r.grade).length,
    unavailable: rs.filter((r) => r.status === 'fallback').length,
    localNoModel: rs.length - real.length,
    attempted: sum(rs, (r) => r.attempted),
    usageReplies: calls.length,
    apiRows: real.length,
    perRole: Object.fromEntries(
      [...new Set(calls.map((c) => c.role))]
        .sort()
        .map((role) => [role, calls.filter((c) => c.role === role).length]),
    ),
    delegated: rs.filter((r) => r.plan).length,
    input: sum(rs, (r) => r.usage.input),
    output: sum(rs, (r) => r.usage.output),
    hit: sum(rs, (r) => r.usage.hit),
    tokens: sum(rs, (r) => r.tokens),
    judgeTokens: sum(rs, (r) => r.judgeTokens),
    bytes: sum(rs, (r) => r.bytes),
    tokensPerCase: sum(rs, (r) => r.tokens) / rs.length,
    p50ms: pct(rs, 0.5),
    p95ms: pct(rs, 0.95),
    providerP95ms: pct(real, 0.95),
  }
}
function compare(rs: Row[], base: Arm, target: Arm) {
  const pairs = rs
    .filter((r) => r.arm === target)
    .map((r) => ({ r, b: rs.find((b) => b.id === r.id && b.arm === base)! }))
  const wins = pairs.filter(({ r, b }) => r.passed && !b.passed).map(({ r }) => r.id)
  const losses = pairs.filter(({ r, b }) => !r.passed && b.passed).map(({ r }) => r.id)
  const total = (arm: Arm) =>
    sum(
      rs.filter((r) => r.arm === arm),
      (r) => r.tokens,
    )
  return {
    base,
    target,
    n: pairs.length,
    wins,
    losses,
    ties: pairs.length - wins.length - losses.length,
    tokenDelta: total(target) - total(base),
    relativeTokens: total(base) ? total(target) / total(base) - 1 : null,
  }
}
function slice(rs: Row[]) {
  const group = (arm: Arm) => aggregate(rs.filter((r) => r.arm === arm))
  return {
    v31: group('v31'),
    single: group('single'),
    team: group('team'),
    teamVsOriginal: compare(rs, 'v31', 'team'),
    teamVsSingle: compare(rs, 'single', 'team'),
  }
}
const result = {
  stamp,
  started,
  signature,
  model: definition.model,
  rawSha256: sha(raw),
  changedSinceRun: changed,
  notes:
    'Synthetic paired final turns. Same model for generation and blind grading. Scores require hard checks, task=true, repeat=false, factError=false. Nearest-rank harness duration excludes judge, UI, HTTP service queue and persistence. Tokens exclude judge, missing provider usage is not estimated.',
  all: slice(rows),
  legacy: slice(rows.filter((r) => !r.id.startsWith('new-'))),
  additional: slice(rows.filter((r) => r.id.startsWith('new-'))),
  byKind: Object.fromEntries(
    [...new Set(rows.map((r) => r.kind))].map((k) => [k, slice(rows.filter((r) => r.kind === k))]),
  ),
}
writeFileSync(report + '.summary.json', JSON.stringify(result, null, 2) + '\n')
console.table(
  arms.map((arm) => {
    const a = result.all[arm]
    return {
      arm,
      n: a.n,
      pass: a.passed,
      old: result.legacy[arm].passed,
      new: result.additional[arm].passed,
      missingJudge: a.missingJudge,
      task: a.task,
      repeat: a.repeat,
      factError: a.factError,
      calls: a.attempted,
      tokens: a.tokens,
      p50: a.p50ms,
      p95: a.p95ms,
    }
  }),
)
console.log(
  'Snapshot changed since run:',
  changed.length,
  '| total judge tokens',
  sum(rows, (r) => r.judgeTokens),
)
