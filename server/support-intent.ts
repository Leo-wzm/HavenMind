// Narrow an advice refusal to its clause. This is a local conversation
// preference. It can never turn on an account, context read, or write capability.
const stopAdvice =
  /(?:别(?!的)|不(?:用|要|想|希望|需要))(?:你|先|再|现在|给|和|跟|向|帮|听|我|提|出|任何|一些|想|说|提供|找|讲|什么|具体|一个|新|别|的|来|看|去|多|新的|更多|一堆){0,8}(?:办法|建议|方案|主意|方法)|(?:别|不想|不用|不要|不需要)(?:再)?(?:换|试|尝试)(?:别的|其他|新|任何|另外)(?:的)?(?:方法|方式|办法|建议|方案|主意)/
const listenOnly =
  /只想(?:先|跟你|和你|跟人|自己|在这里){0,2}(?:说|聊|倾诉|讲讲|讲一下|讲一讲|谈谈)|听我说|先听|(?<!不想|不愿|不要|不能|不该|不再|不希望|不打算|不满足于)只听|只想.{0,6}听听|陪我.{0,5}就好|别给.{0,8}建议/
const constrained = /不(?:用|要|想|需要|必).{1,12}的(?:办法|建议|方法|主意|方案|做法|法子|方式|招)/
const request =
  /(?:能|想|有|给|换|来|找|求|请).{0,16}(?:办法|建议|点子|主意|方法|法子|方案|思路|方式|做法|方向|招)/
const change =
  /(?:换(?:一|个|种|条|下)|别的|其他|不同|另外).{0,14}(?:办法|方法|方式|思路|方向|法子|做法|招|点子|主意|小动作|步骤|第一步)|还有别的|换条路|换一?种(?:吧|试试)|换(?:方法|办法|思路|方向|方式)/
const seeks =
  /怎么办|怎么做|怎么处理|(?:怎么|怎样|如何)(?:开始|入门|入手|调整|迈出|行动)|想想办法|一起想|有什么办法|给.{0,12}建议|想试|想个办法|有别的思路|帮我想|愿意再试|想再试|具体怎么|给个.{0,6}(?:建议|办法|方法|主意|思路)|能做(?:什么|哪)|第一步|可以先做哪|只(?:给|说)(?:一|个)|给(?:我)?一.{0,8}(?:动作|步骤|做法)/
const revoked = /(?:别|没|不)(?:再|希望|愿意|想|需要|能|要|用){0,3}(?:换|试|跟你一起想|考虑)/
// Limit conversational preferences to the speaker. The original input is still
// passed unchanged to privacy, safety checks, and the dialogue model.
export function spokenPreference(text: string) {
  return text.replace(/“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"/g, ' ')
}
export function adviceScope(text: string) {
  let listen = false,
    act = false,
    alternative = false
  for (const clause of spokenPreference(text).split(/[。!?，,；;！\n]|但是|不过|然而/u)) {
    if (!clause) continue
    if (listenOnly.test(clause) || stopAdvice.test(clause)) {
      listen = true
      act = alternative = false
      continue
    }
    if (revoked.test(clause.replace(/能不能|可不可以|行不行/g, ''))) continue
    const other = change.test(clause)
    const explicit =
      other || (constrained.test(clause) && request.test(clause)) || seeks.test(clause)
    // A rhetorical “what can I do” alone does not supersede an explicit boundary.
    if (!explicit || (listen && !/现在|改主意|请给|可以给|能给|想听听|我想要/.test(clause)))
      continue
    listen = false
    act = true
    alternative ||= other
  }
  return { listen, act, alternative }
}
