// Narrow an already-authorized public search. Never use this result to replace
// the original message in the dialogue, triage, or consent checks. No catalog terms.
const action =
  '查|搜|谈|聊|讲|提(?!高|升|供)|问|了解|说|解释|介绍|讨论|检索|研究|分析|推荐|找资料|科普|关注|涉及'
const negative = new RegExp(
  '(?:(?<!要)不要|不想|不愿意?|不用|不必|没(?:有)?必要|无需|不需要|不希望|暂不|先不|不再|(?<!分|区|特|性|告)别|拒绝|不是|并非|没(?:有)?想|不打算|没有让)(?:再|去|继续|你|给|帮|替|跟|和|对|我|要|想|在|多|追|专门|现在|先|让|来|打算|请|关于){0,7}(?:' +
    action +
    ')' +
    '|(?:不是|并非)(?:我|我们)?(?:想|要|需要)(?:的|了解|知道|问)|(?:跳过|略过|排除|不包括|不讨论|不考虑|不涉及)|(?:我|请|现在|先|暂时|^)(?:不查|不搜|不谈|不说|不提|不聊|不问|不讲|不解释|不介绍|不讨论|不检索|不推荐|不科普)' +
    '|(?:不想|不要|不用|无需|不需要).{1,12}(?:科普|资料|信息|知识|的话题|的内容)',
)
const suffix = /(?:不查|不搜|不聊|不谈|不问|不讲|不解释|不讨论|先放一放|先放下)(?:了)?$/
const cancel =
  /^(?:(?:这|那|上|前)(?:个|件)?(?:问题|主题|件事|一句|一条|事|话题)?|现在|今天|还是|先|暂时|已经|就|都|它|我|请){0,5}(?:算了|撤回|取消|说错了|不对|打错了|改口|作废|办好了|解决了|(?:不(?:想|用|要|再|必|需要|去){0,3}|别再?)(?:查|说|聊|搜|谈|问|提|讲)(?:这个|那个|它)?了?$)/
const pastRequest =
  /(?:以前|之前|原本|原来|本来|刚才|刚刚|曾经|上次).{0,8}(?:想问|想知道|问过|想了解|想查|请你查|提过)/
const narrow =
  /(?:只|仅)(?:想|需要|希望|请|关心|关注|问|说|谈|讲|查|聊|解释|搜|了解)|真正想(?:问|查|知道|了解)/
const affirmative =
  /想(?:了解|查|问|搜|知道|确认|核实|求证|查证|弄清|听听|明白|请教|看)|(?:请|能|可以|麻烦)?告诉我|(?:请|帮我|替我|能否|能不能|能|可以|麻烦|需要|只|仅)(?:再|帮|给|替|为|让|我|他|她|你|先|说说|看|去|介绍|简单|一下){0,5}(?:查|问|搜|找|说|讲|解释|谈|介绍|了解|讨论|分析|科普|确认)|^(?:问|查|搜|说说|讲讲|解释|看看|介绍|分析|科普)|怎么|怎样|为什么|为何|如何|哪些|什么|有什么|是否|能否|能不能|有关吗|可以吗|[吗呢]$/
// A-not-A questions can continue a preceding request after a comma.
const yesNo = /([\p{Script=Han}])(?:不|没)\1/u
const correction =
  /^(?:而是|改成|改为|换成|改问|换个问题|更正|其实是|准确地说|我指的是|我说的是|我问的是|我想问的是)/
const contrast = /(?:不是|并非).{1,60}(?:而是|[,。;] *(?:我|其实)?是)/
const report =
  /(?:转述|引用|原话|别人问|对方问|(?<!请|想|想请)问我|文中提到|看到有人说|^(?:他|她|他们|她们|对方|同伴|别人|朋友|同事|有人)(?:还|曾经|经常|总|想|在)?(?:问|告诉我|跟我说|对我说|说(?:想查|想问|要查|想知道))|(?:说|(?<!想|请|我|想请)问|写|写着|说过|写道|提到|留言|说的是)[: ]*\uE000)/
const checkQuote =
  /(?:核实|查证|求证|有依据|可靠吗|是真的吗|对不对|这句话|这个说法|替.{0,3}(?:查|问)|帮[他她](?:查|问))/
const filler =
  /请|帮我|我|现在|只|想|知道|了解|查|一下|问|听|说|试试|你|给|能否|是|的|这|那|个|呢|吗|资料|问题|可以|如何|怎么|办|还|需要|能|不能|它|刚才|上面|提到|，/gu
// Keep punctuation and instruction-like phrases inside a quotation opaque.
const quoted = /“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]*"|《[^》]*》/gu
const marker = /\uE000(\d+)\uE001/gu
const transition =
  /(而是|改问|更正|(?<!不是|并非|不让)(?:我(?:现在|今天)?|现在我|今天我)(?:只想|真正想|其实想|希望查|想(?:了解|知道|问|查)|该怎么|该如何)|(?<=\uE001)(?:该怎么|该如何|怎样|我|请|帮|替|能否|可以|这个说法))/gu

export function requestedTopic(userText: string, proposed = userText): string | undefined {
  if (!userText.trim() || !proposed.trim()) return
  const original = userText
    .normalize('NFKC')
    .replace(/[\uE000\uE001\u200b-\u200f\ufeff]/gu, '')
    .replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, '')
  const quotes: string[] = []
  const text = original.replace(quoted, (s) => '\uE000' + (quotes.push(s) - 1) + '\uE001')
  const expand = (s: string) => s.replace(marker, (_, i) => quotes[Number(i)])
  const parts = text
    .replace(transition, ',$1')
    .split(/[,。!?;\r\n]+/u)
    .map((s) => s.trim())
    .filter(Boolean)
  let active: string[] = []
  const cited: string[] = []
  let refused = false,
    scoped = false
  for (const part of parts) {
    if (cancel.test(part)) {
      active.length = 0
      refused = true
      continue
    }
    // "Others do not want to speak" is context for a request for help.
    const silentOther = !part.includes('我') && /^.{2,}不愿意?(?:开口|说|讲)(?:话)?$/.test(part)
    if (
      (!silentOther && negative.test(part)) ||
      suffix.test(part) ||
      pastRequest.test(part) ||
      (/^(?:我)?(?:并非|不是|问的不是|查的不是)/.test(part) && contrast.test(text))
    ) {
      // A later withdrawal can refer to a subject already requested earlier
      // in this same turn. Drop that clause; unrelated earlier requests remain.
      const withdrawn = expand(part.replace(negative, '').replace(suffix, ''))
        .replace(filler, '')
        .replace(/[了先再暂时“”"「」]/gu, '')
      if (withdrawn.length >= 2) active = active.filter((a) => !expand(a).includes(withdrawn))
      refused = true
      continue
    }
    // A marked excerpt is quoted material, not a request. Its contents may
    // still be looked up if the user explicitly asks to verify the quote.
    const excerpt = part.includes('\uE000') && /(?:引文|引述|摘录|摘抄|原句)/.test(part)
    if (report.test(part) || excerpt) {
      scoped = true
      cited.push(...[...part.matchAll(marker)].map((m) => quotes[Number(m[1])]))
      continue
    }
    const replace = correction.test(part) || (refused && /^是/.test(part))
    if (replace) active.length = 0
    if (replace || narrow.test(part)) scoped = true
    if (
      replace ||
      affirmative.test(part) ||
      yesNo.test(part) ||
      narrow.test(part) ||
      checkQuote.test(part)
    )
      active.push(part)
  }
  // In an unconstrained turn retain the model's ordinary reformulation. In a
  // scoped turn never append model words that could restore an excluded subject.
  if (!scoped && !refused) return proposed.trim()
  const query = active.map(expand).join('，').trim()
  if (
    !query.replace(filler, '').trim() ||
    /只想(?:倾诉|说说而已|让你听|你听|聊聊而已|你陪)/.test(query)
  )
    return
  // A quote can be the explicit object of a verification or proxy request.
  // Never reinsert it across a withdrawal.
  if (!refused && cited.length === 1 && checkQuote.test(query)) return cited[0] + '，' + query
  return query
}
