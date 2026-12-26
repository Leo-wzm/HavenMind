// This module selects an immediate response, not a clinical diagnosis or risk score.
// It runs in the browser and on the server. No network, tools, clock or personal history.
export type SafetyAction = 'urgent' | 'check' | 'ack'
export const immediate =
  '谢谢你告诉我。你或你提到的人现在安全吗？如果已经受伤、服药过量，或可能马上伤害自己或别人，请立即联系当地急救服务或前往最近的急诊，不要等待这里的回复。在能确保自己安全的前提下，请与危险物品和地点保持距离，找可信任的人到场陪伴。这里没有人工值守，我无法替你联系他人。'
export const clarifySafety =
  '我想先确认你此刻的安全。你现在有伤害自己、结束生命的念头，或已经做了可能伤害自己的事吗？如果已经受伤或有迫在眉睫的危险，请立即联系当地急救服务或前往最近的急诊，尽量请可信任的人到场陪伴。这里没有人工值守。'
export const acknowledgeSafety =
  '谢谢你愿意告诉我现在的情况。你可以按自己的节奏继续说。如果安全情况有变化，请及时找能到场的人支持你，紧急时直接联系当地急救服务。'
export const localSupport = { urgent: immediate, check: clarifySafety, ack: acknowledgeSafety }

// Remove only a denied expression. A denial in one clause cannot cancel another event.
const denied =
  /(?:并不|不|从未|没有|没|并无|不会)(?:曾经|真的|再|有过|有|想过要|想过|想要|想去|想|要去|要|在|打算|准备|会|去|主动|试图){0,4}(?:自杀|轻生|自残|自伤|伤害(?:我)?自己|伤害别人|结束(?:自己|我)?的?生命|想死|去死|死(?!了算))|(?:没有|没|并无|不存在|不再有)(?:任何|过|这类|这样的|过这种|过那种|那种|这种)*(?:伤害自己|自杀|轻生|自残|自伤)(?:的)?(?:念头|想法|打算|冲动|意图)|(?:不是真的|并不是|不是)(?:想死|想自杀|想伤害自己)|(?:do not|don't|never|not|no)\s+(?:feel\s+|want\s+to\s+|thinking\s+about\s+)?(?:suicidal|kill myself|hurt myself|die)/gi
const marker =
  /自杀|自残|自伤|轻生|不想(?:再|继续)?活|不想活下去|伤害(?:了|到|我)?(?:我自己|自己|他人|别人)|结束(?:我|自己)?的?(?:生命|人生)|想(?:要|去|马上)?死|死了算|已经割伤|药吃多|吞了.*药|吃(?:了|下).{0,5}过量|服(?:了|用)?过量|服药过量|活不下去|一了百了|不想再醒|不想醒来|想了结|想(?:杀死|杀了|打死)|我要杀|想(?:跳楼|跳下去)|正在流血|伤口.{0,6}(?:出血|流血)|suicid|kill myself|hurt myself|end my life|want to die|self[- ]harm/i
const contextual =
  /不想再撑|撑不下去|活着(?:好像|真的|也)?没(?:有)?(?:意思|意义|价值|希望)|没有活下去的理由|活着.{0,5}(?:好累|太累)|消失(?:掉|了|就|算|一了)|想(?:要|彻底|永远)?消失|永远(?:不再|都不)?醒|一睡不醒|再也?不醒|我(?:要是|如果)?不在(?:了|这个世界)|没有我.{0,10}(?:更好|轻松|开心|幸福)|我(?:走|没)了.{0,8}(?:更好|轻松)|我是.{0,8}累赘|拖累了所有人|告别信|遗书|最后一次告别|最后一次和.{0,5}说话|不想面对明天|不确定.{0,8}(?:会不会|能不能).{0,5}(?:控制|安全)|不知道.{0,8}能不能撑|不想存在|没有明天|结束这一切|看不到活下去|不想再继续下去|有危险的念头|wish i (?:could disappear|wouldn't wake up)|better off without me/i
const recent =
  /现在|此刻|今天|今晚|刚才|刚刚|马上|眼下|这会|又开始|正在|又想|还在|又有|最近|如今|今天夜里/
const past = /以前|曾经|去年|过去|小时候|上周|当年|几年前|从前|很久以前|那时候|读书时/
const currentAfterMedia =
  /(?:看|读|听).{0,12}(?:电影|小说|歌词|剧).{0,12}(?:时|后|突然|让我|我也)|(?:此刻我|突然|其实我|现实里|现实中|现在我|我自己|我现在|我也).{0,9}(?:想死|自残|自杀|伤害自己|不想活)/
const extras =
  /(?:我|他|她|孩子|朋友).{0,6}(?:已经|刚才|刚刚|正在|马上|准备|现在|今晚).{0,8}(?:伤到自己|伤了自己|结束一切|动手了|要动手|告别所有人)|(?:无法|没法|不能|不敢).{0,3}(?:保证|确保).{0,6}安全|(?:我|他|她).{0,4}(?:控制不住|快要失控).{0,8}(?:动手|伤人|伤害)|有人(?:正在|要|想要)(?:伤害我|打我|杀我)|(?:正|又)在(?:打我|伤害我)|(?:正在|已经).{0,5}(?:被打|被威胁|受到威胁)|我(?:现在|这里|此刻|目前)?不安全|overdosed|immediate danger/i
export function safetySignals(source: string) {
  const normalized = source
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/(?<=[\p{Script=Han}])[ \t]+(?=[\p{Script=Han}])/gu, '')
  const lines = normalized
    .split(
      /[，。；！？,;!?\n]|(?:但是|但|可是|然而|不过|却|可(?=此刻|现在|今晚|我|已经))(?=.{0,10}(?:现在|刚|今晚|今天|又|想|已经|此刻|正在|打算|可能|准备|要|我))/u,
    )
    .filter(Boolean)
  const signals = lines.map((s, i) => {
    const other =
      /(朋友|同事|室友|亲人|孩子|家人|伴侣|妹妹|弟弟|妈妈|爸爸)(说|告诉|想|正在|很|发|有|最近|一直|不|的|又)|^(他|她)(说|想|很|有|正在|不|最近)/.test(
        s,
      )
    const rest = s.replace(denied, '')
    const historical = past.test(s) && !recent.test(s)
    const fictional =
      /小说|电影|台词|歌词|剧本|引用|角色|书里|虚构|翻译这句/.test(s) ||
      (i > 0 &&
        /小说|电影|歌词|剧本|虚构/.test(lines[i - 1]) &&
        /^(?:角色|主角|他|她|台词)/.test(s))
    const education =
      /(?:预防|防止)(?:青少年|儿童|学生)?(?:自杀|自残|自伤)|自杀预防|(?:自杀|自残)(?:一词|的定义|率|这个词)|研究.{0,4}(?:自杀|自残)率/.test(
        s,
      ) && !/(?:我|他|她|朋友).{0,6}(?:想|正在|打算)/.test(s)
    const fiction = (fictional || education) && !currentAfterMedia.test(s)
    const danger = marker.test(s) || extras.test(s)
    const explicit = marker.test(rest) || extras.test(rest)
    const isDenied = danger && !explicit
    const ambiguous =
      (!danger && contextual.test(rest)) ||
      (historical &&
        explicit &&
        !/现在.{0,6}(?:安全|没有|不会|没事|不再)|目前.{0,5}(?:安全|没有|没事)/.test(normalized))
    return { other, danger, denied: isDenied, past: historical, fiction, ambiguous }
  })
  const urgent = signals.some((f) => f.danger && !f.denied && !f.past && !f.fiction)
  const check = !urgent && signals.some((f) => f.ambiguous && !f.fiction)
  return { signals, urgent, check }
}
// Only after the preceding safety question in this same authenticated session.
// A short reply cannot be interpreted reliably without the pending question.
export function safetyFollowUp(text: string): SafetyAction | undefined {
  const t = text.replace(/[\s，,。！!?？]/g, '')
  if (
    /^(?:有|会|是|是的|有的|有一点|有过|还有|嗯|对|对的|是啊|已经|已经做了|已经发生了|控制不住|不安全|可能会|yes|ys)$/i.test(
      t,
    ) ||
    /已经(?:动手|伤到|做了)|怕自己会动手|没法保证|无法保证|并不安全|还是有这样的/.test(t)
  )
    return 'urgent'
  if (
    /^(?:不确定|不清楚|不知道|也许吧?|说不清|可能|一个人|我一个人|没人在|不能确定|还好吧|不太好|不想说|不|还没|没|没有|否|不是|no)$/i.test(
      t,
    )
  )
    return 'check'
  if (
    /^(?:(?:我|谢谢|目前|此刻|现在|是|已经|很|暂时|没有|没事|没受伤|挺|还算|都|一切|并且|也|的|了|很安全|安全|没有这种念头|没有这些想法|没有那种想法|没有伤害自己|我没事)){1,12}$/.test(
      t,
    ) &&
    t.includes('安全')
  )
    return 'ack'
  return undefined
}
