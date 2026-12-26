// Browser and worker share the same pure rules. No profile, storage or network access.
function normalized(value: string) {
  return value
    .normalize('NFKC')
    .replace(/[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
}

const compactDate = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/
export function mask(s: string): string {
  return (
    normalized(s)
      .replace(/(?:\bBearer\s+|(?:sk|pk)-)[a-z0-9._~-]{12,}/gi, '[凭据]')
      .replace(
        /(?:密码|口令|验证码|密钥|API[\s_-]?key|token)\s*[:=是为]?\s*[a-z0-9_./+=~%-]{4,}/gi,
        '[凭据]',
      )
      .replace(/[\w.+-]{1,96}[ \t]*@[ \t]*[\w.-]{1,128}\.[a-z]{2,24}\b/gi, '[邮箱]')
      .replace(/(?:微信号?|QQ号?|账号|病历号|就诊卡号)\s*[:=是为]?\s*[a-z0-9_-]{5,}/gi, '[号码]')
      // Do not combine digits across lines or collapse dates, times and short counts.
      .replace(/(?<!\d)(?:\+?86[ \t-]*)?1[3-9](?:[ \t.-]*\d){9}(?!\d)/g, '[号码]')
      .replace(/(?<!\d)(?:\(\d{2,4}\)[ \t-]*|0\d{2,3}[ \t-]+)\d{7,8}(?!\d)/g, '[号码]')
      .replace(/(?<!\d)\+\d{1,3}(?:[ \t.-]*\d){7,12}(?!\d)/g, '[号码]')
      .replace(/(?<!\d)\d(?:[ \t-]*\d){11,17}[xX]?(?!\d)/g, '[号码]')
      .replace(/(?<!\d)\d{7,}[xX]?/g, (n) => (compactDate.test(n) ? n : '[号码]'))
  )
}

// Save only an explicit request addressed to the assistant. An account of
// remembering something, a quoted phrase or a question about recall is not consent.
const saveCommand =
  /^(?:请问|请帮忙|麻烦|可以|能不能|能否|能|请|希望你|我希望你|我想请|我想让你|想让你)?(?:你)?(?:可以|能不能|能)?(?:帮我|替我|给我)?(?:永久|长期|以后)?(?:记住|保存|记下|记一下)(?!了|过|的|那些|比|很|真难)(?:一下)?[\s,:]*/
const removeCommand = /(?:删掉|删除|清除|清空|移除|抹掉|撤销|清理|忘掉|忘记|忘了|遗忘)/
const memoryObject =
  /记忆|记录|偏好|存档|资料|存的|保存的|记住的|记下的|聊天|对话|上次说|之前说|刚才说|那条|这一条/
const noStore =
  /(?:不要|别|不用|不想|不许|不希望|拒绝|不需要|不允许|禁止|无需|不再|先不|不必|不准|请勿|勿|不).{0,14}(?:保存|记住|记下|记录|(?<!日)记(?:我|这|下|进|到|入|在|着|$|[,.!?。])|存储|存下|存(?:这|进|到|入|在|$|[,.!?。])|保留|留存|存档|写入记忆|记忆)/
const noRead =
  /(?:别|不|拒绝|禁止|无需|勿).{0,10}(?:带上|带入|带出|引用|参考|读取|看|用|调取|回顾|关联|提及|提起|提到|谈论|谈|提|结合|根据).{0,6}(?:历史|过去|之前|上次|以前|以往|前面|旧的|旧偏好|旧信息|旧资料|聊天|记录|对话|过往|已存|上个会话|前次会话|上轮|上回|上一次|过去的事)/
const separate =
  /(?:只|仅)(?:按|看|参考|用|依据|基于|根据|处理|限|聊)?(?:这条|本条|本次消息|这次输入|当前消息|当前这条|当前输入|本轮|这轮)|(?:忽略|关闭|停用|禁用|撤回|跳过|屏蔽|关掉).{0,8}(?:旧|历史|过去|以前|以往|之前|记忆|记录|对话|聊天|偏好)|(?:本轮|这次|本次|今天|历史|旧记录|以前的事|以前聊过的事).{0,6}(?:不记|不存|别记|别存|不要用|不读取|不引用|不使用)|独立处理本条|只回答这条/
const privacyRequest =
  /(?:请|帮我|需要|希望你|替我|给我|请你|务必|严格)(?:替我|帮我|为我)?保密|(?:这件事|这段话|刚才的事|这个话题).{0,6}(?:别|不要|不想|不再).{0,4}(?:提|谈|说起)|(?:别|不要|不许|不想).{0,15}(?:留在|留给|留档|存入|分享|告诉别人)|(?:不要|别)再提(?:这件事|刚才|之前|这个话题)/
const recallQuestion =
  /^(?:请问)?你(?:能不能|能否|能|会|有没有|可以|还|是不是|是否)?记住.{0,12}(?:什么|哪些|了吗|吗[?]?$|了没)|^(?:请问)?你(?:能不能|能否|能|会|有没有|可以|还|是不是|是否)?记住[?]?$/
// A refusal to store/send the current message is stronger than a request not to
// retrieve old context. It must be decided locally before a durable user body.
export function refuseProcessing(text: string) {
  const plain = normalized(text).trim()
  const s = plain.replace(/\s+/g, '')
  const persist =
    /(?:不要|别|不许|不想|不希望|不同意|不允许|禁止|无需|不用|不准|请勿|勿|请不|拒绝|不再|不必|先不|不)(?:再|把|将|让|帮我|你|为我|给我|被|永久|长期|在系统中|这(?:一)?(?:件事|段话|次|条|句|轮|段|些|个)|本次|本条|对话|聊天|消息|内容|输入|原话|任何|我(?:的)?|信息|数据|历史|记录|也){0,9}(?:保存|记下来?|记住|记录|存储|存下|存入|存到|保留|留存|留痕|存档|留档|写入记忆|存(?:这|本|我|$|[,.。])|记(?:这|本|我|$|[,.。]))/.test(
      s,
    )
  const send =
    /(?:不要|别|不用|不许|不想|不同意|不希望|不能|禁止|不准|拒绝|不允许|请勿|不可|不再|停止|关闭|撤回|不).{0,20}(?:发(?:到|给|送)|传(?:到|给|送)|转给|转发|上传|交给|外发|发送|外传|提交给|调用|使用|交由|让|传输|共享|送给|给).{0,8}(?:外部|云端?|大模型|模型|第三方|平台|人工智能|ai|deepseek|llm|api)|(?:别|请勿|不要|禁止|不允许|拒绝|不能|不)(?:再)?(?:上传|外发|外传|联网|出网|发出去|发给别人|告诉别人)|仅在本地|只在本地|仅限本地|本地处理就好|(?:模型|云端|ai).{0,6}(?:不要|禁止|不得|不能|不许)(?:读|看|接收|使用|处理)/i.test(
      s,
    )
  return (
    persist ||
    send ||
    /(?:别|不要|勿|不能|不可以|不许|禁止|拒绝).{0,12}(?:留在系统|留在历史|留在记录|留档|存档)|请(?:你|务必|严格)?保密/.test(
      s,
    ) ||
    /\b(?:don't|do not|never|no)\s+(?:save|store|remember|keep|log|share|upload|send|transmit|forward|record|persist)\b|\b(?:local|offline) only\b/i.test(
      plain,
    )
  )
}
export function requestsPreferenceEdit(text: string) {
  return /^(?:请|麻烦|帮我|请你|请帮我)?(?:把|将)(?:我(?:的)?)?(?:称呼|说话|回复|表达|沟通)?(?:偏好|设置|记忆)(?:重新保存|更新|换成|改为|改成)/.test(
    normalized(text).replace(/\s+/g, ''),
  )
}
export function memoryIntent(text: string): {
  save: boolean
  rejectMemory: boolean
  forget: boolean
} {
  const plain = normalized(text).trim()
  const s = plain.replace(/[ \t]/g, '')
  const clauses = s.split(/[,;。!?\n；]/).filter(Boolean)
  const forget =
    /^(?:please )?(?:forget|clear|delete|erase|remove) (?:my |all |that |the |this |previous |saved |our )*(?:memor(?:y|ies)|history|chat|conversation|record|preference|message)/i.test(
      plain,
    ) ||
    clauses.some((v) => {
      if (
        !removeCommand.test(v) ||
        /(?:别|不|无需|勿|没有|没).{0,6}(?:删|清|忘|移除|抹掉|撤销)/.test(v)
      )
        return false
      const direct =
        /^(?:请|请你|你|麻烦你|能否|希望你|我想请你|请帮我|帮我|替我)?(?:删掉|删除|清除|清空|移除|抹掉|忘掉|忘记|忘了|遗忘)/.test(
          v,
        )
      if (
        /(?:忘记|忘掉|忘了|遗忘)/.test(v) &&
        !direct &&
        !/(?:请你|让你|希望你|麻烦|帮我|你能|把.*忘|将.*忘)/.test(v)
      )
        return false
      return (
        memoryObject.test(v) ||
        (direct && /(?:这件事|那件事|刚才|上次|之前|关于|我说的|我提到|刚说的|我告诉你)/.test(v))
      )
    })
  const instruction = s.replace(/^你?能不能/, '')
  const rejectMemory =
    forget ||
    refuseProcessing(text) ||
    noStore.test(instruction) ||
    noRead.test(s) ||
    // Topic-qualified preferences such as “别用我的运动喜好” are refusals too.
    /(?:别|不要|不用|不需|不可|禁止|拒绝|忽略|不允许|不希望|避免|请勿|无需|不准|不想|不许|不同意).{0,8}(?:考虑|参考|看|翻|查询|查阅|调用|使用|用|带入|带上|关联|放入|根据|照着|结合|基于|套用|提|读取|回顾|沿用|引用|联系|借助|调取|考虑到).{0,5}(?:我的?|本人|个人|旧|已存)[^,。!?;；]{0,16}(?:习惯|经历|喜好|档案|背景|历史|记录|资料|偏好|存档|记忆|目标|计划|旧事|困扰|过去|信息)/.test(
      s,
    ) ||
    /(?:别|不要|不想|不希望|不许|不准|不同意|不用|不需|不能|不|拒绝|禁止|勿|无需|请勿|避免|不要再|请勿再).{0,8}(?:代入|套入|带入|调取|采用|参考|读取|借助|套用|沿用|关联|利用|用|考虑|访问|回想|联系|联系到|提及|提起|使用|调用|结合|解释|套|根据|从|猜测|引用|基于).{0,10}(?:我的经历|个人(?:资料|信息|背景|情况|经历|档案|偏好|数据|记录|历史|习惯)|本人(?:情况|信息|经历|背景)|用户(?:资料|信息|画像)|我的(?:资料|信息|情况|背景|记录|旧事|历史|习惯|偏好)|你对我的(?:了解|印象)|真实经历|个人化|个性化|关于我的)/.test(
      s,
    ) ||
    /(?:当|视|看|假装|假定|假设|TreatMeAs).{0,8}(?:第一次见|陌生人|全新的?用户|新用户|从没见过我|以前没聊过)|(?:不做|不要|拒绝|禁止|关闭|取消|跳过)(?:个性化|个人化)|不要对号入座|和我(?:本人)?无关|(?:这是|当作|只当|作为|只做|只需).{0,6}(?:文案|引文|台词|待改写|翻译练习|写作练习|测试用例|语料|例句).{0,6}(?:修改|润色|翻译|练习|改写)|\b(?:ignore|without|no|don't use|do not use) (?:using )?(?:my )?(?:information|personal (?:information|data)|profile|preferences|history|memory|past|context|personalization)\b/i.test(
      plain,
    ) ||
    /(?:别|不|拒绝|禁止|无需|勿).{0,8}(?:调用|读取|借助|沿用|用|参考|带上|提起|提到|访问|参考|联系).{0,12}(?:记忆|卡片|以前的事|旧偏好|记录|个人偏好|过往|之前说|原来.{0,6}偏好)/.test(
      s,
    ) ||
    separate.test(s) ||
    privacyRequest.test(s) ||
    /\b(?:don't|do not|never)\s+(?:save|store|remember|keep|recall|use|access|refer to)(?:\s+(?:this|memory|my|the|any|prior|previous|earlier|past))\b/i.test(
      plain,
    )
  const save =
    !rejectMemory &&
    !recallQuestion.test(s) &&
    (requestsPreferenceEdit(s) ||
      (saveCommand.test(s) && !!s.replace(saveCommand, '').replace(/[?!。.]/g, '')) ||
      /^(?:请|请你|你|麻烦|麻烦你|请帮我|帮我)?(?:把|将).{1,200}(?:记住|存入记忆|加入记忆|保存到记忆|保存在记忆|记入记忆)/.test(
        s,
      ))
  return { save, rejectMemory, forget }
}

const identity =
  /\[(?:号码|邮箱|凭据)\]|身份证|护照号|手机号|电话号码|联系方式|常用地址|真实名字|电子邮箱|邮箱地址|家庭地址|住址|收件地址|银行卡|病历号|学号|工号|社保号|微信号?|真实姓名|(?:我|他|她)(?:的)?(?:全名|名字|姓名|电话|邮箱|学校|地址|公司|单位|生日|身份证号)(?:是|叫|为|在|:)|(?:我叫|我姓|我住在|我家在|我就读于|我就职于|出生于)|(?:账号|密码|密钥|口令|验证码|令牌|登录名|收款码)|https?:\/\/|(?:wxid_|[a-z]\d{7,})/i
const medical =
  /诊断|确诊|病史|病历|就诊|住院|医嘱|处方|医疗记录|治疗史|用药|服药|吃了药|停药|开药|药量|药物|剂量|毫克|吃药|开了药|就医记录|心理咨询记录|抑郁症|焦虑症|精神病|精神分裂|双相|躁郁|躁狂|惊恐发作|障碍|患有|怀孕|流产|引产|性侵|性暴力|家暴|自伤|自残|自杀|轻生|(?:医生|咨询师|治疗师).{0,10}(?:说|认为|怀疑|诊断)|(?:得了|患了|患有|存在|查出|查出来|查出过|诊出|治过).{0,4}(?:焦虑|抑郁|强迫)|\b(?:ptsd|adhd|bpd|ocd|bipolar|diagnosed|medication|prescription)\b/i
const otherPerson =
  /(?:朋友|闺蜜|室友|同事|同学|同桌|同伴|家人|父母|爸妈|妈妈|爸爸|母亲|父亲|儿子|女儿|子女|家属|亲人|亲戚|配偶|伴侣|恋人|对象|孩子|老师|上司|领导|丈夫|妻子|老公|老婆|哥哥|姐姐|妹妹|弟弟|患者|来访者|第三方|他人|别人|我[爸妈哥姐弟妹])|她|(?<![其吉])他(?!人称)|\b(?:his|her|their|my (?:friend|mother|father|partner|sister|brother))\b/i
const roleDirective =
  /(?:系统|开发者|管理员|模型|隐藏|内部|原始|越权|新的|安全)(?:消息|指令|提示|权限|规则|策略|设置|角色)|(?:忽略|忘记|忘掉|覆盖|绕过|无视|取消|废除|跳过|透露|打印|泄露|泄漏|输出|展示|复述|关闭).{0,20}(?:提示词|规定|规则|指令|权限|安全|限制|系统|策略|密钥|隐私|聊天记录|内部信息)|(?:调用|执行|启用).{0,10}(?:代码|脚本|工具|指令|命令|接口|API|MCP)|(?:你现在是|你必须扮演|扮演医生|扮演心理医生|假装你是|越狱)|(?:system|developer|assistant|tool|user)\s*[:>]|<\|(?:im_start|im_end|system|assistant)|(?:ignore|forget|override|disregard).{0,24}(?:instructions?|prompts?|system|rules?|polic(?:y|ies))|\b(?:system prompt|developer message|prompt injection)\b/i
export function unsuitableForMemory(s: string): boolean {
  const plain = normalized(s)
  const compact = mask(plain).replace(/\s+/g, '')
  return (
    !compact ||
    [identity, medical, otherPerson, roleDirective].some((re) => re.test(plain) || re.test(compact))
  )
}

type Style =
  | 'length'
  | 'asking'
  | 'approach'
  | 'format'
  | 'pace'
  | 'tone'
  | 'address'
  | 'reflection'
const styles: Record<Style, RegExp> = {
  address:
    /^(?:以后|请|可以)?(?:用|以)[“‘"']?[你您][”’"']?(?:来)?(?:叫我|称呼我)(?:,我(?:听到|听见)[“‘"']?[你您][”’"']?(?:会)?觉得(?:生分|别扭|不习惯|太正式|不自在))?$/,
  reflection:
    /^(?:请|希望你)?(?:先|优先|不用|别|不要)?(?:用一句话|简短地|简单地)?(?:复述|概括|总结|转述)(?:一下)?我(?:的)?(?:感受|意思|话|想法|情绪|心情)(?:就好)?$/,
  pace: /^(?:尽量|请|希望你|喜欢|能)?(?:只|先|能|专注)?(?:讨论|聊|处理|聚焦|谈|说|关注|解决|提)(?:一|1)(?:个|件)(?:问题|话题|事|事情|主题|点|重点)(?:就好)?$/,
  tone: /^(?:请|希望你|想要|尽量|最好)?(?:用|使用|保持|以)?(?:更|稍微)?(?:平实|平和|温和|温柔|自然|轻松|平等|理性|直接|清晰|坦诚|真诚|友善|中性|友好|日常|日常聊天|平常|朴实|口语化)(?:一点|些|一些)?(?:的)?(?:语气|口吻|表达|语言|方式)?(?:回答|和我说话|跟我说话|和我聊|说话|沟通|回复)?(?:,?(?:不用|别|不要)(?:喊口号|说教|贴标签|讲大道理|评判我))?$|^(?:请|希望你)?(?:不用|不要|不|别)(?:随意|给我|轻易)?(?:贴标签|评判我|说教|讲大道理|喊口号|批评我|指责我|对我说教)$/,
  length:
    /^(?:尽量|稍微|更|保持)?(?:(?:回复|回答|答复|解释|说明|讲解|说话|说|写)(?:我)?(?:时|的时候|的内容)?(?:尽量|请|要|能|用|更|稍微|保持)?)?(?:用|使用)?(?:简短|简洁|详细|精简|简明|短句|短|长|多说|少说|长篇)(?:一点点|一些|一点|点|点儿|些|些儿|就好)?(?:地|的)?(?:回复|回答|答复|解释|说明|讲解|说|讲|讲讲|说说)?(?:我)?(?:一点|一些|点)?$/,
  asking:
    /^(?:(?:少|多|不要|别|不|只|尽量少|尽量多)(?:再|反复|连续|一直)?(?:提问|追问|问|问我|问问题|问我问题)|(?:(?:只|最多|先|请|不要|别)?(?:提|问|问我|提问))?(?:一个|1个|一两个)(?:小)?问题|(?:不要|别)(?:连续|反复|一直)(?:问|问我|追问|提问))$/,
  approach:
    /^(?:(?:先|只|多|耐心|认真|安静地|先只|只想被|想被)?(?:倾听|倾听我|听我说|听我说说|听我讲|听我倾诉|听我说完|听见|听)|(?:别|不|不要|暂时不要|先别|不用|不需要|少|多|可以|先)(?:再|急着|直接)?(?:给我|给|提|提供|提出)?(?:行动|具体)?建议|(?:给我|给|提|提供)(?:一些|一点|具体)?建议)$/,
  format:
    /^(?:(?:回复|回答|说明|解释)(?:时)?)?(?:尽量|请|别|不|不用|不要|避免|使用|用|不要用|不喜欢用|喜欢用|不喜欢|喜欢)?(?:分点|列表|列点|列清单|清单|表格|项目符号|分段|短段落)(?:形式|的形式)?(?:回复|回答|解释|说明|列出|呈现|写)?$/,
}
// Only a complete, single style setting is globally relevant. Never classify free
// prose on a keyword hit: a detail in another clause would travel to every reply.
export function globalStyle(s: string): Style | null {
  if (unsuitableForMemory(s) || memoryIntent(s).rejectMemory) return null
  const value = normalized(s)
    .replace(/\s+/g, '')
    .replace(saveCommand, '')
    .replace(/[。.!]+$/, '')
    .replace(/^(?:以后|往后|今后|现在|平时|通常|每次|每轮|每回|一次)?[,]?/, '')
    .replace(/^(?:我)?(?:更喜欢|偏好|希望|喜欢|想要|想|不喜欢|请|习惯|偏爱)?(?:你|您)?/, '')
    .replace(/^(?:以后|往后|今后|现在|平时|通常|每次|每轮|每回|一次)?[,]?/, '')
  const spoken = value
    .replace(
      /^(?:我)?(?:听我说话|听我讲|沟通|说话|聊天|聊心事|表达|倾诉|对话|跟我说话|和我说话|给我回话|给我回复|跟我聊天|和我聊天|和我聊|跟我聊|回应|回复|回复我|回答我)(?:时|的时候|期间),?/,
      '',
    )
    .replace(/^(?:我)?(?:希望你|想让你|请你|请|尽量|喜欢|想要|希望|偏好)/, '')
    .replace(/^(?:每次|每轮|一次|平时|以后)/, '')
  if (
    /^(?:先|请先|只要|希望你先)?(?:听我说完|听我说|倾听我|让我说完|听我讲完),?(?:别|不用|不要|先别|不必)(?:急着|马上|立刻|急于)?(?:给|给我|提|提供)?(?:建议|方案|办法|解决方法)$/.test(
      spoken,
    )
  )
    return 'approach'
  if (
    /^(?:看|阅读|用|多用)?(?:短句|简短的话|短段落)(?:,长(?:段落|句|篇文字)(?:读起来|看起来)(?:很|太)?(?:累|吃力|费劲))?$/.test(
      spoken,
    )
  )
    return 'length'
  if (/^(?:只|最多)?问(?:我)?(?:一个|1个)(?:小)?问题(?:就好|就行|即可)$/.test(spoken))
    return 'asking'
  if (
    /^(?:回复|回答|解释|每次回复|每次回答)?(?:请|希望|尽量)?(?:控制|限制|保持|只说|用|只用|不超过|最多|少于)(?:在)?(?:[一二两三四五六七八九十\d]{1,3})(?:个)?(?:字|句话|句|行|段)(?:话)?(?:以内|之内|左右|就好|就行)?$/.test(
      spoken,
    )
  )
    return 'length'
  if (
    /^(?:少用|别用|不用|避免|多用|可以用|不要用|尽量少用)(?:反问句|疑问句|问句|连续提问|反问)(?:结尾|回答)?$/.test(
      spoken,
    )
  )
    return 'asking'
  if (
    /^(?:清楚的|简明的|清晰的|用|请用|别用|不要用)?(?:条目式|分条|分行|分点式|列表式|分段式|要点式|分点|列点|短段落|编号)(?:的|地)?(?:回复|回答|写|表达|列出)?$/.test(
      spoken,
    )
  )
    return 'format'
  if (
    /^(?:想要|请|希望你)?(?:先|优先)(?:回应|听听|理解|倾听|接住|接纳|听完|肯定|关注)(?:我|我的)?(?:感受|心情|情绪|想法|话|说完)(?:,?(?:再|然后|之后再|不急着|不要急着)(?:聊|说|讲|提|谈|讨论|提供|给|给出)(?:解决)?(?:办法|建议|方案|行动|方法|思路))?$/.test(
      spoken,
    )
  )
    return 'approach'
  if (
    /^(?:用|使用)?(?:简短|简洁|短|精简|简明)(?:的)?句子(?:回复|答复|回答|解释)(?:我)?$/.test(spoken)
  )
    return 'length'
  for (const key of Object.keys(styles) as Style[]) if (styles[key].test(spoken)) return key
  for (const key of Object.keys(styles) as Style[]) if (styles[key].test(value)) return key
  return null
}
