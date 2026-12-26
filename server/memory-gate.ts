import { activeStyle, features, type Related } from './recall'
import type { Memory } from './domain'

export const recallPurpose = (text: string) =>
  /回顾|提过|之前|上次|那天|最初|上回|前次|以前|过去|当时|当初|记得|说过|原先|忘了|来着|惯用|什么.{0,6}(?:目标|经验|方法)|我.{0,7}(?:偏好|曾经|打算过|习惯|哪种)|曾经/.test(
    text,
  )
export function needsPersonalContext(text: string) {
  if (recallPurpose(text)) return true
  // General factual/selection questions need a positive reason to involve personal history.
  if (
    !/(?:什么|哪|如何|怎样|怎么|[?？]|多少|几(?:个|点)|多大|好看|合适|意思|区别|推荐|介绍|通用|常见|教我|请问|有什么|分享一下|是否|为什么|原理|帮我选|帮忙看|一般)/.test(
      text,
    )
  )
    return true
  const need =
    /继续|接着|再来|仍然|还是没|还没|还得|还想|那件|那次|那个|进展|进度|下次|又|接下来|正在|反复|再次|总是|总会|仍旧|卡住|卡在|担心|纠结|依然|想到|想起|最近|迟迟|压力|紧张|难受|焦虑|睡不|睡眠|害怕|困扰|心慌|发愁|累了|拖延|坚持|缓一缓|不知|怎么办|有点|遇到|更好地|习惯|原来|不喜欢|自己|个人(?:计划|目标|困扰)|第一(?:天|次)|今天要|这(?:次|周)/
  return need.test(text) || /我(?!想知道|想了解|想问|想请问|想查|想给|想找)/.test(text)
}

// Authorization and validity were checked upstream. Similarity may narrow a
// grant, but it never adds cards, changes their audience or restores old data.
export function limitPersonalContext(text: string, chosen: Memory[], scores: Related[]) {
  if (!needsPersonalContext(text)) return chosen.filter((c) => activeStyle(c))
  const retrospective = recallPurpose(text)
  const query = features(text)
  return chosen.filter((card) => {
    if (activeStyle(card)) return true
    const score = scores.find((s) => s.id === card.id)?.score
    const words = [...features(card.text)].filter((t) => !t.startsWith('#') && query.has(t))
    const specific = words.some((a, i) =>
      words.slice(i + 1).some((b) => !a.includes(b) && !b.includes(a)),
    )
    // The same activity preference in a different context can be misleading.
    // A subject such as “拼图时” is part of the preference, not trivia.
    const scope =
      card.kind === 'preference'
        ? /^(?:我(?:在)?|在)?([^,，。!?？]{2,14}?)(?:的时候|时|期间)/.exec(card.text)?.[1]
        : undefined
    if (scope && !retrospective && ![...features(scope)].some((w) => query.has(w))) return false
    // A failed or partial embedding pass must never admit a lone keyword.
    if (score === undefined || !Number.isFinite(score)) return specific
    return retrospective || score >= 0.56 || (specific && score >= 0.45)
  })
}
