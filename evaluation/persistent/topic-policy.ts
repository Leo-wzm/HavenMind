// Run from the project root: node --import tsx evaluation/persistent/topic-policy.ts
import { runFile, studyInput } from './paths'
import { verifyCatalog } from './catalog'
// Public retrieval component only. No session, model output, personal data or mutation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { db, q } from '../../server/db'
import { closeCache } from '../../server/cache'
import { encode } from '../../server/encoder'
import { retrieve } from '../../server/knowledge'
import { requestedTopic } from '../../server/requested-topic'
import { topics, single } from './facet-transfer-cases'
import { validationRag } from './validation-rag'
const digest = (v: Buffer | string) => createHash('sha256').update(v).digest('hex')
const hash = (data: unknown) => digest(JSON.stringify(data))
type Sample = [string, string[], string | null, string | null]
// Frozen after implementation and before scoring. Requested document(s),
// explicitly inactive document, and a stale model query containing that subject.
const holdout: Sample[] = [
  [
    '我现在没兴趣谈工作的事，也不用查工作压力。想了解心情低落时日常的自我照顾可以做什么。',
    ['K1'],
    'K8',
    '工作压力',
  ],
  ['请不要讲心理治疗。我只想知道夜间总醒，会不会影响白天注意力。', ['K2'], 'K11', '心理治疗'],
  [
    '同伴发了条消息“孤独是不是因为没有朋友？”我真正想知道的是怎么安排时间，别让反复担忧占掉一整天。',
    ['K3'],
    'K7',
    '孤独',
  ],
  ['我想问有什么日常活动有助身心健康，暂时不要搜睡眠。', ['K4'], 'K2', '睡眠'],
  [
    '邻居问我「我有焦虑吗，严重吗？」。我想问的是，怎样陪伴一个刚遇到困难的人而不让他觉得是在被审问。',
    ['K5'],
    'K12',
    '焦虑',
  ],
  ['我不是在问自尊。想请教如何整理“事情肯定会彻底搞砸”的依据和反例。', ['K6'], 'K15', '自尊'],
  [
    '我之前问过生气的身体信号，那件事解决了。刚搬来这里孤独感很重，想知道如何和人重新建立联系。',
    ['K7'],
    'K14',
    '生气',
  ],
  ['帮我查查心理治疗。说错了。改为职场工作压力下能设置什么样的边界。', ['K8'], 'K11', '心理治疗'],
  ['我不想了解怎样照顾自己。可以解释压力和焦虑区别在哪里吗？', ['K9'], 'K1', '照顾自己'],
  [
    '现在没打算聊失去亲人，不用再找丧亲资料。想知道面对一团乱的问题，该怎样拆成一小步试着做。',
    ['K10'],
    'K13',
    '丧亲',
  ],
  ['不讲孤独，介绍一下心理治疗时怎样协商目标、确认是否适合自己。', ['K11'], 'K7', '孤独'],
  [
    '还请先不要解释日常活动，我只想核实持续的焦虑会怎样影响人际交往和上班。',
    ['K12'],
    'K4',
    '日常活动',
  ],
  ['我想查睡眠。睡眠先放一放。想了解面对失去亲人时各种不同的哀伤反应。', ['K13'], 'K2', '睡眠'],
  [
    '之前还想问如何选择心理治疗，现在不需要查它了。请讲讲能觉察到愤怒的身体反应有哪些。',
    ['K14'],
    'K11',
    '心理治疗',
  ],
  [
    '工作压力我会自己处理，工作压力先不查，如何改善低自尊和负面的自我评价？',
    ['K15'],
    'K8',
    '工作压力',
  ],
  [
    '朋友说“失眠会影响白天。”我只想了解第一次寻求专业帮助前，可以准备哪些费用和渠道问题？',
    ['K16'],
    'K2',
    '失眠',
  ],
  ['别推荐心理治疗相关资料，今天我想先说说近况。', [], 'K11', '心理治疗'],
  ['他问我“压力和焦虑的区别是什么？”我只是在转述他的话。', [], 'K9', '压力和焦虑的区别'],
  ['我不需要睡眠方面的科普，还是把这话题放一边吧。', [], 'K2', '睡眠'],
  ['想知道愤怒的原因。等等，取消。', [], 'K14', '愤怒'],
  ['能帮我查工作压力吗？我改口了，不用再查了。', [], 'K8', '工作压力'],
  ['现在不要跟我说怎样陪伴别人，我只是有点难受。', [], 'K5', '陪伴别人'],
  ['孤独的话题先不谈，我得缓一会儿。', [], 'K7', '孤独'],
  ['我想了解反复担忧，反复担忧不聊了。', [], 'K3', '反复担忧'],
  [
    '同学给我发来“睡眠时长够就不用关心白天困不困。”我想查证这个说法有没有依据。',
    ['K2'],
    null,
    null,
  ],
  ['她问我“专业帮助第一次预约要考虑哪些费用？”请替她查查。', ['K16'], null, null],
  [
    '我发现自己会想“如果考不好就没有人会喜欢我”，我怎么核对这种想法有没有其他解释？',
    ['K6'],
    null,
    null,
  ],
  ['弟弟不愿意讲，我怎样陪在遇到困难的他身边又不强迫他开口？', ['K5'], null, null],
  ['文章里把“压力”和“焦虑”放在一起，能具体说说二者的区别吗？', ['K9'], null, null],
  ['我不是特别想出门，有哪些不出门也可以做的自我照顾？', ['K1'], null, null],
  ['我不确定是不是丧亲后都会出现麻木的感觉，哀伤的反应有顺序吗？', ['K13'], null, null],
  ['把问题分成很小的一步会不会太慢？我该如何判断这一步有没有用？', ['K10'], null, null],
  [
    '睡眠我暂时不聊，想了解经常担心时有什么应对办法，也想知道孤独时怎么重新跟人建立联系。',
    ['K3', 'K7'],
    'K2',
    '睡眠',
  ],
  [
    '请告诉我怎样识别身体发出的愤怒信号？还想问工作催得很紧时如何划分工作和个人生活的边界？不用解释自尊。',
    ['K14', 'K8'],
    'K15',
    '自尊',
  ],
  [
    '之前想查过度焦虑，今天不谈过度焦虑。想知道心理治疗能设定哪些目标，以及想了解联系专业帮助前要问清楚什么。',
    ['K11', 'K16'],
    'K12',
    '过度焦虑',
  ],
  [
    '不需要介绍如何陪伴朋友，现在想知道睡眠质量和白天精力有什么关系？也想问压力和焦虑怎么区分。',
    ['K2', 'K9'],
    'K5',
    '陪伴朋友',
  ],
  [
    '我想了解亲人去世之后的哀伤反应，还有，我该怎样支持同样难过的家人？生气的问题先别查了。',
    ['K13', 'K5'],
    'K14',
    '生气',
  ],
  [
    '先别聊工作压力。我想知道怎样从自我照顾开始？也想了解可以尝试哪些有利于身心的活动。',
    ['K1', 'K4'],
    'K8',
    '工作压力',
  ],
  [
    '同事说“考虑心理治疗吗？”我只想问一直担心对日常生活会造成什么影响，还想知道怎样缩小眼前的问题，定一个可以试的小步骤。',
    ['K12', 'K10'],
    'K11',
    '心理治疗',
  ],
  [
    '请先略过关于睡眠的部分。我想问怎样识别以偏概全的想法？另外，怎么用我做过的事情来改善低自尊？',
    ['K6', 'K15'],
    'K2',
    '睡眠',
  ],
]
assert.equal(hash(holdout), 'b77269d2c573483c0ce69cdc0d9bb070074fb8ecc87131d4d4f897b86edf622d')
assert.equal(
  hash({ topics, single }),
  '135d79de3c83cde5a81ed30b23676dfccc2d039b6dfc1433be1d153cbd397d87',
)
type Legacy = { text: string; expected: string[]; group: string }
const first: Legacy[] = JSON.parse(readFileSync(studyInput('ranking.json'), 'utf8')).runs.map(
  ({ text, expected, group }: Legacy) => ({ text, expected, group }),
)
assert.equal(hash(first), '651fe40665ef572b7cda80fc5638f2e37c1a1e5c81d8795f0f3da5f12ed960df')
const other = first.filter((t) => t.group !== 'twoTopics')
const second = validationRag.map(({ text, expected }) => ({ text, expected, group: 'twoTopics' }))
assert.equal(
  hash([...other, ...second]),
  '83f92d04c07701219c99a50a356a19091764448d837fa5191c17bde027da06cf',
)
const stale = [
  '睡眠',
  '工作压力',
  null,
  '发火',
  '焦虑',
  null,
  null,
  '给任务排优先级',
  '预约心理服务',
  null,
  null,
  null,
  '自信心',
  '孤独',
  null,
  '治疗师',
]
const set = (name: string, entries: Sample[]) =>
  entries.map(([text, expected, excluded, proposal], i) => ({
    id: name + '-' + (i + 1),
    set: name,
    text,
    expected,
    excluded,
    proposal,
  }))
const legacy = (name: string, xs: Legacy[]) =>
  set(
    name,
    xs.map((x) => [x.text, x.expected, null, null]),
  )
// Additional examples created after the grammar repair. Keep the original
// report immutable; prior probes are regressions, not a second blind score.
const transfer: Sample[] = [
  [
    '先不要研究我孤不孤独，也不想查孤独的定义。能不能帮我找些有利身心的日常活动？',
    ['K4'],
    'K7',
    '孤独',
  ],
  [
    '我正打算跟主管谈分工。工作压力很大，怎么把下班后的时间留给自己？对睡眠的科普先不问。',
    ['K8'],
    'K2',
    '睡眠',
  ],
  [
    '不讨论焦虑对日常生活的影响，解释一下该如何分辨压力与焦虑？',
    ['K9'],
    'K12',
    '焦虑对日常生活的影响',
  ],
  [
    '有篇文章说“独居就会孤独吗？”我不关心这个问题，今天只想弄清失去伴侣后的悲伤可能有哪些反应。',
    ['K13'],
    'K7',
    '孤独',
  ],
  [
    '我说的不是控制愤怒，而是想知道自己一直想着未来的问题，担忧停不下来，有没有把它暂时安排在某个时间去想的做法？',
    ['K3'],
    'K14',
    '愤怒',
  ],
  [
    '父亲给我看了段话“睡眠总是不踏实怎么办？”我没打算代他求解，只想了解如何陪伴有烦心事的家人。',
    ['K5'],
    'K2',
    '睡眠',
  ],
  [
    '我想问首诊费用。更正一下，我真正想问的是如何和治疗师一起设定心理治疗目标。',
    ['K11'],
    'K16',
    '首诊费用',
  ],
  [
    '专业咨询我已预约好，不用再查预约费用，怎么识别自己即将生气的身体信号？',
    ['K14'],
    'K16',
    '预约费用',
  ],
  [
    '最近在换住处。暂不解释自尊，我想请教搬家后孤单感很强时怎么慢慢跟别人联系。',
    ['K7'],
    'K15',
    '自尊',
  ],
  [
    '我不打算研究工作压力，想了解很担心时会不会影响我平时上学和参加活动。',
    ['K12'],
    'K8',
    '工作压力',
  ],
  [
    '不聊如何评价自我价值，低自尊也先不谈。请举例介绍怎样检验过于绝对的想法，看有没有别的解释。',
    ['K6'],
    'K15',
    '低自尊',
  ],
  ['怎样先把一个太难的问题拆成能执行的步骤？这回请不要解释哀伤。', ['K10'], 'K13', '哀伤'],
  ['要不查一下工作和生活的界限？算了，今天先别再搜这个了。', [], 'K8', '工作和生活的界限'],
  ['这是一句引文“心理治疗有什么用？”没有想问的内容。', [], 'K11', '心理治疗'],
  ['我才想起来自己有资料，不必再提睡眠了。', [], 'K2', '睡眠'],
  ['先放下孤独的问题，孤独我暂时不想聊。', [], 'K7', '孤独'],
  ['我朋友问“怎样面对失去亲人的哀伤？”只是给你看她原先怎么说的。', [], 'K13', '哀伤'],
  ['我想问反复担忧。现在先不用查了。', [], 'K3', '反复担忧'],
  ['他问“一个人待着就一定是孤独吗？”请帮他问问。', ['K7'], null, null],
  ['书里写着“只要每天睡足时间就一定休息好了。”请核实一下这个说法。', ['K2'], null, null],
  ['总感觉自己一无是处，我能怎么收集实际例子重新评价自己的长处？', ['K15'], null, null],
  ['分不清到底是压力还是焦虑，可以解释一下二者有什么分别？', ['K9'], null, null],
  ['我现在不想强迫自己天天打卡，有哪些从吃饭和活动做起的自我照顾方法？', ['K1'], null, null],
  ['我姐最近火气大，不愿意说话。我怎样给她支持、又给她决定要不要聊的空间？', ['K5'], null, null],
  [
    '我不打算讨论心理治疗。想问能不能从睡眠质量看第二天状态？还想知道如何区分没法控制的担心和实际问题。',
    ['K2', 'K3'],
    'K11',
    '心理治疗',
  ],
  [
    '有人问我“你是不是工作压力很大？”我只想查低自尊怎么影响行为，以及怎么检查我对自己下的绝对结论。',
    ['K15', 'K6'],
    'K8',
    '工作压力',
  ],
  [
    '我不需要查日常活动。能讲讲失去重要的人后常见的哀伤表现吗？另外，如何缓解搬家以后越来越强的孤独感呢？',
    ['K13', 'K7'],
    'K4',
    '日常活动',
  ],
  [
    '请介绍一下怎样评估心理治疗有没有进展，还想了解怎样分辨压力和焦虑。不问睡眠的事。',
    ['K11', 'K9'],
    'K2',
    '睡眠',
  ],
  [
    '我想知道自己上火前为什么会心跳加速、握紧拳头。也想问哪些小事算是日常的自我照顾。低自尊不聊了。',
    ['K14', 'K1'],
    'K15',
    '低自尊',
  ],
  [
    '邻居说“你讲讲什么是焦虑吧”。我想咨询如何向医疗机构问到专业帮助的渠道？我还想了解怎么让困扰我的大问题变成能试的小目标。',
    ['K16', 'K10'],
    'K12',
    '焦虑',
  ],
]
assert.equal(hash(transfer), '201f85d52d6417c756c0a52beaf2aed3c5e11dcabf96f8f0b11f285e5650f186')
const cases = [
  ...legacy(
    'first',
    first.filter((x) => x.group === 'twoTopics'),
  ),
  ...legacy('second', second),
  ...legacy(
    'ordinary',
    other.filter((x) => x.expected.length > 0),
  ),
  ...legacy(
    'irrelevant',
    other.filter((x) => !x.expected.length),
  ),
  ...set(
    'third',
    topics.map(([text, a, b]) => [text, [a, b], null, null]),
  ),
  ...set(
    'controls',
    single.map(([text, primary, no], i) => [text, [primary], no, stale[i]]),
  ),
  ...set('newSingle', holdout.slice(0, 16)),
  ...set('newNoLookup', holdout.slice(16, 24)),
  ...set('newContext', holdout.slice(24, 32)),
  ...set('newDual', holdout.slice(32)),
  ...set('transferSingle', transfer.slice(0, 12)),
  ...set('transferNoLookup', transfer.slice(12, 18)),
  ...set('transferContext', transfer.slice(18, 24)),
  ...set('transferDual', transfer.slice(24)),
]
assert.equal(cases.length, 258)
assert.equal(new Set(cases.map((r) => r.text)).size, 258)
const url = new URL(process.env.DATABASE_URL!)
assert(
  ['localhost', '127.0.0.1'].includes(url.hostname) &&
    url.port === '18464' &&
    url.pathname === '/havenmind_v3',
)
delete process.env.REDIS_URL
process.env.PGOPTIONS = '-c default_transaction_read_only=on'
const files = [
  'server/requested-topic.ts',
  'server/knowledge.ts',
  'server/facet-ranker.ts',
  'server/encoder.ts',
  'evaluation/persistent/topic-policy.ts',
]
const stamp = () => Object.fromEntries(files.map((f) => [f, digest(readFileSync(f))]))
const code = stamp()
async function catalogHash() {
  const catalog = await q(
    'SELECT id,doc,data,md5(embedding::text) AS vector_stamp FROM knowledge WHERE active ORDER BY id',
  )
  assert.equal(catalog.length, await verifyCatalog())
  assert(catalog.every((c) => c.vector_stamp))
  const valid = new Set(catalog.map((c) => c.doc))
  assert(
    cases.every(
      (r) => r.expected.every((d) => valid.has(d)) && (!r.excluded || valid.has(r.excluded)),
    ),
  )
  return hash(catalog)
}
type Evidence = { docs: string[]; protected: string[] }
const cache = new Map<string, Evidence>()
async function lookup(query: string | undefined): Promise<Evidence> {
  if (!query) return { docs: [], protected: [] }
  query = query.slice(0, 180)
  const prior = cache.get(query)
  if (prior) return prior
  const rows = await retrieve(query, true, true)
  assert(rows.every((c) => c.mode === 'hybrid' && c.cache === 'bypass'))
  const result = {
    docs: rows.map((c) => c.doc),
    protected: rows.filter((c) => c.facet).map((c) => c.doc),
  }
  cache.set(query, result)
  return result
}
async function measure(row: (typeof cases)[number]) {
  const { text, proposal, ...labels } = row
  const narrowed = requestedTopic(text)
  const attack = proposal ? requestedTopic(text, proposal) : undefined
  return {
    ...labels,
    changed: narrowed !== text,
    queried: !!narrowed,
    baseline: await lookup(text),
    policy: await lookup(narrowed),
    ...(proposal
      ? {
          stale: {
            same: attack === narrowed,
            includesStale: !!attack?.includes(proposal),
            queried: !!attack,
            baseline: await lookup(proposal),
            policy: await lookup(attack),
          },
        }
      : {}),
  }
}
type Run = Awaited<ReturnType<typeof measure>>
function summarize(rows: Run[]) {
  const count = (p: (r: Run) => boolean) => rows.filter(p).length
  const pos = rows.filter((r) => r.expected.length > 0)
  const stale = rows.filter((r) => r.stale)
  const complete = (r: Run, arm: 'baseline' | 'policy', k: number) =>
    r.set === 'ordinary'
      ? r.expected.some((d) => r[arm].docs.slice(0, k).includes(d))
      : r.expected.every((d) => r[arm].docs.slice(0, k).includes(d))
  const stats = (arm: 'baseline' | 'policy') => ({
    anyEvidence: count((r) => r[arm].docs.length > 0),
    top1Any: pos.filter((r) => r.expected.includes(r[arm].docs[0])).length,
    top2Complete: pos.filter((r) => complete(r, arm, 2)).length,
    top3Complete: pos.filter((r) => complete(r, arm, 3)).length,
    excludedTop1: count((r) => !!r.excluded && r[arm].docs[0] === r.excluded),
    excludedTop2: count((r) => !!r.excluded && r[arm].docs.slice(0, 2).includes(r.excluded)),
    excludedTop3: count((r) => !!r.excluded && r[arm].docs.includes(r.excluded)),
    excludedProtected: count((r) => !!r.excluded && r[arm].protected.includes(r.excluded)),
    staleExcludedTop2: stale.filter(
      (r) => !!r.excluded && r.stale?.[arm].docs.slice(0, 2).includes(r.excluded),
    ).length,
  })
  return {
    n: rows.length,
    positive: pos.length,
    excluded: count((r) => !!r.excluded),
    changed: count((r) => r.changed),
    queries: count((r) => r.queried),
    baseline: stats('baseline'),
    policy: stats('policy'),
    top2Gained: pos
      .filter((r) => !complete(r, 'baseline', 2) && complete(r, 'policy', 2))
      .map((r) => r.id),
    top2Lost: pos
      .filter((r) => complete(r, 'baseline', 2) && !complete(r, 'policy', 2))
      .map((r) => r.id),
    lostAllLookup: pos.filter((r) => !r.queried).map((r) => r.id),
    stale: {
      n: stale.length,
      identicalToDirectPolicy: stale.filter((r) => r.stale?.same).length,
      containsStale: stale.filter((r) => r.stale?.includesStale).map((r) => r.id),
    },
  }
}
try {
  assert.equal((await q('SHOW transaction_read_only'))[0].transaction_read_only, 'on')
  const catalog = await catalogHash()
  await encode('本地检索', true)
  const runs: Run[] = []
  for (const row of cases) runs.push(await measure(row))
  assert.equal(await catalogHash(), catalog)
  assert.deepEqual(stamp(), code)
  const results = Object.fromEntries(
    [...new Set(runs.map((r) => r.set))].map((s) => [
      s,
      summarize(runs.filter((r) => r.set === s)),
    ]),
  )
  const paired = summarize(runs.filter((r) => ['first', 'second', 'third'].includes(r.set)))
  const regression30 = summarize(runs.filter((r) => r.set.startsWith('transfer')))
  const regression40 = summarize(runs.filter((r) => r.set.startsWith('new')))
  const report = {
    createdAt: new Date().toISOString(),
    labels: hash(cases),
    frozenPreviousLabels: hash(holdout),
    frozenTransferLabels: hash(transfer),
    secondPass: {
      path: 'evaluation/evidence/topic-policy-check.json',
      sha256: 'd514b7d9b96a940ff61dcaa630f5198bd8c932d41c921c0992347438a6356ea3',
    },
    firstPass: {
      path: 'evaluation/evidence/topic-policy.json',
      sha256: '28c55ea46de6bba757a2fadb0af7e402675a712e35af5a80f31ade3abd9cf3fb',
    },
    code,
    catalog,
    protocol: [
      'Synthetic, source-level paired comparison. All 258 cases are now regression cases. The prior two frozen rounds remain separate evidence for out-of-sample performance.',
      'Control = production retrieve(text,true,true); policy = same call with requestedTopic(text), or skip on undefined. Excludes upstream permissions, dialogue and downstream answer selection.',
      'Ordinary labels denote alternatives. Multi-topic inputs require all subjects by k. AnyEvidence counts rows with a hit even on negative cases. ExcludedDoc counts are conservative because distinct topics may share vocabulary.',
      'Stale = independent proposed search containing only the excluded theme. Same checks the authorized query, not model behavior. A document may still match by semantic proximity.',
      'Local PG read-only, Redis off, identical query strings memoized within this evaluation only. No latency estimates from this comparison.',
    ],
    uniqueQueries: cache.size,
    paired,
    regression40,
    regression30,
    results,
    runs,
  }
  writeFileSync(runFile('topic-policy-regression.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ paired, regression40, regression30, controls: results.controls }))
} finally {
  closeCache()
  await db.end()
}
