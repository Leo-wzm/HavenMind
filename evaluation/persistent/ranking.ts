// One frozen candidate pool per query, read-only public knowledge and local
// encoder. For a two-topic case, returning only the first source is a miss.
import { runFile } from './paths'
import { verifyCatalog } from './catalog'
import cards from '../../knowledge/v3/cards.json'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { db, tx, q } from '../../server/db'
import { encode } from '../../server/encoder'
import { rankKnowledge, lexical } from '../../server/knowledge'
import { publicCard } from '../../server/projection'
import { meanOverlap, rankingMethods, selectEvidence } from '../../server/evidence-ranking'
import { queries, unrelated } from './fixtures'
import { checkQueries } from './rag-check'

// Authored before any scoring. Distinct requested topics require two different
// document IDs. Single-topic tests retain the original alternative labels.
const validation = process.argv.includes('--validation')
const paired: [string, string, string][] = validation
  ? (await import('./validation-rag')).validationRag.map(
      (q) => [q.text, q.expected[0], q.expected[1]] as [string, string, string],
    )
  : [
      ['白天总是没精神，想查下日常自我照顾，也想知道睡眠和白天困倦的关系。', 'K1', 'K2'],
      ['最近老是担心未来，晚上睡不好。关于反复担忧和睡眠有哪些资料？', 'K3', 'K2'],
      ['人很孤独，怎么重新建立联系？也想看看哪些日常活动能增加幸福感。', 'K7', 'K4'],
      ['工作压力大，下班还得回消息。能讲讲怎么设边界，以及如何拆解手头的任务？', 'K8', 'K10'],
      ['想了解压力和焦虑的区别，以及长期焦虑对生活有哪些影响。', 'K9', 'K12'],
      ['朋友刚丧亲，我想知道悲伤会有什么表现，还想知道我应该如何陪伴她。', 'K13', 'K5'],
      ['一件事没做好我就否定自己。想了解绝对化的想法，以及低自尊是怎么回事。', 'K6', 'K15'],
      ['生气时身体会发出什么信号？下班后别人还找我谈工作，我该怎么划分边界？', 'K14', 'K8'],
      ['关于心理治疗怎么定目标，第一次预约专业帮助该准备哪些事？', 'K11', 'K16'],
      ['一到晚上我就想起去世的亲人，想分别了解丧亲后的悲伤和睡眠不佳的应对方法。', 'K13', 'K2'],
      ['工作时间外总在担心出错，怎么守住下班边界，也想学学怎样应对反复出现的担心。', 'K8', 'K3'],
      ['情绪低落怎么照顾自己？我也在考虑找专业服务，初次预约要准备什么？', 'K1', 'K16'],
      ['如何给不愿开口的朋友支持？同时想了解适合自己做的日常活动，增加一点幸福感。', 'K5', 'K4'],
      ['准备做的事太多了，想知道怎么分成小步骤，还想看看如何检视自己非黑即白的看法。', 'K10', 'K6'],
      [
        '焦虑影响我学习和出门了。我想知道会有哪些日常影响，以及如何选择合适的心理治疗师。',
        'K12',
        'K11',
      ],
      ['既想了解愤怒的早期信号，也想看看怎样重新跟熟人建立联系，缓解孤独。', 'K14', 'K7'],
      ['如何区分压力和焦虑？如果想向专业人员求助，事先需要问些什么？', 'K9', 'K16'],
      ['我担心明天所有事情都做不好。可以找些面对反复担忧、拆解实际问题的资料吗？', 'K3', 'K10'],
      ['想查低自尊如何改变自我评价，也想查感到孤独时有哪些办法重新接触别人。', 'K15', 'K7'],
      ['最近工作压力大，睡前也在处理工作。想知道下班如何设限，还有怎么调整作息。', 'K8', 'K2'],
      ['可以同时讲讲如何观察自己快发火的迹象和怎样面对一遇挫就全盘否定的想法吗？', 'K14', 'K6'],
      [
        '我躺到半夜还醒着，白天做事就乱。能介绍睡眠相关的知识，顺便讲讲怎么把问题拆小？',
        'K2',
        'K10',
      ],
      [
        '我最近在经历失去，希望了解哀伤。另一个问题是怎样照顾自己，尤其是情绪低落的时候。',
        'K13',
        'K1',
      ],
      [
        '在朋友面前我不敢说自己的优点。我想先了解低自尊，再了解心理咨询的目标是怎么定的。',
        'K15',
        'K11',
      ],
      ['突然没了说话的人，怎样慢慢恢复社交？我还想了解持续紧张对日常学习的影响。', 'K7', 'K12'],
      ['朋友受挫却不愿讲，我想知道如何陪在他身边，也想了解我自己发火前身体的预兆。', 'K5', 'K14'],
      [
        '明明考核过去了还一直绷着，和临考前的压力有哪些不同？有没有处理反复担心的介绍？',
        'K9',
        'K3',
      ],
      [
        '平时哪些小事能提升幸福感？如果想跟专业人士谈谈，初次去心理服务机构前要准备哪些问题？',
        'K4',
        'K16',
      ],
    ]
const cases = [
  ...queries.flatMap(([expected, a, b]) => [
    { text: a, expected, group: 'literal' },
    { text: b, expected, group: 'indirect' },
  ]),
  ...unrelated.map((text) => ({ text, expected: [] as string[], group: 'unrelated' })),
  ...checkQueries.map(([text, expected]) => ({
    text,
    expected,
    group: expected.length ? 'additional' : 'additionalNegative',
  })),
  ...paired.map(([text, a, b]) => ({ text, expected: [a, b], group: 'twoTopics' })),
]
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
if (validation)
  assert.equal(
    sha(readFileSync('evaluation/persistent/validation-rag.ts')),
    '7025a57b54fcc9d17e946b74ed47d4f430c46a9515df5588b64840980004f290',
  )
const config = {
  validation,
  objective:
    'Rerank only the eligible pool. Maximize coverage of explicit dual questions within 2 or 3 cards while preserving single-query top-1, top-3 and no-match behavior.',
  methods: rankingMethods,
  vectorWeight: 0.7,
  mmrLambda: 0.7,
  coverageWeight: 0.5,
  followUp:
    'tagCoverage was added after observing aggregate metrics for the first five variants. routed adds an explicit dual-request condition after observing the aggregate change in MRR. Same fixtures. Both are exploratory.',
  scope:
    'Authored Chinese retrieval probes, same verified public corpus. A document ID match does not establish entailment or therapeutic quality.',
  metrics:
    'Single: any acceptable source. Multi: distinct target documents, coverage=matched topics/(2*N). Overlap=mean pairwise Jaccard of card texts for queries returning >=2 cards. Bytes=serialized publicCard array in UTF-8. Neither token billing nor response latency.',
  examples: sha(JSON.stringify(cases)),
  code: Object.fromEntries(
    [
      'server/evidence-ranking.ts',
      'server/knowledge.ts',
      'evaluation/persistent/ranking.ts',
      'server/projection.ts',
      'server/encoder.ts',
    ].map((p) => [p, sha(readFileSync(p))]),
  ),
}
assert.equal(new Set(cases.map((x) => x.text)).size, cases.length)
const url = new URL(process.env.DATABASE_URL!)
assert.equal(url.port, '18464')
assert(['127.0.0.1', 'localhost'].includes(url.hostname))
assert.equal(url.pathname, '/havenmind_v3')
try {
  const result = await tx(async (c) => {
    await q('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY', [], c)
    const rows = await q(
      'SELECT id,doc,data,md5(embedding::text) AS vector_stamp FROM knowledge WHERE active ORDER BY id',
      [],
      c,
    )
    assert.equal(rows.length, await verifyCatalog())
    assert.deepEqual(new Set(rows.map((x) => x.doc)), new Set(cards.map((row) => row.id)))
    assert(rows.every((r) => r.vector_stamp))
    const docs = new Set(rows.map((x) => x.doc))
    const tags = new Map<string, string>(rows.map((x) => [x.id, x.data.tags]))
    type Ranking = {
      method: (typeof rankingMethods)[number]
      ids: string[]
      rank: number
      hit2: number
      hit3: number
      overlap: number | null
      bytes: number
    }
    const runs: ((typeof cases)[number] & { rankings: Ranking[]; available: string[] })[] = []
    for (const { text, expected, group } of cases) {
      assert(expected.every((id) => docs.has(id)))
      const lex = lexical(rows, text)
      const dense = (
        await q(
          'SELECT id,1-(embedding <=> $1::vector) AS score FROM knowledge WHERE active AND embedding IS NOT NULL ORDER BY embedding <=> $1::vector,id LIMIT 12',
          [await encode(text, true)],
          c,
        )
      )
        .map((x) => ({ id: String(x.id), score: Number(x.score) }))
        .filter((x) => x.score > 0.5)
      // Empty semantic matches trigger the existing abstention rule; never recover
      // a rejected source by changing the ordering formula.
      const pool = dense.length
        ? rankKnowledge(rows, text, lex, dense, 'hybrid', 'bypass', true, 16)
        : []
      const control = dense.length ? rankKnowledge(rows, text, lex, dense, 'hybrid') : []
      assert.deepEqual(pool.slice(0, 3), control)
      const available = pool.map((r) => r.doc)
      assert.equal(new Set(available).size, pool.length)
      const rankings = rankingMethods.map((method) => {
        const selected = selectEvidence(pool, lex, dense, method, text, tags)
        assert.equal(selected.length, Math.min(3, pool.length))
        assert(selected.every((p) => pool.includes(p)))
        if (method === 'current') assert.deepEqual(selected, control)
        const ids = selected.map((r) => r.doc)
        const hits = (count: number) =>
          ids.slice(0, count).filter((id) => expected.includes(id)).length
        const rank = ids.findIndex((id) => expected.includes(id)) + 1
        return {
          method,
          ids,
          rank,
          hit2: hits(2),
          hit3: hits(3),
          overlap: meanOverlap(selected),
          bytes: Buffer.byteLength(JSON.stringify(selected.map(publicCard))),
        }
      })
      runs.push({ text, expected, group, available, rankings })
    }
    const metrics = rankingMethods.map((method, i) => {
      const by = (groups: string[]) =>
        runs.filter((r) => groups.includes(r.group)).map((r) => r.rankings[i])
      const one = by(['literal', 'indirect', 'additional'])
      const two = by(['twoTopics'])
      const negative = by(['unrelated', 'additionalNegative'])
      const overlapCases = two.filter((r) => r.overlap !== null)
      const single = (part: typeof one) => ({
        n: part.length,
        hit1: part.filter((r) => r.rank === 1).length,
        hit3: part.filter((r) => r.rank).length,
        mrr: part.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / part.length,
      })
      return {
        method,
        ...single(one),
        additional: single(by(['additional'])),
        negatives: negative.length,
        falseRetrieval: negative.filter((r) => r.ids.length).length,
        dualN: two.length,
        dualAll2: two.filter((r) => r.hit2 === 2).length,
        dualAll3: two.filter((r) => r.hit3 === 2).length,
        dualRecall2: two.reduce((s, r) => s + r.hit2, 0) / (2 * two.length),
        dualRecall3: two.reduce((s, r) => s + r.hit3, 0) / (2 * two.length),
        dualOverlapN: overlapCases.length,
        dualOverlap: overlapCases.length
          ? overlapCases.reduce((s, r) => s + (r.overlap ?? 0), 0) / overlapCases.length
          : null,
        meanSingleBytes: one.reduce((s, r) => s + r.bytes, 0) / one.length,
        meanDualBytes: two.reduce((s, r) => s + r.bytes, 0) / two.length,
        top2DualGains: runs.filter(
          (r) => r.group === 'twoTopics' && r.rankings[i].hit2 > r.rankings[0].hit2,
        ).length,
        top2DualLosses: runs.filter(
          (r) => r.group === 'twoTopics' && r.rankings[i].hit2 < r.rankings[0].hit2,
        ).length,
      }
    })
    const ceiling = runs.filter(
      (r) => r.group === 'twoTopics' && r.expected.every((id) => r.available.includes(id)),
    ).length
    return { config, catalog: sha(JSON.stringify(rows)), dualAllPossible: ceiling, metrics, runs }
  })
  writeFileSync(
    validation ? runFile('ranking-validation.json') : runFile('ranking.json'),
    JSON.stringify(result, null, 2) + '\n',
  )
  console.log('Dual-topic pairs both admitted:', result.dualAllPossible, '/', paired.length)
  for (const r of result.metrics) console.log(JSON.stringify(r))
} finally {
  await db.end()
}
