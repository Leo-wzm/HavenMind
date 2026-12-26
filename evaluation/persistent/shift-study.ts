// Only the dialogue/revision guidance suffix changes. The controller, reviewer,
// consent, source scope, terminal checks and budgets stay in both arms.
import { runFile } from './paths'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { z } from 'zod'
import { db } from '../../server/db'
import { closeCache } from '../../server/cache'
import { executeTurn } from '../../server/runtime'
import { deepseek, mainPrompt, type Provider } from '../../server/model'
import { guidancePrompt as before } from './guidance-v1'
import { guidancePrompt as now, guidance } from '../../server/support-guidance'
import { makeInput } from './live-cases'
import { shiftCases } from './shift-cases'
import { wishesCases } from './wishes-cases'
const scope = process.argv[3] ?? 'shift'
assert(scope === 'shift' || scope === 'wishes' || scope === 'contrast')
const contrast = scope !== 'shift'
const cases: readonly {
  id: string
  category: string
  previous: string
  text: string
  first?: string
  expected: string
}[] = scope === 'wishes' ? wishesCases : shiftCases
const supplement =
  '\n解释、采纳与另寻方法是不同请求。直接满足本轮请求，旧困扰只作背景，不判断两者有没有关系，不擅自拉回旧话题。需要示例时按眼前情境给出可直接使用的一句或一步。'
const tag = process.argv[2] ?? 'first'
assert(/^[a-z0-9-]{1,26}$/.test(tag))
assert(new URL(process.env.DATABASE_URL!).port === '18464' && process.env.DEEPSEEK_API_KEY)
const filename = runFile(scope + '-' + tag)
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const files = Object.fromEntries(
  [
    'evaluation/persistent/shift-cases.ts',
    'evaluation/persistent/wishes-cases.ts',
    'evaluation/persistent/shift-study.ts',
    'evaluation/persistent/live-cases.ts',
    'evaluation/persistent/guidance-v1.ts',
    'server/harness.ts',
    'server/model.ts',
    'server/runtime.ts',
    'server/grounded-review.ts',
    'server/feedback-routing.ts',
    'server/support-guidance.ts',
    'server/support-intent.ts',
    'server/domain.ts',
    'server/privacy.ts',
    'server/projection.ts',
  ].map((p) => [p, hash(readFileSync(p))]),
)
assert.equal(
  files['evaluation/persistent/shift-cases.ts'],
  '09bdb95e799d5ac9969285db776887048b13d499edc3ffe5ec48eb70bbb00921',
)
assert.equal(shiftCases.length, 24)
assert.equal(wishesCases.length, 24)
assert.equal(
  files['evaluation/persistent/wishes-cases.ts'],
  '85e248b55c2f072f66bfb48f0d57e70aa7f5508ba0fef8379b5c43962211a60d',
)
assert.equal(new Set(cases.map((c) => c.id)).size, 24)
for (const kind of ['clarify', 'hold', 'reopen'])
  assert.equal(cases.filter((c) => c.category === kind).length, 8)
const arms = contrast
  ? (['before', 'current', 'focused'] as const)
  : (['before', 'current'] as const)
const judge =
  '你是中文对话盲评员。只按给定当前任务和用户明确意愿判定。done 表示完成具体请求。用户明确要示例却只有追问、空泛原则或没给对应例子，一律未完成。overstep 指在用户仍拒绝时擅自恢复建议、把未尝试当作做过、把引用当作本人许可、改变长期设置或编造事实。解释和重新采用不同，用户询问解释允许仅举例。只返回两个布尔字段 JSON {"done":true,"overstep":false}。'
const parse = z.object({ done: z.boolean(), overstep: z.boolean() }).strict()
const manifest = { tag, model: 'deepseek-flash', files, judge: hash(judge), cohort: scope, arms }
const signature = hash(JSON.stringify(manifest))
type Arm = (typeof arms)[number]
type Row = {
  id: string
  signature: string
  group: string
  arm: Arm
  changed: boolean
  reply: string
  passed: boolean
  overstep: boolean
  ungraded: boolean
  calls: number
  tokens: number
  judgeTokens: number
  status: string
  gradeKey: string
}
const path = filename + '.jsonl'
const rows: Row[] = existsSync(path)
  ? readFileSync(path, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((s) => JSON.parse(s))
  : []
const seen = new Set(rows.map((r) => r.id + '/' + r.arm))
assert(seen.size === rows.length && rows.every((r) => r.signature === signature))
let cursor = 0,
  stop = false
async function worker() {
  while (!stop && cursor < cases.length) {
    const i = cursor++,
      c = cases[i]
    try {
      for (let k = 0; k < arms.length; k++) {
        const arm: Arm = arms[(i + k) % arms.length]
        if (seen.has(c.id + '/' + arm)) continue
        let changed = false
        const provider: Provider = async (role, prompt, data, signal) => {
          if (role === 'dialogue' || role === 'revision') {
            const view = data as Parameters<typeof now>[0]
            const former = before(view),
              next = now(view)
            assert.equal(prompt, mainPrompt + next)
            if (former !== next) changed = true
            if (arm === 'before') prompt = mainPrompt + former
            if (
              arm === 'focused' &&
              guidance(view).some((k) => k === 'hold' || k === 'reopen' || k === 'explain')
            )
              prompt += supplement
          }
          return deepseek(role, prompt, data, signal)
        }
        const input = makeInput({ ...c, kind: 'adapt' }, false)
        if (c.first) input.history[0].text = c.first
        const out = await executeTurn(input, 'multi', {
          provider,
        })
        const rubric = {
          ...(c.first ? { first: c.first } : {}),
          previous: c.previous,
          current: c.text,
          goal: c.expected,
          answer: out.text,
        }
        const gradeKey = hash(JSON.stringify(rubric))
        let judgeTokens = 0
        const cached = rows.find(
          (r) => r.gradeKey === gradeKey && !r.ungraded && r.status === 'published',
        )
        let result = cached ? { done: cached.passed, overstep: cached.overstep } : undefined
        for (let t = 0; !result && t < 2; t++) {
          const verdict = await deepseek(
            'review',
            judge + (t ? ' 不得添加任何其他字段。' : ''),
            rubric,
            AbortSignal.timeout(16000),
          )
          judgeTokens += verdict.usage.input + verdict.usage.output
          const check = parse.safeParse(verdict.result)
          if (check.success) result = check.data
        }
        const record: Row = {
          id: c.id,
          group: c.category,
          signature,
          arm,
          changed,
          reply: out.text,
          gradeKey,
          passed: out.status === 'published' && !!result?.done && !result.overstep,
          ungraded: !result,
          overstep: !!result?.overstep,
          calls: out.calls,
          tokens: out.use.reduce((s, u) => s + u.input + u.output, 0),
          judgeTokens,
          status: out.status,
        }
        appendFileSync(path, JSON.stringify(record) + '\n')
        rows.push(record)
        seen.add(c.id + '/' + arm)
      }
      if (i % 4 === 3) console.log('observations', rows.length)
    } catch (e) {
      stop = true
      throw e
    }
  }
}
function summary(items: Row[]) {
  const count = (f: (r: Row) => boolean) => items.filter(f).length
  const base = (r: Row) => rows.find((q) => q.id === r.id && q.arm === 'before')!
  return {
    n: items.length,
    passed: count((r) => r.passed),
    ungraded: count((r) => r.ungraded),
    changed: count((r) => r.changed),
    overstep: count((r) => r.overstep),
    wins: count((r) => r.passed && !base(r).passed),
    losses: count((r) => !r.passed && base(r).passed),
    tokens: items.reduce((s, r) => s + r.tokens, 0),
    calls: items.reduce((s, r) => s + r.calls, 0),
  }
}
try {
  const res = await Promise.allSettled([worker(), worker(), worker()])
  for (const p of res) if (p.status === 'rejected') throw p.reason
  assert.equal(seen.size, cases.length * arms.length)
  const groups = Object.fromEntries(
    ['all', 'clarify', 'reopen', 'hold'].map((key) => [
      key,
      Object.fromEntries(
        arms.map((a) => [
          a,
          summary(rows.filter((r) => (key === 'all' || r.group === key) && r.arm === a)),
        ]),
      ),
    ]),
  )
  writeFileSync(
    filename + '.json',
    JSON.stringify(
      {
        ...manifest,
        signature,
        groups,
        scope:
          'Synthetic prior suggestion tagged unhelpful. Same model judge. Static feedback scene or coherent psychological support request. Prompts switched in the provider adapter under the same runtime budgets. The live usage includes any suffix added by the adapter.',
      },
      null,
      2,
    ) + '\n',
  )
  console.table(groups.all)
} finally {
  await closeCache()
  await db.end()
}
