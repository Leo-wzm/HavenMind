// Mechanism study, not a quality benchmark. No user, account, real session or
// third-party dialogue is loaded. Different order, identical parsed payload.
import { runFile } from './paths'
import {
  deepseek,
  mainPrompt,
  reviewPrompt,
  decision,
  verdict,
  type Role,
} from '../../server/model'
import { loadSkill } from '../../server/skills'
import { mask, observe, empty, context, type Input, type Turn } from '../../server/domain'
import { dialogueView, reviewView } from '../../server/projection'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs'
import assert from 'node:assert/strict'
if (!process.env.DEEPSEEK_API_KEY) process.loadEnvFile('.env.local')
assert(process.env.DEEPSEEK_API_KEY)
const stamp = process.argv[2]
assert(stamp && /^[a-zA-Z0-9-]{1,28}$/.test(stamp), 'Pass a new batch name for new paid calls')
const prefix = runFile('prefix-' + stamp)
const arms = ['currentFirst', 'before', 'stable'] as const
type Arm = (typeof arms)[number]
const h = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const templates = [
  '我最近刚搬到一个新地方，每天都在适应新环境，没想到小事就会让我觉得挺费力的。我只想说说，不用给办法。',
  '我最近一直在练习做陶器，看到烧出来的样子和心里想的不太一样，挺沮丧。我只想说说，暂时别给建议。',
  '我准备了很久的汇报终于结束，回过头才发现自己一直在硬撑。现在只想被听到，不用给建议。',
]
const observations = [
  '有时回家的路上，我还会想起早上的小插曲。',
  '下午坐在窗台边，安静了好一会儿才轻松一点。',
  '我知道不可能每件事都做好，还是容易在意。',
  '我也希望能够允许自己有不那么完美的时候。',
  '刚刚把今天的感受写下来，好像稍微松了口气。',
  '其实让我难过的是我已经很认真了。',
]
const responses = [
  '我听到了，这次变化给你带来了不少感受。',
  '听起来你很用心，却仍然有一些失落。',
  '我愿意先陪你把这段经历说完。',
  '好像你对自己有很多期待。',
  '我在听，我们可以按你的节奏来。',
  '你在意这件事，也花了不少心思。',
]
const synthetic = (n: number, t: number) => {
  const history: Turn[] = []
  for (let i = 0; i < 5; i++) {
    history.push(
      {
        id: 'u' + i,
        role: 'user',
        text: i ? observations[(i + n) % observations.length] : templates[n],
      },
      { id: 'a' + i, role: 'assistant', text: responses[(n + i) % responses.length] },
    )
  }
  const x: Input = {
    text: mask(templates[n] + ' ' + observations[t % 6]),
    id: 'current',
    history,
    state: empty(),
    feedback: [],
    memory: [],
    remember: false,
  }
  const f = observe(x),
    ctx = context(x, f)
  ctx.skill = loadSkill(f.skill).body
  if (n === 2) return { role: 'review' as Role, data: reviewView(ctx, f, responses[t % 6], []) }
  const v = dialogueView(ctx, f, [], undefined, undefined)
  return { role: 'dialogue' as Role, data: { ...v, allowed: [] } }
}
type Row = {
  block: number
  turn: number
  arm: Arm
  role: Role
  signature: string
  input: number
  output: number
  hit: number
  ms: number
  ok: boolean
  sharedBytes: number
}
function order(input: Record<string, unknown>, arm: Arm) {
  const { current, actualAction, draft, qualifiers, ...rest } = input
  if (arm === 'stable') return input
  if (draft !== undefined)
    return arm === 'before'
      ? { draft, current, qualifiers, ...rest, actualAction }
      : { current, draft, qualifiers, ...rest, actualAction }
  if (arm === 'currentFirst') return { current, ...rest, qualifiers }
  const { allowed, strategy, sources, ...head } = rest
  return { ...head, strategy, sources, qualifiers, current, allowed }
}
const files = [
  'server/model.ts',
  'server/projection.ts',
  'server/domain.ts',
  'evaluation/persistent/prefix.ts',
].map((p) => h(readFileSync(p)))
const signature = h(JSON.stringify({ files, templates, stamp }))
const rows: Row[] = existsSync(prefix + '.jsonl')
  ? readFileSync(prefix + '.jsonl', 'utf8')
      .split(/\n/)
      .filter(Boolean)
      .map((s) => JSON.parse(s))
  : []
assert(
  rows.every((r) => r.signature === signature),
  'Use new batch for changed code',
)
function matchLen(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b)
  let n = 0
  while (n < x.length && n < y.length && x[n] === y[n]) n++
  return n
}
for (let block = 0; block < 3; block++) {
  let last: Record<string, string> = {}
  for (let turn = 0; turn < 6; turn++) {
    const item = synthetic(block, turn)
    // Same exact conversation and semantics. Within block 2 the question and
    // all evidence are fixed, as during re-review of a corrected draft.
    if (block === 2)
      (item.data as Record<string, unknown>).current = (
        synthetic(2, 0).data as Record<string, unknown>
      ).current
    for (let i = 0; i < 3; i++) {
      const arm = arms[(i + block + turn) % 3],
        body = order(item.data, arm)
      assert.deepEqual(JSON.parse(JSON.stringify(body)), JSON.parse(JSON.stringify(item.data)))
      // An opaque per-arm, per-block neutral prefix prevents a warm control
      // path from prewarming the other arm. No nonce is used in production.
      const tag =
        '回放序列 ' +
        h(stamp).slice(0, 4) +
        '-' +
        String(block * 3 + arms.indexOf(arm)) +
        '。此标记仅作测试编号。'
      const prompt = tag + '\n' + (item.role === 'dialogue' ? mainPrompt : reviewPrompt)
      const rendered = prompt + JSON.stringify(body),
        sharedBytes = matchLen(last[arm] ?? '', rendered)
      last[arm] = rendered
      if (rows.some((r) => r.block === block && r.turn === turn && r.arm === arm)) continue
      const r = await deepseek(item.role, prompt, body, AbortSignal.timeout(18000))
      const d = decision.safeParse(r.result),
        v = verdict.safeParse(r.result)
      const ok =
        item.role === 'dialogue'
          ? d.success &&
            d.data.action === 'reply' &&
            !!d.data.text &&
            !/你应该|建议你|试着|不妨/.test(d.data.text)
          : v.success && v.data.verdict === 'PASS'
      const row = { signature, arm, block, turn, sharedBytes, ok, ...r.usage }
      appendFileSync(prefix + '.jsonl', JSON.stringify(row) + '\n')
      rows.push(row)
    }
  }
  console.log('finished', block + 1)
}
assert.equal(rows.length, 54)
function summarize(part: Row[]) {
  const split = part.map((r) => r.ms).sort((a, b) => a - b)
  const total = (key: 'input' | 'output' | 'hit' | 'sharedBytes') =>
    part.reduce((a, b) => a + b[key], 0)
  return {
    n: part.length,
    ok: part.filter((r) => r.ok).length,
    input: total('input'),
    output: total('output'),
    hit: total('hit'),
    miss: total('input') - total('hit'),
    hitRatio: total('hit') / total('input'),
    p50: split[Math.ceil(split.length * 0.5) - 1],
    p95: split[Math.ceil(split.length * 0.95) - 1],
    meanSharedBytes: total('sharedBytes') / part.length,
  }
}
const report = Object.fromEntries(
  arms.map((a) => {
    const rs = rows.filter((r) => r.arm === a)
    return [
      a,
      {
        overall: summarize(rs),
        first: summarize(rs.filter((r) => !r.turn)),
        following: summarize(rs.filter((r) => r.turn)),
        dialogue: summarize(rs.filter((r) => r.role === 'dialogue')),
        review: summarize(rs.filter((r) => r.role === 'review')),
      },
    ]
  }),
)
writeFileSync(
  prefix + '.json',
  JSON.stringify(
    {
      signature,
      model: 'deepseek-flash',
      files,
      summary: report,
      scope:
        'Synthetic, 3 interleaved key orders x 3 scenario blocks x 6 variations. First two exact same past with varied latest message; last one re-reviews variant drafts for the same turn. P50 and P95 based on HTTP response time, cache hit from provider usage. OK checks response form and basic goal only.',
    },
    null,
    2,
  ),
)
console.log(JSON.stringify(Object.fromEntries(arms.map((k) => [k, report[k].overall]))))
