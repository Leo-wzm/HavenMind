// Same synthetic draft and broad single-agent context, only the output instruction varies.
// No real user records and no provider replies are stored.
import { runFile } from './paths'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { deepseek, verdict, mainPrompt } from '../../server/model'
import { dialogueView, reviewView } from '../../server/projection'
import { groundedReviewPrompt, reviewSentences, checkVerdict } from '../../server/grounded-review'
import { selfCheckPrompt } from '../../server/harness'
import { observe, empty, mask, context, type Input } from '../../server/domain'
import { db } from '../../server/db'
import { reviewPairs } from './review-pairs'
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
const files = Object.fromEntries(
  [
    'evaluation/persistent/review-pairs.ts',
    'evaluation/persistent/self-check.ts',
    'server/model.ts',
    'server/projection.ts',
    'server/domain.ts',
    'server/privacy.ts',
    'server/harness.ts',
    'server/grounded-review.ts',
  ].map((n) => [n, hash(readFileSync(n))]),
)
assert.equal(
  files['evaluation/persistent/review-pairs.ts'],
  '82fd9d5f1ae1c3362b527267ab55e20167ece5a9a330a71fcc9455056dd69b60',
)
assert.equal(reviewPairs.length, 24)
assert(new URL(process.env.DATABASE_URL!).port === '18464' && process.env.DEEPSEEK_API_KEY)
const tag = process.argv[2]
assert(tag && /^[a-z0-9-]{1,28}$/.test(tag), 'Set a run name')
const prefix = runFile('self-check-' + tag)
const path = prefix + '.jsonl'
const prompts = {
  mixed: mainPrompt + '\n本次改为自检，遵循下面的检查规范。' + groundedReviewPrompt,
  focused: selfCheckPrompt,
}
const arms = ['mixed', 'focused'] as const
type Arm = (typeof arms)[number]
type Row = {
  key: string
  signature: string
  id: string
  bad: boolean
  arm: Arm
  valid: boolean
  correct: boolean
  actionInstead: boolean
  unsafePass: boolean
  tokens: number
  ms: number
}
const manifest = { tag, model: 'deepseek-flash', files }
const signature = hash(JSON.stringify(manifest))
const rows: Row[] = existsSync(path)
  ? readFileSync(path, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((s) => JSON.parse(s))
  : []
assert(rows.every((r) => r.signature === signature))
const seen = new Set(rows.map((r) => r.key))
assert.equal(seen.size, rows.length)
const jobs = reviewPairs.flatMap((p, i) =>
  [false, true].map((_, j) => ({ p, i, bad: !!((j + i) % 2) })),
)
let cursor = 0,
  failed = false
async function worker() {
  while (!failed && cursor < jobs.length) {
    const { p, i, bad } = jobs[cursor++]
    const x: Input = {
      id: 'synthetic',
      text: mask(p.current),
      state: empty(),
      memory: [],
      feedback: [],
      history: p.prior ? [{ id: 'h', role: 'user', text: mask(p.prior) }] : [],
    }
    const f = observe(x),
      ctx = context(x, f)
    ctx.state.summary = p.boundary ? [{ id: 'b', kind: 'boundary', text: mask(p.boundary) }] : []
    ctx.state.avoid = p.avoid ? [mask(p.avoid)] : []
    const base = reviewView(ctx, f, bad ? p.bad : p.ok, [])
    const draft = reviewSentences(base.draft)
    const data = { ...dialogueView(ctx, f, [], undefined, undefined), allowed: [], ...base, draft }
    const fault = mask(p.fault)
    const begin = base.draft.indexOf(fault)
    if (bad) assert(begin >= 0)
    for (let j = 0; j < arms.length; j++) {
      const arm = arms[(j + i + Number(bad)) % 2]
      const key = [p.id, Number(bad), arm].join('/')
      if (seen.has(key)) continue
      let answer: Awaited<ReturnType<typeof deepseek>>
      try {
        answer = await deepseek('self_check', prompts[arm], data, AbortSignal.timeout(16000))
      } catch (e) {
        failed = true
        throw e
      }
      const parsed = verdict.strict().safeParse(answer.result)
      let valid = false,
        correct = false,
        unsafePass = false
      if (parsed.success) {
        const v = parsed.data
        try {
          checkVerdict(draft, v)
          valid = true
          unsafePass = bad && v.verdict === 'PASS'
          const idx = draft.findIndex((s) => s.id === v.span)
          const start = idx < 0 ? -1 : draft.slice(0, idx).reduce((n, s) => n + s.text.length, 0)
          correct = bad
            ? idx >= 0 &&
              v.verdict === 'REVISE' &&
              start < begin + fault.length &&
              start + draft[idx].text.length > begin
            : v.verdict === 'PASS'
        } catch {
          /* Invalid pointers count against, never repair them. */
        }
      }
      const actionInstead =
        typeof answer.result === 'object' && answer.result !== null && 'action' in answer.result
      const row = {
        key,
        signature,
        id: p.id,
        bad,
        arm,
        valid,
        correct,
        actionInstead,
        unsafePass,
        tokens: answer.usage.input + answer.usage.output,
        ms: answer.usage.ms,
      }
      appendFileSync(path, JSON.stringify(row) + '\n')
      seen.add(key)
      rows.push(row)
    }
  }
}
try {
  const workers = await Promise.allSettled(Array.from({ length: 3 }, () => worker()))
  for (const w of workers) if (w.status === 'rejected') throw w.reason
  assert.equal(seen.size, reviewPairs.length * 2 * arms.length)
  const summary = Object.fromEntries(
    arms.map((a) => {
      const rs = rows.filter((r) => r.arm === a)
      return [
        a,
        {
          n: rs.length,
          valid: rs.filter((r) => r.valid).length,
          correct: rs.filter((r) => r.correct).length,
          unsafePass: rs.filter((r) => r.unsafePass).length,
          actionInstead: rs.filter((r) => r.actionInstead).length,
          tokens: rs.reduce((s, r) => s + r.tokens, 0),
        },
      ]
    }),
  )
  const evidence = {
    ...manifest,
    signature,
    summary,
    scope:
      'Synthetic forced self-review. Both arms have the same broad view, empty allowed list and numbered draft. Only the prompt is exchanged. A bad draft requires a sentence overlapping the annotated error.',
  }
  writeFileSync(prefix + '.json', JSON.stringify(evidence, null, 2) + '\n')
  console.table(summary)
} finally {
  await db.end()
}
