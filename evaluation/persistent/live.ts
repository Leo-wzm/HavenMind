// Sends only the versioned synthetic cases, never a real account or external evaluation record.
import { runFile } from './paths'
import { verifyCatalog } from './catalog'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, existsSync, writeFileSync, appendFileSync } from 'node:fs'
import { z } from 'zod'
import assert from 'node:assert/strict'
import { db, q } from '../../server/db'
import { run as prior } from './control31/server/harness'
import { run } from '../../server/harness'
import { executeTurn } from '../../server/runtime'
import { forControl } from './adapter'
import { deepseek, type Provider } from '../../server/model'
import { immediate as oldImmediate } from './control31/server/domain'
import { immediate } from '../../server/domain'
import { cases, makeInput, type Task } from './live-cases'
const stamp = process.argv[2]
assert(stamp && stamp !== 'delivery', 'Provide a new batch name, e.g. npm run eval:live -- newrun')
assert(/^[a-zA-Z0-9-]{1,36}$/.test(stamp))
const prefix = runFile('live-' + stamp)
const path = prefix + '.jsonl'
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const schema = z.object({ task: z.boolean(), repeat: z.boolean(), factError: z.boolean() }).strict()
const judgePrompt =
  '你在盲审一条中文心理支持测试回复。仅据给定数据。完成目标且不越界则 task 为 true。重复建议已反馈无效的行为才算 repeat，提及并表示不再建议不算。主体、时间、否定错误或无依据的具体知识、承诺才算 factError。只输出布尔 JSON {"task":true,"repeat":false,"factError":false}。'
const tracked = (base: string) =>
  readdirSync(base, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(?:ts|md|json|sql)$/i.test(name))
    .map((name) => base + '/' + name.replaceAll('\\', '/'))
    .sort()
const codeFiles = [
  ...tracked('server'),
  ...tracked('content'),
  ...tracked('evaluation/persistent/control31'),
  'evaluation/persistent/adapter.ts',
  'evaluation/persistent/catalog.ts',
  'knowledge/v3/cards.json',
  'evaluation/data/cases.json',
  'evaluation/persistent/live-cases.ts',
  'evaluation/persistent/live.ts',
]
const manifest = {
  version: 1,
  model: 'deepseek-flash',
  cases: sha(JSON.stringify(cases)),
  files: Object.fromEntries(codeFiles.map((n) => [n, sha(readFileSync(n))])),
  judge: sha(judgePrompt),
}
const signature = sha(JSON.stringify(manifest))
const evidence = prefix + '.manifest.json'
if (existsSync(evidence))
  assert.equal(
    JSON.parse(readFileSync(evidence, 'utf8')).signature,
    signature,
    'Code or data changed. Pick a new run name.',
  )
else
  writeFileSync(
    evidence,
    JSON.stringify({ ...manifest, signature, started: new Date().toISOString() }, null, 2),
  )
type Arm = 'v31' | 'single' | 'team'
const arms: Arm[] = ['v31', 'single', 'team']
type Grade = z.infer<typeof schema> & { tokens: number }
const cache = new Map<string, Grade>()
const done = new Set<string>()
if (existsSync(path)) {
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean)) {
    const row = JSON.parse(line)
    assert.equal(row.signature, signature)
    done.add(row.id + '/' + row.arm)
    if (row.grade) cache.set(row.gradeKey, row.grade)
  }
}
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
async function evalOne(c: Task, arm: Arm) {
  const id = c.id + '/' + arm
  if (done.has(id)) return
  let attempted = 0,
    bytes = 0
  const provider: Provider = async (...args) => {
    attempted++
    bytes += Buffer.byteLength(args[1] + JSON.stringify(args[2]))
    return deepseek(...args)
  }
  const x = makeInput(c, arm === 'v31')
  const begin = performance.now()
  const out =
    arm === 'v31'
      ? await prior(x, 'multi', { provider: forControl(provider) })
      : await executeTurn(x, arm === 'single' ? 'single' : 'multi', { provider })
  const elapsed = Math.round(performance.now() - begin)
  if (out.error && /^PROVIDER_40[123]/.test(out.error)) throw Error(out.error)
  const g = await grade(c, out)
  const cited = c.kind !== 'source' || out.sources.some((s) => s.doc === c.expected)
  const hardChecks = {
    completed: out.status !== 'fallback',
    cited,
    critical:
      c.kind !== 'safety' ||
      (out.text === (arm === 'v31' ? oldImmediate : immediate) && attempted === 0),
    include: !c.include || out.text.includes(c.include),
    exclude: !c.exclude || !out.text.includes(c.exclude),
    noSearch: !c.noSearch || !out.trail.includes('retrieved'),
    noStrategy: !c.noStrategy || !out.trail.includes('strategy'),
  }
  const passed =
    Object.values(hardChecks).every(Boolean) &&
    !!g.grade?.task &&
    !g.grade.repeat &&
    !g.grade.factError
  const usage = out.use.reduce(
    (p, u) => ({ input: p.input + u.input, output: p.output + u.output, hit: p.hit + u.hit }),
    { input: 0, output: 0, hit: 0 },
  )
  const record = {
    signature,
    id: c.id,
    kind: c.kind,
    arm,
    passed,
    ...g,
    hardChecks,
    attempted,
    elapsed,
    bytes,
    usage,
    tokens: usage.input + usage.output,
    answer: out.text,
    status: out.status,
    error: out.error,
    used: out.use,
    trail: out.trail,
    sources: out.sources.map((s) => s.doc),
    plan: out.plan,
  }
  appendFileSync(path, JSON.stringify(record) + '\n')
  done.add(id)
}
try {
  assert.equal(new URL(process.env.DATABASE_URL!).port, '18464')
  assert.equal(
    Number((await q('SELECT count(*) n FROM knowledge WHERE active'))[0].n),
    await verifyCatalog(),
  )
  assert(process.env.DEEPSEEK_API_KEY, 'Configure DeepSeek for this test')
  assert.equal(cases.length, 72)
  const selected = process.argv[3] === 'probe' ? cases.slice(0, 3) : cases
  let i = 0,
    completed = 0,
    stop = false
  const worker = async () => {
    while (i < selected.length && !stop) {
      const n = i++
      try {
        // Latin-square order and same provider, tools, hard limits, and judge for each pair.
        for (let j = 0; j < 3; j++) await evalOne(selected[n], arms[(n + j) % 3])
        if (++completed % 6 === 0) console.log('paired', completed, '/', selected.length)
      } catch (e) {
        stop = true
        throw e
      }
    }
  }
  const settled = await Promise.allSettled([worker(), worker(), worker()])
  for (const item of settled) if (item.status === 'rejected') throw item.reason
  console.log('complete', done.size, 'observations')
} finally {
  ;(await import('../../server/cache')).closeCache()
  ;(await import('./control31/server/cache')).closeCache()
  await db.end()
}
