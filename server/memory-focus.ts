// A retrieval filter, never an instruction to write a memory. Preserve all eligible
// types when the wording does not clearly target an existing goal, event or method.
import type { Memory } from './domain'
import { globalStyle } from './privacy'
export function focusKind(text: string) {
  if (
    /还想|与此同时|顺便|另外|以及|分别|同时|也想|还有|和.{0,6}(?:目标|方法|办法|经历|偏好)|[?？].+[?？]/.test(
      text,
    )
  )
    return
  // A goal mentioned as background is not a request to discard an earlier experience.
  const timeCues = text.match(/(?:上次|上回|那天|当时|那次|之前|以前|过去|原来|当初)/g) ?? []
  if (
    timeCues.length > 1 ||
    /(?:经历|失误|目标|计划|办法|方法|经验|尝试).{0,12}(?:[，,]|和|以及).{0,16}(?:回顾|经验|以前|之前|办法|怎么|方法|经历)/.test(
      text,
    )
  )
    return
  const specific =
    /(?:上次|以前|曾经|提过|那天|当初|原来|之前|打算|计划|上回|还记得|说过|定的|约定|当时|用过|定下|总是|习惯|那次|一直)/
  const question = /(?:[?？]|什么|哪|几点|何时|多久|怎么|如何|怎样|几时|回顾|来着|还记得|吗|提醒我)/
  if (!specific.test(text) || !question.test(text)) return
  const wanted = new Set<string>()
  if (
    /(?:目标|期限|截止时间|打算|计划|心愿|定下|定的|约定).{0,14}(?:什么|几|哪|怎么|何时|来着|吗)|(?:什么|哪|几).{0,6}(?:目标|心愿|计划|打算|约定)/.test(
      text,
    )
  )
    wanted.add('goal')
  if (
    /(?:做法|办法|方法|策略|招数|练法|步骤|法子|管用|奏效|见效|有帮助|记法|诀窍|有效|帮上忙|起了作用)|(?:以前|之前|当初|上次|那次).{0,6}(?:怎么|如何|怎样).{0,8}(?:解决|克服|安排|分开|做到|度过|完成|处理|缓解|整理|归档)/.test(
      text,
    )
  )
    wanted.add('strategy')
  if (
    /(?:发生了|(?<!做|得|写)出了什么|哪(?:个|里).{0,8}(?:错|失误|超出)|忘了|忘带|漏带|错过|做错|没赶上|出错|什么事|经历了|遇到什么|哪里出了|碰到什么|怎么回事|出过什么)/.test(
      text,
    )
  )
    wanted.add('event')
  if (
    /(?:我更喜欢|我的偏好|偏爱|比较喜欢|偏向于|我不喜欢|我习惯).{0,12}(?:什么|哪|怎么|如何|怎样|吗|来着)/.test(
      text,
    )
  )
    wanted.add('preference')
  if (wanted.size === 1) return [...wanted][0]
}
export function focusCards(text: string, cards: Memory[]) {
  const focus = focusKind(text)
  const change =
    /(?:这次|本次|今天|这回|现在|这一回).{0,14}(?:改用|改成|同时改|只要|换(?:成|个)|改为|不考虑|不要再|不打算|不同于|不按|别按|不沿用)|(?:不考虑|不用|别用|不要套用|放下|不按).{0,6}(?:上次|平时|之前|原来|过去).{0,4}(?:办法|练法|想法|方式|习惯|选择|方法)/.test(
      text,
    )
  if (!focus && !change) return cards
  return cards.filter((card) => {
    if (card.kind === 'preference') {
      const style = globalStyle(card.text)
      if (style && (card.topic === undefined || card.topic === style)) return true
      if (change) return false
    }
    return !focus || card.kind === focus
  })
}
