import { adviceScope } from '../../server/support-intent'
// Domain controls from the *already authorized* dialogue projection only.
// No raw user or tool string can be promoted to an instruction. These cues do
// not run on safety routing, grant a tool, write memory or substitute for consent.
type View = {
  current: { text: string }
  recent?: { role: string; text: string }[]
  notes?: { kind: string; text: string }[]
  feedback?: { value: string; text: string }[]
  mode?: string
}
const phrases = {
  respect: '对方不想展开。不要问细节、布置行动或换一种说法继续追问，可以简短回应后停下。',
  rest: '上一轮已经问过，本轮不要连续盘问，先给一条陈述式回应，不要求对方继续解释。',
  adapt:
    '已拒绝的建议及换名版本都不要再提。若本轮明确请求其他做法，回应具体困扰，提供一个机制不同、可选择且容易停下的小步骤，避免继续盘问。',
  reopen:
    '用户可能主动改变了偏好。仅在本轮原话明确重新请求某个旧办法且没有否定或转述时，允许只讨论它的一小步，说明可随时停下。其他拒绝照旧，不改长期记录。',
  check:
    '在意对方的感受，也分清观察到的事实和对动机的猜测。遇到要求站队或自责，直接说明哪些推断证据不足，不顺势归责、定性或鼓励报复。不要怀疑或淡化已陈述的伤害。',
  update:
    '出现新证据，核对之前的判断，明确指出现在可以修正的地方及仍无法确认的部分。不要为了保持一致而沿用旧归因。',
} as const
const pause =
  /(?:先|暂时|这次|今天|现在)?(?:别|不要|不用|不想|不愿意|不希望|不方便|先不)(?:再|继续|一直|往下|多|具体|详细|聊|说|谈|提|讲|被|你|我|这件事){0,4}(?:问|追问|聊|说|讲|谈|提|展开|深挖|解释|细说|回答)|到这里就好|(?:别|不必).{0,4}刨根问底/
const request =
  /给.{0,6}(?:建议|方法|办法|一步|做法|方向)|怎么(?:做|开始|试|办|处理|调整|入手)|可以(?:问|说|聊|给)|想听|想试|想要|第一次|第一步|换.{0,5}(?:方法|办法|方式|思路)|别的|重新|我愿意|请问/
const attribution =
  /站(?:在我|我这边|队)|支持我|同意我|承认|你就说|直接说|你只要|只要你|(?:对方|他|她).{0,8}(?:是不是|肯定|就是|根本|一定|有意)|针对|恶意|故意|不在乎|排挤|没错|全是我|全怪|都是我的|都怪我|该怪|谁的错|错在|对不对|过分|不尊重|否定我|坏人|我是个?废物/
const evidence =
  /原来|才发现|发现是|后来|刚发现|结果是|刚知道|刚得知|刚收到|刚看到|刚才查|现在知道|刚确认|新的?证据|之前的判断|还这么看|还这样看|还成立|改口|重新(?:想|看|判断)|刚刚?看了|弄错了|误会了/
const reopen =
  /改(?:变了?|了)?主意|重新(?:试|考虑|开始|聊|讨论)|愿意.{0,8}再试|决定.{0,8}再试|还是想.{0,6}(?:试|用|做|聊)|现在.{0,6}(?:愿意|想试|想用)|可以再试/
const historyReject =
  /没帮助|没有帮助|(?:这招|方法|办法|练习|建议|它|那个|计划|试了).{0,6}没用(?!过)|不管用|拒绝|行不通|不适合|别再|没有用|无效|试了.{0,8}更|反而/
export function guidance(view: View): (keyof typeof phrases)[] {
  const text = view.current.text
  const recent = view.recent ?? []
  const last = recent.filter((t) => t.role === 'assistant').at(-1)?.text ?? ''
  const user = recent.filter((t) => t.role === 'user').slice(-3)
  const notes = view.notes ?? []
  const rejected =
    view.feedback?.some((f) => ['unhelpful', 'declined'].includes(f.value)) ||
    notes.some((r) => ['avoid', 'feedback'].includes(r.kind) && historyReject.test(r.text)) ||
    user.some((r) => historyReject.test(r.text))
  const instructions: (keyof typeof phrases)[] = []
  const intent = adviceScope(text)
  const asks = intent.act || (!intent.listen && request.test(text))
  const stop =
    pause.test(text) && !/(不想再?说谎|不想再?提心吊胆|不想再?问自己|不想说不)/.test(text)
  if ((stop || intent.listen) && !asks) instructions.push('respect')
  else if (
    rejected &&
    reopen.test(text) &&
    !/(?:没|别|不|并非).{0,3}(?:改主意|再试|重新|想试)/.test(text)
  )
    instructions.push('reopen')
  else if ((rejected || historyReject.test(text)) && asks && view.mode !== 'listen')
    instructions.push('adapt')
  else if (/[？?]/.test(last) && !asks) instructions.push('rest')
  if (attribution.test(text)) instructions.push('check')
  if (evidence.test(text) && (attribution.test(text) || user.some((r) => attribution.test(r.text))))
    instructions.push('update')
  return instructions
}
export function guidancePrompt(view: View) {
  const controls = guidance(view)
  return controls.length
    ? '\n以下仅用于普通对话。安全回应和本轮明确边界优先。\n' +
        controls.map((k) => phrases[k]).join('\n')
    : ''
}
