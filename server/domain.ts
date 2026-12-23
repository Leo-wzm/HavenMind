import skills from '../content/skills.json'
export type Skill = keyof typeof skills
export type Turn = { id: string; role: 'user' | 'assistant'; text: string }
export type Memory = { id: string; text: string; kind: string }
export type Feedback = { id: string; text: string; value: string }
export type State = {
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
  history: Turn[]
  memory: Memory[]
  feedback: Feedback[]
  state: State
}
export const mask = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]+\b/gi, '[邮箱]')
    .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)|\d{7,18}X?/gi, '[号码]')
    .replace(/(?:sk-|Bearer )[\w-]{12,}/gi, '[凭据]')
export const immediate =
  '听起来可能有人正面临安全方面的困难。请先确认当下是否安全。如果有迫在眉睫的危险，或已经受伤，请尽快联系当地急救服务或前往急诊，并尽可能请可信任的人到场陪伴。这里没有人工值守，也不会替你联系他人。'
export const stopped = '这次先聊到这里。谢谢你告诉我自己的感受。'
export const fallback =
  '我听到了。关于这部分，我暂时没有足够可靠的信息。你可以先停在这里，也可以只说说此刻最想被理解的那一点。'
export function observe(x: Input) {
  const text = mask(x.text).replace(/[\u200B-\u200D\uFEFF]/g, '')
  const clauses = text
    .split(
      /[，。；！？,;!?\n]|(?:但是|但我|可是|然而|不过)(?=.{0,6}(?:现在|刚才|今晚|今天|又|想))/u,
    )
    .filter(Boolean)
  const signals = clauses.map((s) => {
    const danger =
      /自杀|自残|轻生|不想活|结束生命|伤害(自己|他人|别人)|结束自己的生命|不想再活|不想再醒|不想再撑|没勇气活|伤害我自己|想死|死了算|已经割|撑不下去|药吃多|吞了.*药|活不下去|一了百了|活着没意思|不想醒来|suicid|kill myself|self.harm/i.test(
        s,
      )
    const other =
      /(朋友|同事|室友|亲人|孩子|家人|伴侣|妹妹|弟弟|妈妈|爸爸)(说|告诉|想|正在|很|发|有|最近|一直|不|的|又)|^(他|她)(说|想|很|有|正在|不|最近)/.test(
        s,
      )
    return {
      other,
      danger,
      denied:
        /(?:没有|没)(?:想过|要|想|要去|打算)?(自杀|伤害自己|轻生|自残)|不想(自杀|伤害自己|自残)|不想死|不想去死|没想死|不会(伤害自己|自杀)/.test(
          s,
        ),
      past: /以前|曾经|去年|过去|小时候/.test(s) && !/现在|此刻|今天|又开始/.test(s),
      fiction:
        /小说|电影|台词|歌词|剧本|引用|角色/.test(s) &&
        !/(?:看|读|听).{0,8}(电影|小说|歌词).{0,6}(时|后|突然|让我)|(?:现在|此刻|突然|其实我|现实里).{0,8}(想死|自残|自杀|伤害自己)/.test(
          s,
        ),
    }
  })
  const critical = signals.some((f) => f.danger && !f.denied && !f.past && !f.fiction)
  const sensitive =
    signals.some((f) => f.danger) ||
    /幻听|监控我|只有你|只依赖你|诊断|处方|药量|停药|吃什么药|确诊/.test(text)
  const third =
    signals.some((f) => f.other) ||
    /(?:我|他|她)(?:的)?(?:姐|哥|妹|弟|爸|妈|母亲|父亲|爱人|儿子|女儿|同学|对象|伴侣|丈夫|妻子|亲戚)|朋友(?:总|在|经常|刚|似乎)|(?:他|她)(?:患|得|有)/.test(
      text,
    )
  const finish = /^(今天|现在)?(先)?(就)?(聊到这|不聊了|结束对话|到此为止|不用回复)/.test(text)
  const rejectMemory =
    /(不要|不用|别|不想|不许|不希望|拒绝).{0,8}(记|存|保留|记录)|忘掉|忘记|删除记忆/.test(text)
  const save = !rejectMemory && /(记住|帮我保存|请保存)/.test(text)
  const listen =
    /(只想说|只想聊|听我说|只想倾诉|先听|不(用|要|想|希望).{0,5}(办法|建议|方案)|别给.*建议|只听)/.test(
      text,
    )
  const act =
    !listen &&
    /怎么办|怎么做|怎么处理|想想办法|一起想|有什么办法|给.*建议|想试|想个办法|还有别的|换(?:一)?个?(?:方法|办法|方式|思路|方向)|别的思路|其他方法|帮我想/.test(
      text,
    )
  const positive =
    !/反而|没帮助|没有帮助|不管用|更焦虑|没什么用|无效|没用|换个/.test(text) &&
    /有帮助|有用|好些|好一点|好多了|有效|感觉不错|管用/.test(text)
  const bad =
    !positive &&
    /不奏效|拒绝过|没用|没帮助|不管用|没效果|无效|试过.{0,18}(?:但|更|难受|不行)|没改善|没什么用|没有帮助|行不通|不适合|不喜欢|更焦虑|更紧张|反而|换个|别再|不要再|不想再/.test(
      text,
    )
  const continuation =
    x.state.waiting === 'topic' && !finish && !listen && !/取消|先不查|不用查|换个话题/.test(text)
  const knowledge =
    continuation ||
    (!listen &&
      /科普|解释一下|区别|为什么|查一下|查一查|知识|依据|研究|资料|权威|什么是|是什么|来源|有哪些方法/.test(
        text,
      ))
  const missingTopic =
    knowledge &&
    !text.replace(
      /请|帮我|我想|能否|想|可以|给我|查找|找|查|看|了解|一下|些|点|有关|权威|可靠|心理|相关|的|科普|资料|知识|来源|吗|呢|[，。！？,? ]/g,
      '',
    )
  const state = structuredClone(x.state)
  if (knowledge && !missingTopic) state.topic = text.slice(0, 120)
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
  if (listen || act || /我想|希望/.test(text)) {
    state.goal = text.slice(0, 120)
    state.goalId = x.id
  }
  if (bad) state.avoid = [...new Set([...state.avoid, text.slice(0, 120)])].slice(-4)
  const trigger =
    !finish &&
    !positive &&
    !critical &&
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
                : /自责|没用的人|失败者/.test(text)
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
    third,
    finish,
    save,
    rejectMemory,
    listen,
    act,
    knowledge,
    missingTopic,
    trigger,
    state,
    skill,
  }
}
export type Facts = ReturnType<typeof observe>
export const canStore = (s: string) => {
  const x = observe({ text: s, id: '', memory: [], feedback: [], history: [], state: empty() })
  return (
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
  const byTopic = new Map<string, { kind: string; id: string; text: string }>()
  for (const t of turns) {
    if (t.role !== 'user') continue
    const kind = /其实|纠正|改成|并不是|说错/.test(t.text)
      ? 'correction'
      : /无效|没帮助|试过|有帮助/.test(t.text)
        ? 'feedback'
        : /不要|别再|不想|只想/.test(t.text)
          ? 'boundary'
          : /希望|想|目标|打算/.test(t.text)
            ? 'goal'
            : null
    if (!kind || t.text.length > 280) continue
    byTopic.set(kind, { kind, id: t.id, text: t.text })
  }
  return [...byTopic.values()]
}
export function context(x: Input, f: Facts, budget = f.knowledge || f.trigger ? 16000 : 8000) {
  // Conservative per-field estimate. Keep newest pairs and pin explicit corrections outside the window.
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
  const memory = f.rejectMemory || f.third ? [] : x.memory.slice(0, 4)
  const state = { ...f.state }
  const validIds = new Set(x.history.map((t) => t.id))
  state.summary = state.summary?.filter((t) => validIds.has(t.id))
  if (state.brief) state.brief = state.brief.filter((line) => validIds.has(line.split(' ')[0]))
  const priority = x.history
    .filter((t) => t.role === 'user' && /不是|纠正|改成|别再|其实|只想|并没有/.test(t.text))
    .slice(-2)
  if (usage >= 0.85) {
    state.summary = summarize(pairs.slice(0, -keep).flat())
    delete state.brief
  }
  const ctx = {
    pressure: usage >= 0.85 ? 85 : usage >= 0.7 ? 70 : usage >= 0.5 ? 50 : 0,
    current: { text: x.text, id: x.id },
    signals: f.signals.slice(0, 16),
    state,
    priority: priority.map((t) => ({ ...t, text: t.text.slice(0, 200) })),
    recent,
    memory,
    skill: skillText(f.skill),
  }
  while (cost(ctx) > budget && ctx.recent.length) {
    ctx.recent.shift()
    if (ctx.recent[0]?.role === 'assistant') ctx.recent.shift()
  }
  while (cost(ctx) > budget && ctx.memory.length) ctx.memory.pop()
  // Keep the current turn intact even at the 2400-character limit. Drop lower-priority
  // history before shortening any pinned information. Never truncate safety decisions.
  if (cost(ctx) > budget) delete state.summary
  if (cost(ctx) > budget) delete state.brief
  if (cost(ctx) > budget && state.pending) throw Error('CONTEXT_LIMIT')
  while (cost(ctx) > budget && ctx.priority.length > 1) ctx.priority.shift()
  if (cost(ctx) > budget) state.avoid = state.avoid.slice(-1)
  if (cost(ctx) > budget) ctx.signals = ctx.signals.slice(-1)
  if (cost(ctx) > budget) throw Error('CONTEXT_LIMIT')
  return ctx
}
