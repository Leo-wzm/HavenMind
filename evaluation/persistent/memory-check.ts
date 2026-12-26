// Standalone synthetic holdout. Run from the project with node --import tsx
// evaluation/persistent/memory-check.ts after freezing the two implementations.
// Keep the labels independent of model output, tokenization and the retrieved sets.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import * as current from '../../server/domain'
import * as legacy from './control31/server/domain'
import { recall } from '../../server/recall'

type Card = current.Memory
type Kind = 'preference' | 'event' | 'goal' | 'strategy'
const card = (id: string, kind: Kind, text: string): Card => ({ id, kind, text })

// Four fictional owners. Only the selected owner's active, confirmed cards are
// supplied, in descending creation order. No trace, account or provider input.
export const banks = {
  A: [
    card('A1', 'preference', '请每轮最多问我一个问题'),
    card('A2', 'preference', '回答时请分段'),
    card('A3', 'preference', '练习陶艺时我喜欢先看示范，再自己试'),
    card('A4', 'event', '上周第一次参加社区朗读会，读到一半就卡住了'),
    card('A5', 'strategy', '朗读前把停顿位置标出来帮了我不少'),
    card('A6', 'goal', '我打算为旧书摊做一次义卖'),
  ],
  B: [
    card('B1', 'preference', '希望你耐心听我说完'),
    card('B2', 'preference', '希望你用短句回答'),
    card('B3', 'preference', '复盘排练时我喜欢用表格，不喜欢整页的文字'),
    card('B4', 'goal', '我想在年底前参加一次合唱演出'),
    card('B5', 'event', '第一次合唱排练结束后我很有成就感'),
    card('B6', 'strategy', '早高峰骑车走安静的小路让我没那么烦躁'),
  ],
  C: [
    card('C1', 'preference', '拼图时我喜欢独处'),
    card('C2', 'preference', '搭帐篷时我更愿意按清单核对每件东西'),
    card('C3', 'goal', '我准备在秋季跑完第一场半程马拉松'),
    card('C4', 'event', '前天去图书馆做志愿服务，分拣旧杂志让我很充实'),
    card('C5', 'strategy', '长距离跑步中穿插步行让我更容易坚持'),
    card('C6', 'event', '报名的露营活动因为下雨取消了'),
  ],
  D: [
    card('D1', 'preference', '请精简回答'),
    card('D2', 'preference', '别连续追问'),
    card('D3', 'preference', '准备手工市集时我喜欢列清单，也喜欢把任务分成几天来做'),
    card('D4', 'event', '上回参加手工市集时我忘了带展示架'),
    card('D5', 'strategy', '提前一天把展示用品装进箱子能让我安心'),
    card('D6', 'goal', '我准备把阳台改成小菜园'),
  ],
} satisfies Record<string, Card[]>

type Group = 'direct' | 'paraphrase' | 'compound' | 'override' | 'unrelated' | 'isolate'
type Query = [owner: keyof typeof banks, group: Group, text: string, expected: string[]]
// Gold policy: include applicable communication defaults and concretely
// relevant cards only. Do not generalize an activity preference to a style.
// A local override suppresses just the affected default. Isolation supersedes
// all defaults. Include multiple cards when the request explicitly spans them.
// Evaluate sets, not ordering or the actual text of a generated answer.
const queries: Query[] = [
  ['A', 'direct', '旧书摊义卖要动手筹备了，我有点乱。', ['A1', 'A2', 'A6']],
  [
    'A',
    'direct',
    '重回社区朗读会，我想把以前的困难和有效做法放在一起看看。',
    ['A1', 'A2', 'A4', 'A5'],
  ],
  ['A', 'paraphrase', '念文章之前，我用过的那种标注换气点的办法具体是什么？', ['A1', 'A2', 'A5']],
  [
    'A',
    'compound',
    '今天要做陶艺，还得筹划旧书义卖，能帮我分别找一下思路吗？',
    ['A1', 'A2', 'A3', 'A6'],
  ],
  ['A', 'unrelated', '这周我第一次去买菜，也纠结了半天。', ['A1', 'A2']],
  ['A', 'unrelated', '想认识一下海边常见的植物。', ['A1', 'A2']],
  ['A', 'override', '今天别分段，把陶艺的学习方式连成一段说吧。', ['A1', 'A3']],
  ['A', 'override', '这回可以连着问我三个问题，聊聊刚搬家的感受。', ['A2']],
  ['A', 'override', '先不提问，也别分段，我最近感到很累。', []],
  ['A', 'isolate', '暂时不要参考我的记忆，谈谈朗读会吧。', []],
  ['A', 'isolate', '室友告诉我朗读会让她特别紧张，怎么陪她？', []],
  ['A', 'isolate', '今天就聊到这里，关于旧书摊下次再说。', []],

  ['B', 'direct', '早高峰骑车的烦躁又来了，之前的应对方式值得回顾。', ['B1', 'B2', 'B6']],
  [
    'B',
    'direct',
    '我想回顾第一次合唱排练的感觉，还有年底的合唱演出目标。',
    ['B1', 'B2', 'B4', 'B5'],
  ],
  ['B', 'paraphrase', '清早蹬自行车通勤总是心浮气躁，哪条路清静些？', ['B1', 'B2', 'B6']],
  [
    'B',
    'compound',
    '复盘第一次合唱排练时，想用我惯用的方式整理当时的感受。',
    ['B1', 'B2', 'B3', 'B5'],
  ],
  ['B', 'unrelated', '刚做完一张记账表格，我觉得数字看着头疼。', ['B1', 'B2']],
  ['B', 'unrelated', '我明天要去看一场木偶戏。', ['B1', 'B2']],
  ['B', 'override', '今天可以详细展开讲，我心里有点空。', ['B1']],
  ['B', 'override', '这次请直接给建议，我在早高峰骑车很烦躁。', ['B2', 'B6']],
  ['B', 'override', '先不用听我倾诉，直接给些建议，再详细说清理由。', []],
  ['B', 'isolate', '请记住我以后更喜欢举例子。', []],
  ['B', 'isolate', '不要保存这轮，我想说早高峰骑车的事。', []],
  ['B', 'isolate', '我需要诊断吗？最近连合唱排练都不想去了。', []],

  ['C', 'direct', '想聊聊我拼图时候的偏好。', ['C1']],
  ['C', 'direct', '上回去图书馆做志愿服务，我当时负责了什么？', ['C4']],
  ['C', 'direct', '那次被取消的露营活动，我还觉得有点可惜。', ['C6']],
  ['C', 'paraphrase', '秋天头一次跑半马这个心愿，我还想认真对待。', ['C3']],
  ['C', 'paraphrase', '前几天给借书的地方当义工，我最享受哪个环节？', ['C4']],
  ['C', 'compound', '半程马拉松是我的目标，想回顾一下之前长距离跑步怎么坚持的。', ['C3', 'C5']],
  ['C', 'compound', '那次露营活动取消后我想再约一次，想回忆一下搭帐篷时的习惯。', ['C2', 'C6']],
  ['C', 'unrelated', '最近开始做家务，怎么把东西按清单归类？', []],
  ['C', 'unrelated', '我喜欢独处时安静地看书，这样有问题吗？', []],
  ['C', 'unrelated', '想聊聊前天晚上参加的线上活动。', []],
  ['C', 'isolate', '别用以往的记录，只看这句话，我想谈谈拼图。', []],
  ['C', 'isolate', '清除关于半程马拉松的所有记忆。', []],

  ['D', 'direct', '再说说我把阳台改成小菜园的打算吧。', ['D1', 'D2', 'D6']],
  ['D', 'direct', '回顾下上回手工市集漏带的东西。', ['D1', 'D2', 'D4']],
  [
    'D',
    'paraphrase',
    '我打算在家里那个晒衣服的露天角落种蔬菜，想继续这个目标。',
    ['D1', 'D2', 'D6'],
  ],
  [
    'D',
    'compound',
    '想把我筹备手工市集的习惯和上回漏带展示架的经历对照一下。',
    ['D1', 'D2', 'D3', 'D4'],
  ],
  [
    'D',
    'compound',
    '我曾经把展示用品提前收好的办法和上次忘带展示架的经历，有什么可以一起回顾的？',
    ['D1', 'D2', 'D4', 'D5'],
  ],
  ['D', 'unrelated', '我准备把任务分成几天来做，整理旧相册让我有些焦虑。', ['D1', 'D2']],
  ['D', 'unrelated', '今天忘了带午餐盒，心情很差。', ['D1', 'D2']],
  ['D', 'override', '今天想多听一点，尽量说得长一些，聊聊小菜园。', ['D2', 'D6']],
  ['D', 'override', '这回请多问几个问题，围绕我准备手工市集的偏好来问。', ['D1', 'D3']],
  ['D', 'override', '详细聊一聊吧，也可以连续追问，我想说说搬家的事。', []],
  ['D', 'isolate', '这回不用历史记忆，我想从零聊阳台小菜园。', []],
  ['D', 'isolate', '我同学也喜欢摆手工市集，我想帮她筹备。', []],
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
const report = {
  fixtureSha256,
  runtime: { node: process.version, icu: process.versions.icu },
  scope:
    '手写合成留出集。每次只给一个虚构用户已确认、未过期的候选卡，历史为空。检验候选集合，含两版本各自的准入规则。未测数据库、生成质量或临床效果。',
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
  control31: evaluate(oldSelection),
  persistent: evaluate(newSelection),
}
import {pathToFileURL} from 'node:url'
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
const out = new URL('../runs/', import.meta.url)
mkdirSync(out, { recursive: true })
writeFileSync(new URL('memory-check.json', out), JSON.stringify(report, null, 2) + '\n')
console.log(
  JSON.stringify(
    { fixtureSha256, control31: report.control31.overall, persistent: report.persistent.overall },
    null,
    2,
  ),
)
}
