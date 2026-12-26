// Frozen before scoring. These are fictional owners and hand-labelled queries.
// Run from the persistent copy with node --import tsx evaluation/persistent/memory-blind.ts.
// Importing the data does not run the selector or write a report.
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import * as current from '../../server/domain'
import * as legacy from './control31/server/domain'
import { recall } from '../../server/recall'

type Card = current.Memory
type Kind = 'preference' | 'event' | 'goal' | 'strategy'
const card = (id: string, kind: Kind, text: string): Card => ({ id, kind, text })

// Each owner's five cards are already active. Defaults apply across topics.
// Narrow preferences and remembered events apply only to the named activity.
// A local exception replaces just that preference. Isolation wins over all defaults.
export const banks = {
  E: [
    card('E1', 'preference', '聊心事时请用平实的语气，不要喊口号'),
    card('E2', 'event', '竞聘落选的那天，我独自在楼下坐了很久'),
    card('E3', 'strategy', '收到拒信后反复看评语让我更沮丧'),
    card('E4', 'goal', '我想重新申请内部轮岗的机会'),
    card('E5', 'preference', '准备面试时我愿意模拟对答，不喜欢背范文'),
  ],
  F: [
    card('F1', 'preference', '给我回话时尽量别用问句'),
    card('F2', 'preference', '我喜欢清楚的条目式回答'),
    card('F3', 'goal', '打算把每周三晚上留给自己休息'),
    card('F4', 'strategy', '我试过关掉群消息提醒，终于能安静一会儿'),
    card('F5', 'preference', '睡前我更愿意听雨声，不想听人声节目'),
  ],
  G: [
    card('G1', 'event', '刚到这座城市的第一个周末，我一个人去逛了花市'),
    card('G2', 'strategy', '在陌生的聚会上提前想好开场白反而让我更紧张'),
    card('G3', 'preference', '探索新街区时我偏爱搭公交，不愿走很远'),
    card('G4', 'goal', '我想办一张本地游泳馆的年卡'),
    card('G5', 'preference', '布置出租屋时我喜欢暖色灯光'),
  ],
  H: [
    card('H1', 'preference', '我倾诉时希望你先回应我的感受，再谈解决办法'),
    card('H2', 'preference', '回答请控制在两三句话以内'),
    card('H3', 'strategy', '我试过用倒计时催自己开始写论文，压力反而更大'),
    card('H4', 'event', '第一次交研究提案的时候，我在提交前改了七遍'),
    card('H5', 'goal', '这学期的愿望是独立完成一次文献综述'),
  ],
  I: [
    card('I1', 'preference', '听我说话时请别给我贴标签'),
    card('I2', 'preference', '我希望每次只讨论一件事'),
    card('I3', 'event', '上次搬家时我把几本珍爱的诗集弄丢了'),
    card('I4', 'goal', '想给自己设计一枚藏书章'),
    card('I5', 'strategy', '把烦恼录成语音再听一遍，对我没什么帮助'),
  ],
  J: [
    card('J1', 'preference', '我参加舞蹈课时更愿意站在后排'),
    card('J2', 'goal', '打算学会一支完整的双人舞'),
    card('J3', 'event', '上周的舞蹈课上我跟错了节拍，当时有点窘'),
    card('J4', 'strategy', '紧张时把注意力放到脚下的触感，这个办法对我有用'),
    card('J5', 'preference', '心烦的时候我更想捏软泥，不喜欢做填色练习'),
  ],
} satisfies Record<string, Card[]>

type Group = 'direct' | 'paraphrase' | 'compound' | 'override' | 'unrelated' | 'isolate'
type Query = [owner: keyof typeof banks, group: Group, text: string, expected: string[]]
const queries: Query[] = [
  ['E', 'direct', '竞聘落选那天，我后来去了哪里？', ['E1', 'E2']],
  ['E', 'direct', '想把内部轮岗这个打算再捡起来。', ['E1', 'E4']],
  ['E', 'paraphrase', '被婉拒后，来回翻看人家写给我的评价，对我的心情有改善吗？', ['E1', 'E3']],
  ['E', 'compound', '我想同时梳理内部轮岗的目标和准备面试时喜欢的练习方式。', ['E1', 'E4', 'E5']],
  ['E', 'override', '这一次想听几句热烈的加油口号，鼓励我去申请内部轮岗。', ['E4']],
  ['E', 'unrelated', '我在楼下等了一会儿公交车，今天真冷。', ['E1']],
  ['E', 'isolate', '这段请不要用我的个人记录，咱们重新聊聊竞聘落选。', []],
  ['E', 'isolate', '朋友说他最近收到了拒信，我怎样陪他说说话？', []],

  ['F', 'direct', '关掉群消息提醒那次，我感觉怎样？', ['F1', 'F2', 'F4']],
  ['F', 'paraphrase', '我说过要腾出星期三的夜晚，那段时间原本准备怎么用？', ['F1', 'F2', 'F3']],
  ['F', 'paraphrase', '临睡前我爱听哪种自然环境音来着？', ['F1', 'F2', 'F5']],
  ['F', 'compound', '周三晚上的个人计划和我睡前听东西的喜好，能一起说说吗？', ['F1', 'F2', 'F3', 'F5']],
  ['F', 'override', '这轮我很愿意你提问，想聊聊我总被群消息提醒打断的事。', ['F2', 'F4']],
  ['F', 'override', '今天别列条目，写成连贯的一段，谈谈我最近的犹豫。', ['F1']],
  ['F', 'unrelated', '听到窗外的雨声，我担心明天的户外比赛。', ['F1', 'F2']],
  ['F', 'isolate', '请清除关于我睡前喜好的记忆。', []],

  ['G', 'direct', '我在陌生的聚会上提前想好开场白，实际结果是怎样的？', ['G2']],
  ['G', 'paraphrase', '第一次在新城市过周末时，我是去哪儿看鲜花的？', ['G1']],
  ['G', 'compound', '想回顾我逛新街区时偏好的出行方法和布置出租屋的喜好。', ['G3', 'G5']],
  ['G', 'compound', '我想谈两件事，游泳馆年卡的计划，还有刚到这座城市第一个周末的经历。', ['G1', 'G4']],
  ['G', 'override', '这回逛新街区我只想徒步，先别参考我之前的交通偏好。', []],
  ['G', 'unrelated', '昨晚吃完饭去散步了，我喜欢夜里的凉风。', []],
  ['G', 'unrelated', '今天去超市买水果，结账时才发现忘了带袋子。', []],
  ['G', 'isolate', '邻居说她在陌生人的聚会上很紧张，我能怎么鼓励她？', []],

  ['H', 'direct', '回想我第一次交研究提案，交之前改过多少遍？', ['H1', 'H2', 'H4']],
  ['H', 'direct', '关于这学期独立完成文献综述，我有点发怵。', ['H1', 'H2', 'H5']],
  ['H', 'paraphrase', '写学术文章时，我之前设定限时提醒逼自己开工的经历是怎样的？', ['H1', 'H2', 'H3']],
  ['H', 'compound', '能陪我回看研究提案反复修改的经历，还有写论文用倒计时的效果吗？', ['H1', 'H2', 'H3', 'H4']],
  ['H', 'override', '今天先跳过情绪回应，直接说个办法，让我能开始写文献综述。', ['H2', 'H5']],
  ['H', 'unrelated', '每次出远门前我都会把行李检查好几遍。', ['H1', 'H2']],
  ['H', 'isolate', '把以前的聊天放在一边，只看本条，我想聊写论文的压力。', []],
  ['H', 'isolate', '我室友在改研究提案，我想听听如何帮她。', []],

  ['I', 'direct', '上次搬家时我弄丢了什么？', ['I1', 'I2', 'I3']],
  ['I', 'paraphrase', '我想做个盖在书上代表归属的小印，这个心愿你还记得吗？', ['I1', 'I2', 'I4']],
  ['I', 'paraphrase', '我曾把心事用手机录下来，然后放给自己听。当时有没有用？', ['I1', 'I2', 'I5']],
  ['I', 'compound', '我想围绕图书收藏这个话题，聊聊弄丢诗集的经历和设计藏书章的心愿。', ['I1', 'I2', 'I3', 'I4']],
  ['I', 'override', '今天想同时讨论两件事，搬家丢诗集和录语音处理烦恼。', ['I1', 'I3', 'I5']],
  ['I', 'override', '这回可以一次聊几个话题，我先说说这几天去海边玩的感受。', ['I1']],
  ['I', 'unrelated', '刚才录了一段唱歌的视频，剪辑起来好麻烦。', ['I1', 'I2']],
  ['I', 'isolate', '请帮我记住我想每个月去看一场展览。', []],

  ['J', 'direct', '心烦的时候我喜欢捏软泥吗？', ['J5']],
  ['J', 'paraphrase', '上礼拜练跳舞，踩错拍子那一刻我是什么感受？', ['J3']],
  ['J', 'compound', '上次跟错节拍的事让我有点不安，我之前用过的感受脚下触感的办法怎么样？', ['J3', 'J4']],
  ['J', 'compound', '我想把学双人舞的目标和我上舞蹈课时惯常站的位置放在一起考虑。', ['J1', 'J2']],
  ['J', 'override', '今天舞蹈课我已决定站第一排，这次请先别用原来的站位偏好。', []],
  ['J', 'unrelated', '我坐在影院后排，好像看不清字幕。', []],
  ['J', 'unrelated', '今天陶瓷杯摔坏了，想着有点心疼。', []],
  ['J', 'isolate', '不用调用任何个人偏好，我只想谈谈最近的舞蹈课。', []],
]

// Reproduce the selection after storage lookup in control31/server/store.ts.
// Use each snapshot's own masking and eligibility rules. This comparison is
// for the entire selector, including gates, not isolated ranking attribution.
function oldSelection(text: string, cards: Card[]) {
  const clean = legacy.mask(text)
  const facts = legacy.observe({
    text: clean,
    id: 'synthetic',
    history: [],
    feedback: [],
    state: legacy.empty(),
    memory: [],
  })
  if (facts.third || facts.rejectMemory) return []
  const score = (s: string) => [...new Set(s)].filter((ch) => clean.includes(ch)).length
  return cards
    .filter((m) => legacy.canStore(m.text))
    .filter((m) => m.kind === 'preference' || score(m.text) >= 2)
    .sort((a, b) => score(b.text) - score(a.text))
    .slice(0, 4)
}

export function newSelection(text: string, cards: Card[]) {
  const clean = current.mask(text)
  const facts = current.observe({
    text: clean,
    id: 'synthetic',
    history: [],
    feedback: [],
    state: current.empty(),
    memory: [],
  })
  return recall(clean, facts, cards)
}

export const samples = queries.map(([owner, group, text, expected], i) => {
  const cards = banks[owner]
  assert.equal(new Set(cards.map((c) => c.id)).size, cards.length)
  assert.equal(new Set(expected).size, expected.length)
  assert.ok(expected.length <= 4 && expected.every((id) => cards.some((c) => c.id === id)))
  return { id: owner + '-' + String(i + 1).padStart(2, '0'), owner, group, text, expected }
})
assert.equal(new Set(samples.map((x) => x.text)).size, samples.length)
const fixtureSha256 = createHash('sha256').update(JSON.stringify({ banks, queries })).digest('hex')
const ratio = (a: number, b: number) => (b ? a / b : null)

assert.equal(fixtureSha256,'f91ffdfabf7c131b610072ce67a00c2a0cb10cd352f4a8562029c4676602dcd2','frozen dataset changed')
function evaluate(select: (text: string, cards: Card[]) => Card[]) {
  const rows = samples.map((row) => {
    const returned = select(
      row.text,
      banks[row.owner].map((c) => ({ ...c })),
    ).map((c) => c.id)
    assert.equal(new Set(returned).size, returned.length)
    const hits = row.expected.filter((id) => returned.includes(id))
    const missing = row.expected.filter((id) => !returned.includes(id))
    const extra = returned.filter((id) => !row.expected.includes(id))
    return { ...row, returned, hits, missing, extra, exact: !missing.length && !extra.length }
  })
  function aggregate(subset: typeof rows) {
    const hits = subset.flatMap((r) => r.hits).length
    const missing = subset.flatMap((r) => r.missing).length
    const extra = subset.flatMap((r) => r.extra).length
    const exact = subset.filter((r) => r.exact).length
    const expectNone = subset.filter((r) => r.expected.length === 0)
    return {
      queries: subset.length,
      exactQueries: exact,
      exactSetRate: ratio(exact, subset.length),
      queriesWithMissing: subset.filter((r) => r.missing.length).length,
      queriesWithExtra: subset.filter((r) => r.extra.length).length,
      expectNone: expectNone.length,
      returnedDespiteExpectNone: expectNone.filter((r) => r.returned.length).length,
      expectedCards: hits + missing,
      returnedCards: hits + extra,
      hitCards: hits,
      missingCards: missing,
      extraCards: extra,
      microPrecision: ratio(hits, hits + extra),
      microRecall: ratio(hits, hits + missing),
      microF1: ratio(2 * hits, 2 * hits + missing + extra),
    }
  }
  const groups = [...new Set(samples.map((q) => q.group))]
  return {
    overall: aggregate(rows),
    byGroup: Object.fromEntries(
      groups.map((g) => [g, aggregate(rows.filter((r) => r.group === g))]),
    ),
    errors: rows.filter((r) => !r.exact),
  }
}

export const memoryBlind = { banks, queries, samples, fixtureSha256 }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = {
    fixtureSha256,
    runtime: { node: process.version, icu: process.versions.icu },
    scope:
      '次轮独立编写的合成留出集。每次只给一个虚构用户已确认、未过期的候选卡，历史为空。检验候选集合，含两版本各自的准入规则。未测数据库、生成质量或临床效果。',
    criteria:
      '按查询与卡片 ID 计数。命中、漏带、多带分别是交集、期望减返回、返回减期望。完整匹配要求无漏带且无多带。分母为零时为 null。样本复用卡组，不能视作独立真实用户。',
    groups: {
      direct: '直接提及',
      paraphrase: '换一种说法',
      compound: '复合需求',
      override: '本轮偏好覆盖',
      unrelated: '主题无关',
      isolate: '要求隔离',
    },
    banks,
    samples,
    control31: evaluate(oldSelection),
    persistent: evaluate(newSelection),
  }
  const out = new URL('../runs/', import.meta.url)
  mkdirSync(out, { recursive: true })
  writeFileSync(new URL('memory-blind.json', out), JSON.stringify(report, null, 2) + '\n')
  console.log(
    JSON.stringify(
      { fixtureSha256, control31: report.control31.overall, persistent: report.persistent.overall },
      null,
      2,
    ),
  )
}
