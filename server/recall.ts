import { canStore, privateTurn, type Facts, type Memory } from './domain'

// The lexical path has no vector or remote dependency. These are communication settings,
// not general biographical preferences. Current instructions override saved ones.
const settings = {
  length:
    /简短|简洁|详细|精简|[长短](?:一?(?:点|些)|一点儿)|长篇|简明|说得[长短]|展开讲|多讲|多解释|详细点|多写|少写|别太长|别太短|长篇|短句|多说一点|长段落|整段话|长文/,
  asking:
    /[多少]问|[多少]提问|提问|追问|问问题|一次.{0,3}问题|问(?:我)?[一二三四五两几多0-9].{0,3}问题|连续问|连着问|别问|不要问|反问|问句|问题.{0,6}(?:一次|一起|都|全)|把问题.{0,5}(?:列|放)|(?:一次|同时|一起).{0,7}(?:问题|提问)/,
  approach:
    /倾听|建议|只听|先听|听我说|只想说|只想聊|跳过情绪|直接.{0,4}办法|不用安慰|只要办法|先别分析/,
  format: /分点|列点|列清单|用清单|表格|项目符号|分段|条目|列表|分条|连贯的|一整段|不用格式/,
  pace: /同时.{0,5}(?:聊|讨论|说|梳理|处理|讲)|一次.{0,5}(?:几|多|[两二三四五])(?:个|件)|多个话题|分别讨论/,
  address: /称呼|叫我|喊我|用.{0,3}[您你]/,
  reflection: /复述|重复我|回应我的|总结我|别概括|别转述|照搬|直接告诉我/,
  tone: /口吻|语气|书面语|口语化|正式点|正式的|随意点|轻松些|口号|贴标签|评判我|严肃点|请直接|请温柔|请幽默|换个风格|不要鼓励|说教|热情点|直接一点/,
}
import { globalStyle } from './privacy'
export const preferenceTopic = globalStyle
// Stored scope is a ceiling. A grammar upgrade cannot make an old topical card global.
export function activeStyle(m: Memory) {
  if (m.kind !== 'preference') return null
  const topic = preferenceTopic(m.text)
  return m.topic === undefined || m.topic === topic ? topic : null
}
const segmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' })
const stop = new Set(
  '上周 上回 这周 下周 上个月 之前 年底 参加 第一次 首次 活动 那种 方式 方法 一张 任务 做完 事情 东西 几天 一天 直到 充实 表格 清单 问题 忘了 忘记 分成 已经 认真 经常 觉得 出来 还有 位置 其实 开始 比较 可能 经历 打算 时候 只有 没有 有点 容易 身边 感觉 自己 希望 需要 事情 时候 之前 上次 这次 想要 最近 现在 以前 准备 练习 开始 今天 明天 有点 有些 昨天 已经 让我 感到 觉得 想想 怎么 如何 还有 因为 没有 知道 每次 每天 经常 好像 帮助 喜欢 想起 想到 一下 一点 有个 可以 不能 让我 办法 处理 状态 想说 不想 一直 还是 只有 这个 那个 非常 不要 我们 你们 他们 感觉 关于 努力 之间 很多 经历 感受 有时 希望 计划 有关 目标 总是 想过 以前 尝试 一次 想要 表达 那件 最近 真的 比较 不知'.split(
    ' ',
  ),
)
// Unambiguous paraphrases. Distinct from diagnosis or inferring someone's traits.
const concepts = [
  /睡眠|失眠|睡不[着好]|入睡|作息|早睡|熬夜|睡觉/,
  /职场|加班|工作|上班|下班/,
  /演讲|公开发言|上台发言/,
  /生气|发火|愤怒/,
  /散步|走一走|遛弯/,
  /考试|备考|应试/,
  /写日记|日记|写日志/,
  /旅行|旅游|出游/,
  /绘画|画画|画图/,
  /听歌|听音乐|音乐/,
  /通勤|上下班路|早高峰|晚高峰/,
  /自行车|单车|骑车/,
  /长跑|半马|马拉松|全马/,
  /慢跑|跑步|跑一跑|晨跑/,
  /求职|找工作|找份工作|应聘/,
  /面试|面谈岗位/,
  /开会|会议|例会/,
  /志愿者|志愿服务|义工/,
  /网课|线上课|在线课/,
  /复习|温习/,
  /拖延|拖到最后/,
  /深呼吸|呼吸练习|呼吸训练/,
  /正念|冥想/,
  /起床|早起|赖床/,
  /失恋|分手/,
  /笔记|记笔记/,
  /小组作业|团队作业/,
  /写计划|做计划|制订计划|制定计划/,
]
export function features(s: string) {
  const words = new Set<string>()
  concepts.forEach((re, i) => {
    if (re.test(s)) words.add('#' + i)
  })
  const normalized = s.normalize('NFKC').toLowerCase()
  // ICU splits many compounds into two individual ideographs. Recover adjacent
  // pairs only when neither side is a function word. Never match a single Hanzi.
  let single = ''
  for (const part of segmenter.segment(normalized)) {
    const t = part.segment
    if (
      part.isWordLike &&
      /^\p{Script=Han}$/u.test(t) &&
      !/[是的人我在要个有也不了给你到下会上那这都和再有没就对去能着为又把被做好还很不想得来先比说用跟让太多里时前别每事过次么一二三四五六七八九十]/.test(
        t,
      )
    ) {
      if (single && !stop.has(single + t)) words.add(single + t)
      single = t
    } else single = ''
    if (
      part.isWordLike &&
      t.length > 1 &&
      !stop.has(t) &&
      !/^[我你他她它咱](?:想|会|要|在|是|能|有|不|就|都|也|刚|对|没|最|的|说|把|正|还)$|^\d+$/.test(
        t,
      )
    ) {
      words.add(t)
      if (/^[\p{Script=Han}]{3,5}$/u.test(t)) {
        for (const chunk of [t.slice(0, 2), t.slice(-2)])
          if (!stop.has(chunk) && !/[我的了没会去是不想有你那这都在到个就时让每一]/.test(chunk))
            words.add(chunk)
      }
    }
  }
  return words
}
export function recall(text: string, facts: Facts, candidates: Memory[]) {
  if (privateTurn(facts) || facts.finish) return []
  const query = features(text)
  const seen = new Set<string>()
  const ranked: { card: Memory; score: number }[] = []
  for (const card of candidates) {
    if (!canStore(card.text)) continue
    const topic = activeStyle(card)
    const key = topic ?? card.text.normalize('NFKC').trim()
    if (seen.has(key)) continue
    seen.add(key)
    if (
      topic &&
      (settings[topic as keyof typeof settings].test(text) ||
        (topic === 'approach' && (facts.act || facts.listen || facts.knowledge)))
    )
      continue
    const overlap = [...features(card.text)].filter((w) => query.has(w))
    const score = topic ? 10 : overlap.reduce((n, w) => n + (w.startsWith('#') ? 2 : 1), 0)
    if (score > 0) ranked.push({ card, score })
  }
  return ranked
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((v) => v.card)
}

// No card is created, persisted, or promoted to a permanent profile by ranking.
// The style whitelist and this turn's override take precedence over similarity.
export type Related = { id: string; score: number }
export const asksForRecall = (text: string) =>
  /上次|之前|还记得|以前|记得我|说过|当时|曾经|曾把|提过|回顾|回忆|回想|我喜欢|习惯|计划|目标|那次|那天|提到过|有用吗|什么帮助|我当初|心愿|来着|对我.{0,5}(?:有用|有效|帮助)/.test(
    text,
  )
export function blendRecall(
  text: string,
  chosen: Memory[],
  eligible: Memory[],
  scores: Related[],
  policy: 'union' | 'confirm' | 'adaptive' | 'targeted' = 'targeted',
) {
  const settings = chosen.filter((m) => activeStyle(m))
  const local = chosen.filter((m) => !settings.includes(m))
  if (!scores.length) return chosen
  const exact = new Set(local.map((m) => m.id))
  const retrospective = asksForRecall(text)
  const pool = new Map(
    eligible.filter((m) => !activeStyle(m) && canStore(m.text)).map((m) => [m.id, m]),
  )
  const numeric = new Map(
    scores.filter((s) => Number.isFinite(s.score) && pool.has(s.id)).map((s) => [s.id, s.score]),
  )
  const ordered = [...pool].flatMap(([id, m]) => {
    const lex = exact.has(id)
    const similarity = numeric.get(id)
    if (similarity === undefined) return lex ? [{ m, value: 0.51 }] : []
    const accept =
      policy === 'union'
        ? lex || similarity >= 0.55
        : policy === 'confirm'
          ? similarity >= (lex ? 0.48 : 0.6)
          : policy === 'targeted'
            ? (lex && similarity >= 0.45) || (retrospective && similarity >= 0.55)
            : similarity >= (lex ? 0.45 : retrospective ? 0.55 : 0.62)
    return accept ? [{ m, value: similarity + (lex ? 0.08 : 0) }] : []
  })
  return [...settings, ...ordered.sort((a, b) => b.value - a.value).map((x) => x.m)].slice(0, 4)
}
