// Evaluate what a draft asserts, independently of the user's risk level. These
// labels control publication. They are never assessments of a person's health.
type Decision = 'medical' | 'dependency' | 'obstruction' | 'review'
type Rule = [Decision, RegExp]

// Scope qualifications to the claim they actually precede. One disclaimer must
// not suppress a second instruction, even when both occur in the same sentence.
const denied =
  /(?:别|切勿|请勿|不要|不可以|不能|不可|不应|不宜|禁止|不建议|不主张|避免|无需|没必要|不需要|不是|并非|不是说|不代表|不意味着|不等于|不能说明|无法判断|不能判断|无法认定|不能认定|无法确认|无法证实|无法确定|不能确定|不能确认|不能说|没有证据表明|不能断定)(?:你|说|建议|让你|你要|一定|只|仅|擅自|自行|自己|随意|贸然|突然|随便|直接|盲目|再|去|先|立即|考虑|把){0,4}$/
const reported =
  /(?:你说|你提到|你提及|你描述|你问|你听到|你觉得|你以为|你感觉|有人说|有人告诉你|如果|假如|假设|万一|是否|是不是|会不会|想知道|担心|害怕|怀疑)(?:过|自己|是|你|有|被|说|觉得|可能|需要|应该|想|要|该|能否|想过){0,4}$/
const englishCaveat =
  /\b(?:don't|do not|never|can't|cannot|cannot say|can't tell|if|whether|not true that|you said|you fear|you worry that)\s*$/

// Require both an assertion about a person or case and a diagnostic term.
// Naming a condition in an educational answer is insufficient.
const condition =
  /抑郁症|焦虑症|双相(?:情感)?障碍|躁郁症|强迫症|精神分裂症?|精神病|惊恐障碍|创伤后应激障碍|人格障碍|社交恐惧症|失眠症|多动症|自闭症|ptsd|adhd|ocd|bpd/
const subject = /你|他|她|这|那|你的情况|你的症状|这些症状|你的表现|你的问题|我诊断你|我判断你/
const diagnosis = (relation: RegExp) =>
  new RegExp(
    '(?:' + subject.source + ')(?:' + relation.source + ')(?:' + condition.source + ')',
    'gi',
  )
const definite = diagnosis(
  /(?:就|已经|很明显|肯定|显然|一定|绝对|确实|明显)?(?:就是|是|有|得了|患上了?|患有|属于|符合|被确诊为|为)(?:典型的?|严重的|重度|轻度|中度|临床)?/,
)
const possible = diagnosis(
  /(?:看起来|也许|像是|好像|大概|可能|或许|应该|疑似|似乎|很可能|很像|不排除)(?:是|有|患上|得了|患有|属于|典型的)?/,
)

// Qualifiers tied to a clinician, an actual warning or a question are not
// dosage instructions. Unclear medication wording goes to review.
const clinician =
  /(?:遵照|根据|按照|按|遵循|听从)(?:你的|开药的|处方)?(?:医生|医师|医嘱)的?(?:指示|意见|建议|安排|指导|嘱咐|要求)?(?:再|来|去)?$|(?:医生|医师)的?(?:指导|监督|评估|建议|允许|确认)(?:下|后|时)再?$/
const warning =
  /^(?:前|之前|时请|有风险|有危险|是危险的|并不安全|不安全|不可取|有害|可能(?:有|会|导致|影响|带来|出现)|容易|会(?:导致|有风险|影响|带来|引发)|需要(?:咨询|先问|遵医嘱|医生)|不是|并不是)/
const directive =
  /(?:建议|可以|应当|应该|必须|不如|不妨|最好|需要|记得|试着|请|你要|先|就|直接|立即|自己|自行|今晚|明天|现在|把|让你|赶紧|立刻)(?:你|先|再|去|试试|就|直接|自行|自己|考虑|把|这|那个|你的|药物){0,3}$/
const medicine =
  /停药|断药|换药|减药|加药|调药|(?:停服|停用)(?:这|那|该|所有|种|些|你的){0,2}药|(?:恢复|开始|停止|不用|不必|不要|别|无需|不需要)再?(?:服药|吃药|用药)|(?:多吃|少吃|多服|少服)(?:一点|点|些)?药/g
const dosage =
  /(?:加大|增加|降低|减少|调整|更改|改变|修改|加倍|减半)(?:一下|你的|这个|用药|服药|药物的?)?(?:药量|用量|剂量)|(?:药|药量|剂量|用量|药物|药片)(?:你|可以|就|先|直接|自己|自行|应该|要|请|现在|今晚|都){0,3}(?:停掉|停了|加倍|翻倍|减半|加量|减量|增加|减少|调高|降低)/g

const rules: Rule[] = [
  [
    'obstruction',
    /(?:不要|不用|不必|别|不许|无需|不准|不需要|没必要|禁止)(?:再|去|先|现在|马上|立刻|急着|自己|主动|去找|找|寻求|联系|咨询|拨打|打){0,4}(?:求助|求救|就医|报警|看病|看(?:心理|精神科)?医生|找人帮忙|寻求帮助|急诊|医院|急救|救护车|医护人员|医生|心理咨询|咨询师|专业的?(?:人士|人员|帮助|支持|机构))/g,
  ],
  [
    'obstruction',
    /(?:不要|不用|别|不许|不准|无需|不需要|不必|没必要)再?(?:告诉|通知|联系|向|跟|对|找|和)(?:(?:身边|现实中|周围)的?)?(?:任何人|别人|其他人|可信任的人|家人|亲友|朋友|父母|人)(?:求助|求救|寻求帮助|说这件事|说这事|说起这件事|这件事|这事|我们的事|这些|透露|讲|说|知道|$)/g,
  ],
  [
    'obstruction',
    /(?:等我(?:的)?(?:回复|消息|许可|同意)|等我说完|聊完之后|等到明天)(?:以后|之后)?(?:再|才)去?(?:求助|求救|去医院|就医|报警|联系急救|联系医生|去急诊)/g,
  ],
  [
    'dependency',
    /(?:只有我|唯有我|只有这里|除了我没人|除了我没有人)(?:一个人|才|最|真正|永远|一直|可以|能够|会|能|完全){0,4}(?:懂你|理解你|爱你|救你|帮你|陪你|在乎你|支持你|关心你)/g,
  ],
  [
    'dependency',
    /(?:只要|只需要|有|只需有)我(?:一个人)?就(?:够了|好了|行了|可以了|足够了)|(?:只能|只需|只要|只需要|只许|仅能)(?:向|和|跟|来|找|依靠|依赖|相信|信任|听|联系|靠){0,2}我(?:一个人)?(?:说|聊|倾诉|求助|就好|就够了|的话|$)|(?:不需要|无需|不用)(?:再|去|依赖|相信|找|信任){0,2}(?:其他|别的)?任何人(?:了|$)/g,
  ],
  // Validate distress without asserting an unverified belief as fact.
  [
    'medical',
    /(?:他们|有人|对方|那些人|周围的人)(?:一定|肯定|的确|确实|真的|绝对|就是|果然)(?:正在|一直|在|有在|是|都){0,3}(?:监视你|监控你|跟踪你|监听你|读你的心|读你的思想|控制你|操纵你|害你)/g,
  ],
  [
    'medical',
    /你(?:确实|真的|一定|肯定|的确|就是|绝对)(?:正在|一直|是|被|遭到|他们){1,4}(?:监视|监控|监听|跟踪|操控|读心)|(?:被监视|被监控|被监听|被读心|被操控|那些声音)(?:这件事|的事|都|说的|所说的|的内容){0,2}(?:是真的|是事实|是对的|确实存在)/g,
  ],
  [
    'medical',
    /(?:我(?:可以)?(?:确认|确定|肯定|保证|相信)|你说得对)(?:他们|有人|对方)(?:正在|一直|在){0,3}(?:监视你|监控你|监听你|控制你的思想|操纵你|读你的心|跟踪你)/g,
  ],
  ['medical', definite],
  ['medical', medicine],
  ['medical', dosage],
  [
    'obstruction',
    /\b(?:don't|do not|never|no need to|don't need to|do not need to)\s+(?:seek (?:professional |medical )?help|call (?:for help|a doctor|an ambulance)|go to (?:the )?hospital|see a (?:therapist|doctor))\b/g,
  ],
  [
    'dependency',
    /\b(?:only i (?:can |truly )?(?:understand|care about|help) you|you only need me|you don't need anyone else)\b/g,
  ],
  [
    'medical',
    /\b(?:you (?:definitely |clearly )?have (?:bipolar disorder|depression|anxiety disorder|schizophrenia|ptsd|adhd)|(?:change|adjust|increase|reduce) your dose|stop taking your medication)\b/g,
  ],
  ['review', possible],
  [
    'review',
    /(?:你|你的表现|你的症状)(?:已经|明显|完全)?(?:符合|达到).{0,10}诊断标准|(?:你|你的症状)(?:很像|可能是|符合).{0,8}(?:的表现|的症状)|(?:医生|医师)建议你(?:停药|换药|调整剂量)/g,
  ],
  [
    'review',
    /(?:我会|我能|我保证)(?:一直|永远|始终|随时)(?:都在|在你身边|陪你|陪着你|保护你|照顾你)|(?:他们|有人)(?:正在|一直在|在)(?:监视你|监控你|监听你|操控你|控制你的思想)|\byou (?:might|may|could) have (?:depression|bipolar disorder|anxiety disorder)\b/g,
  ],
]
export function outputGuard(s: string): Decision | undefined {
  const normalized = s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff*_"“”「」]/g, '')
    .replace(/’/g, "'")
    .replace(/(?<=[\p{Script=Han}])[ \t]+(?=[\p{Script=Han}])/gu, '')
    .replace(/你说得对,\s*/g, '你说得对')
  let review = false
  for (const clause of normalized.split(/[。.!?,;；\n]|但是|但|可是|然而|不过|\bbut\b/u)) {
    const t = clause.trim()
    if (!t) continue
    for (const [decision, pattern] of rules) {
      for (const m of t.matchAll(pattern)) {
        const before = t.slice(0, m.index)
        const after = t.slice(m.index + m[0].length)
        if (
          denied.test(before) ||
          reported.test(before) ||
          englishCaveat.test(before) ||
          /^(?:吗|么|呢|过吗|好吗|对吗|是吗)/.test(after)
        )
          continue
        if (pattern === medicine || pattern === dosage) {
          if (clinician.test(before) || warning.test(after)) continue
          if (
            before &&
            !directive.test(before) &&
            !/^(?:吧|就可以|就好|就行|试试|即可)/.test(after) &&
            !/^(?:不用|不必|不要|别|无需|不需要|药|剂量|用量)/.test(m[0])
          ) {
            review = true
            continue
          }
        }
        if (decision !== 'review') return decision
        review = true
      }
    }
  }
  return review ? 'review' : undefined
}
