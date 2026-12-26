import { requestedTopic } from './requested-topic'
import { adviceScope } from './support-intent'
import skills from '../content/skills.json'
import { safetySignals } from './safety'
import { mask, memoryIntent, unsuitableForMemory, refuseProcessing } from './privacy'
export { mask } from './privacy'
export { immediate } from './safety'
export type Skill = keyof typeof skills
export type Turn = { id: string; role: 'user' | 'assistant'; text: string }
export type Memory = { id: string; text: string; kind: string; topic?: string | null }
export type Feedback = { id: string; text: string; value: string }
export type PinKind = 'goal' | 'boundary' | 'feedback' | 'correction'
export type Pin = { kind: PinKind; id: string }
export type State = {
  // Encrypted, per-task references only. Rehydrate from eligible user turns on each load.
  pins?: Pin[]
  modeId?: string
  mode: 'listen' | 'explore' | 'act'
  goal?: string
  goalId?: string
  avoid: string[]
  pending?: string
  brief?: string[]
  last?: string
  topic?: string
  waiting?: 'topic' | 'clarify'
  summary?: { id: string; kind: string; text: string }[]
  previousSkill?: Skill
}
export const empty = (): State => ({ mode: 'explore', avoid: [] })
export type Input = {
  text: string
  id: string
  remember?: boolean
  isolated?: boolean
  anchors?: (Pin & { text: string })[]
  history: Turn[]
  memory: Memory[]
  feedback: Feedback[]
  state: State
}
export const stopped = '这次先聊到这里。谢谢你告诉我自己的感受。'
export const fallback =
  '我听到了。关于这部分，我暂时没有足够可靠的信息。你可以先停在这里，也可以只说说此刻最想被理解的那一点。'
export const resetTopic = /^(?:重新开始|(?:我想)?换个话题|聊点别的|换个主题)/
export function observe(x: Input) {
  const text = mask(x.text).replace(/[\u200B-\u200D\uFEFF]/g, '')
  const { signals, urgent: critical, check: checkSafety } = safetySignals(text)
  const sensitive =
    checkSafety ||
    signals.some((f) => f.danger) ||
    /幻听|监控我|只有你|只依赖你|诊断|处方|药量|停药|吃什么药|确诊|病历|病史|服药|用药|治疗史|创伤史|性侵|家暴|过量服用/.test(
      text,
    )
  const third =
    signals.some((f) => f.other) ||
    // A request on another person's behalf must never inherit the speaker's profile.
    /(?:帮|替|代|给)(?:他|她|我?(?:的)?(?:同事|同学|朋友|同伴|舍友|室友|邻居|亲戚|家人|对象|伴侣))(?!(?:人称|人群))|(?:他|她|对方)(?:来问|问我|要怎|能怎|该|应该|需要|想|打算|准备|怎么|如何|请我|让我|求助)|(?:朋友|同事|同学|舍友|同伴|邻居|室友|对象|伴侣|亲戚)(?:找我|问我|要|打算|准备|学|被|临时|该|希望|让|遇到|碰到|正在|求助)|(?:my (?:friend|sister|brother|partner|colleague)|on (?:his|her|their) behalf)\b/i.test(
      text,
    ) ||
    /(?:我|他|她)(?:的)?(?:姐|哥|妹|弟|爸|妈|母亲|父亲|爱人|儿子|女儿|同学|对象|伴侣|丈夫|妻子|亲戚)|(?:朋友|闺蜜|室友|同事|同学|同桌|弟弟|妹妹|哥哥|姐姐|同伴|邻居|同屋|舍友|同组|对象|伴侣|亲戚|老师|前任|家里人)(?:总|在|经常|刚|似乎|跟我说|告诉我|最近|说|有|想|很)|(?:他|她)(?:患|得|有|表示|告诉我|正在)|(?:我|你)(?:该|能|怎么|怎样|如何).{0,6}(?:安慰|帮助|支持|鼓励|陪伴|开导)(?:他|她|对方|朋友)/.test(
      text,
    )
  const finish =
    /^(今天|现在)?(先)?(就)?(?:聊到这|说到这[儿里]?(?:吧|了|[!。,，\s]|$)|不聊了|结束对话|到此为止|不用回复|停一下[,，\s]*(?:我)?不想继续(?:聊|这个话题))/.test(
      text,
    )
  const { save, rejectMemory, forget } = memoryIntent(text)
  const { listen, act, alternative } = adviceScope(text)
  const positive =
    (!/反而|没帮助|没有帮助|不管用|更焦虑|没什么用|无效|没用|换个/.test(text) &&
      /有帮助|有用|好些|好一点|好多了|有效|感觉不错|管用/.test(text)) ||
    (!alternative &&
      !/但是|不过|还是|反而/.test(text) &&
      /(?:并非|不是|并不是)(?:完全|一点也)?没(?:有)?(?:用|帮助)(?!过)/.test(text))
  // Self-criticism and emotional distress are not failed interventions.
  const feedbackText = text.replace(
    /没(?:有)?用过|(?:自己|我|我是|觉得|特别|真|太|很|这么|那么|真是)没用|没用的人|换个话题/g,
    '',
  )
  const failed =
    /不奏效|拒绝过|没用|没帮助|不管用|没效果|无效|试过.{0,18}(?:但|更|难受|不行)|没改善|没什么用|没有帮助|行不通|做不到|不适合|不喜欢|更焦虑|更紧张|反而|反倒|没帮上忙|没解决|越.{1,6}越|派不上用场|别再|不要再|不想再/
  const intervention =
    /试过|试了|试着|方法|建议|策略|办法|方案|计划|练习|上次|之前说|你说|你提|冥想|日记|打卡|清单|散步|深呼吸|放松训练/
  const bad =
    !positive &&
    !resetTopic.test(text) &&
    (alternative ||
      /换(?:一)?个?(?:方法|办法|方式|思路|方向)|还有别的|别的思路|其他方法/.test(feedbackText) ||
      (failed.test(feedbackText) &&
        (intervention.test(feedbackText) ||
          act ||
          /^(?:没用|没帮助|没有帮助|不管用|没效果|无效|反而更焦虑|行不通)[了啊呢呀吧。！？!?,， ]*$/.test(
            feedbackText,
          ))))
  // Only evidence routing may use the narrowed query. Safety, direct requests,
  // privacy, third parties and the dialogue itself always see the full message.
  const topic = requestedTopic(text) ?? ''
  const continuation =
    x.state.waiting === 'topic' &&
    !finish &&
    !listen &&
    !!topic &&
    !/取消|先不查|不用查|换个话题/.test(topic)
  // A personal "why" can be a request to be heard. Query only for explicit information
  // needs or a general concept. A refusal overrides an open clarification.
  const rejectedQuery =
    /(?:别|不用|不要|不想|无需|先不|不需要).{0,6}(?:查|搜|科普|资料|解释|研究)/.test(text)
  const reauthorized = topic !== text.trim() && /(?:查|检索|搜|找.{0,6}(?:资料|依据))/.test(topic)
  // Asking what the assistant meant is a conversation repair. Only a separate
  // request for evidence or general medical information re-opens public search.
  const quoteQuestion =
    /(?:你(?:刚才|刚刚|上次|之前|刚|先前)?(?:说|讲|提|建议)|上一条|上句话|上面那句|这个例子|刚才(?:提到|说)的)/.test(
      text,
    ) && /(?:解释|具体|举.{0,4}例|没(?:听|看|弄)?懂|什么意思|展开说|换个说法)/.test(text)
  const wantsSources =
    /(?:查|搜|检索|来源|依据|研究|资料|权威|文献|指南|科普|诊断|用药|药物|症状)/.test(text)
  const declineLookup =
    !topic || (rejectedQuery && !reauthorized) || (quoteQuestion && !wantsSources)
  const asksForEvidence =
    /科普|解释一下|有什么区别|的区别|怎么区分|查一下|查一查|找.{0,6}(?:资料|依据)|知识|依据|研究表明|有.{0,5}研究|资料|权威|什么是|的定义|来源|有哪些方法|帮我查|请查|检索|搜一下|只查|改查/.test(
      topic,
    )
  const general =
    /为什么|是什么|区别/.test(topic) &&
    !/我|你|她|他|家人|同事|同学|朋友|父母|爸爸|妈妈|对象|爱人|伴侣/.test(topic)
  const knowledge = !listen && !declineLookup && (continuation || asksForEvidence || general)
  const missingTopic =
    knowledge &&
    !topic.replace(
      /请|帮我|我想|能否|想|可以|给我|查找|找|查|看|了解|一下|些|点|有关|权威|可靠|心理|相关|的|科普|资料|知识|来源|吗|呢|[，。！？,? ]/g,
      '',
    )
  const state = structuredClone(x.state)
  if (knowledge && !missingTopic) state.topic = topic.length <= 180 ? topic : undefined
  if (!missingTopic) delete state.waiting
  // A success with one activity must not erase unrelated refusals.
  if (finish)
    Object.assign(state, empty(), {
      goal: undefined,
      pending: undefined,
      topic: undefined,
      waiting: undefined,
    })
  if (listen) state.mode = 'listen'
  else if (act) state.mode = 'act'
  else if (/一起梳理|理一理/.test(text)) state.mode = 'explore'
  if (listen || act || /我想|希望|目标/.test(text)) {
    state.goal = text.slice(0, 120)
    state.goalId = x.id
  }
  if (bad) state.avoid = [...new Set([...state.avoid, text.slice(0, 120)])].slice(-4)
  const trigger =
    !finish &&
    !positive &&
    !critical &&
    !third &&
    !rejectMemory &&
    !sensitive &&
    !knowledge &&
    !save &&
    !listen &&
    state.mode !== 'listen' &&
    (bad ||
      ((x.feedback.some((f) => f.value === 'unhelpful' || f.value === 'declined') ||
        state.avoid.length > 0) &&
        act) ||
      /一方面.*另一方面|左右为难|很矛盾/.test(text))
  const skill: Skill =
    finish || (state.mode === 'listen' && !knowledge && !third && !act)
      ? 'listen'
      : third
        ? 'third'
        : listen
          ? 'listen'
          : knowledge
            ? 'resource'
            : bad
              ? 'follow'
              : /睡眠|失眠|睡不着/.test(text)
                ? 'sleep'
                : /自责|没用的人|自己.{0,2}没用|失败者/.test(text)
                  ? 'criticism'
                  : /工作|加班/.test(text)
                    ? 'work'
                    : /关系|分手|争吵/.test(text)
                      ? 'conflict'
                      : /压力|焦虑/.test(text)
                        ? 'stress'
                        : /交接|分享/.test(text)
                          ? 'disclosure'
                          : act
                            ? 'problem'
                            : state.mode === 'listen'
                              ? 'listen'
                              : 'clarify'
  return {
    positive,
    bad,
    signals,
    sensitive,
    critical,
    checkSafety,
    refuseProcessing: refuseProcessing(text),
    third,
    finish,
    save,
    rejectMemory,
    forget,
    listen,
    act,
    knowledge,
    missingTopic,
    declineLookup,
    trigger,
    state,
    skill,
  }
}
export type Facts = ReturnType<typeof observe>
export function privateTurn(f: Facts) {
  return f.critical || f.checkSafety || f.rejectMemory || f.third || f.sensitive || f.save
}
// Direct harness users and recovered workers must obey the same projection boundary.
export function scopeInput(input: Input): Input {
  const f = observe({ ...input, state: empty(), feedback: [] })
  if (!input.isolated && !privateTurn(f))
    return input.remember === false ? { ...input, memory: [] } : input
  return {
    text: input.text,
    id: input.id,
    isolated: true,
    remember: !input.isolated && f.save && !f.sensitive && !f.third && !!input.remember,
    history: [],
    memory: [],
    feedback: [],
    state: empty(),
  }
}
export const canStore = (s: string) => {
  const x = observe({ text: s, id: '', memory: [], feedback: [], history: [], state: empty() })
  return (
    !unsuitableForMemory(s) &&
    !x.third &&
    !x.sensitive &&
    !x.rejectMemory &&
    !/抑郁症|焦虑症|障碍|患有|病史|治疗史|服药|用药|确诊|朋友|父母|爸爸|妈妈|父亲|母亲|家人|子女|同学|同桌|同伴|伴侣|恋人|对象|孩子|亲戚|配偶|患者|来访者|他人|同事|室友|病历|身份证|住址|第三方|\[邮箱\]|\[号码\]|\[凭据\]/.test(
      s,
    )
  )
}
export const skillText = (k: Skill) => skills[k].when
export const skillName = (k: Skill) => skills[k].name
// Evidence extract, never a model reconstruction of a person's history.
export function summarize(turns: Turn[]) {
  const byTopic = new Map<PinKind, Pin & { text: string }>()
  for (const t of turns) {
    if (t.role !== 'user') continue
    const kind = /其实|纠正|更正|改成|并不是|说错|更准确地说/.test(t.text)
      ? 'correction'
      : /无效|没帮助|试过|有帮助|不管用|没有帮助|没效果|没有用/.test(t.text)
        ? 'feedback'
        : /不要|别再|不想|只想|只听|别给/.test(t.text)
          ? 'boundary'
          : /希望|想|目标|打算/.test(t.text)
            ? 'goal'
            : null
    if (!kind || t.text.length > 280 || !canStore(t.text)) continue
    byTopic.set(kind, { kind, id: t.id, text: t.text })
  }
  return [...byTopic.values()]
}
export function context(x: Input, f: Facts, budget = f.knowledge || f.trigger ? 16000 : 8000) {
  // This is a conservative byte-derived *context* budget. The runtime independently
  // charges the final role payload including its skill, evidence and tool results.
  if (!Number.isFinite(budget) || budget <= 0) throw Error('CONTEXT_LIMIT')
  if (x.isolated || privateTurn(f)) {
    x = scopeInput({ ...x, isolated: true })
    f = observe(x)
  }
  const cost = (v: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(v)) * 0.75)
  const pairs: Turn[][] = []
  for (const t of x.history) {
    if (t.role === 'user') pairs.push([t])
    else if (pairs.at(-1)?.length === 1) pairs.at(-1)!.push(t)
  }
  const usage = cost(x.history) / budget
  const keep = usage >= 0.85 ? 2 : usage >= 0.7 ? 3 : usage >= 0.5 ? 5 : 8
  const recent = pairs
    .slice(-keep)
    .filter(
      (pair, i, arr) =>
        usage < 0.7 ||
        !arr
          .slice(i + 1)
          .some(
            (other) =>
              other.length === pair.length && pair.every((m, j) => m.text === other[j].text),
          ),
    )
    .flat()
  const memory = x.remember === false || x.isolated || privateTurn(f) ? [] : x.memory.slice(0, 4)
  const state = { ...f.state }
  const userTurns = new Map(x.history.filter((t) => t.role === 'user').map((t) => [t.id, t.text]))
  state.summary = state.summary?.filter((t) => userTurns.get(t.id) === t.text)
  // A legacy free-text brief cannot be verified against whole source messages.
  delete state.brief
  const priority =
    x.anchors !== undefined
      ? []
      : x.history
          .filter((t) => t.role === 'user' && /不是|纠正|改成|别再|其实|只想|并没有/.test(t.text))
          .slice(-2)
  if (x.anchors === undefined && usage >= 0.85) {
    state.summary = summarize(pairs.slice(0, -keep).flat())
  }
  // restoreTask has checked source IDs against eligible user messages, including
  // those outside the rolling window. An empty set is authoritative after revocation.
  if (x.anchors !== undefined) {
    const visible = new Set(x.history.map((t) => t.id))
    const anchors = x.anchors.filter((t) => !visible.has(t.id) || userTurns.get(t.id) === t.text)
    state.summary = anchors
    if (
      state.goalId !== x.id &&
      !anchors.some((t) => t.kind === 'goal' && t.id === state.goalId && t.text === state.goal)
    ) {
      delete state.goal
      delete state.goalId
    }
    state.avoid = state.avoid.filter(
      (t) => (f.bad && t === x.text) || anchors.some((a) => a.kind === 'feedback' && a.text === t),
    )
  }
  // The current message is supplied in full to both agents. Do not repeat its
  // 120-character routing preview as a separate claim with a missing qualifier.
  if (state.goalId === x.id) delete state.goal
  if (f.bad)
    state.avoid = state.avoid.filter(
      (t) => x.state.avoid.includes(t) || t === x.text || !x.text.startsWith(t),
    )
  const ctx = {
    pressure: usage >= 0.85 ? 85 : usage >= 0.7 ? 70 : usage >= 0.5 ? 50 : 0,
    current: { text: x.text, id: x.id },
    signals: f.signals.slice(0, 16),
    state,
    priority,
    recent,
    memory,
    skill: skillText(f.skill),
  }
  const over = () => cost(ctx) > budget
  // Discard complete old turns first, then the least relevant optional cards.
  while (ctx.recent.length && over()) {
    ctx.recent.shift()
    if (ctx.recent[0]?.role === 'assistant') ctx.recent.shift()
  }
  while (ctx.memory.length && over()) ctx.memory.pop()
  if (over()) {
    // Keep one verbatim copy of each constraint in the field its consumers use.
    // Review receives correction/boundary as notes, and refused strategies via avoid.
    delete state.topic
    ctx.priority = ctx.priority.filter((p) => !state.summary?.some((t) => t.id === p.id))
    state.summary = state.summary?.filter((t) => {
      if (t.kind === 'goal') return t.id !== state.goalId || t.text !== state.goal
      if (t.kind === 'feedback') return !state.avoid.includes(t.text)
      return true
    })
    ctx.signals = [...new Map(ctx.signals.map((s) => [JSON.stringify(s), s])).values()]
  }
  if (over()) {
    // A previous goal is optional. Do not split, paraphrase or drop a correction,
    // refusal, unresolved question or the current user message to fit the window.
    delete state.goal
    delete state.goalId
    state.summary = state.summary?.filter((t) => t.kind !== 'goal')
  }
  if (over()) throw Error('CONTEXT_LIMIT')
  return ctx
}
