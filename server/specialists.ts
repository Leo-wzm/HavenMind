import { z } from 'zod'
import { policy } from './model'
import type { Source } from './knowledge'
import { canStore } from './domain'
export const kind = z.enum(['preference', 'goal', 'event', 'strategy'])
export const resourcePrompt =
  policy +
  '你是资料筛选角色。只从给出的公开资料编号中选出和需求直接相关的最多三个，按相关性排序，不提供医疗意见。无关则返回空数组。返回 {"ids":["编号"]}。'
const literal = (s: string) =>
  s
    .trim()
    .replace(
      /^(?:麻烦|请|能否|我希望你|希望你|能不能|可以)?(?:你)?(?:帮我|替我|给我)?(?:永久|长期|以后)?(?:记住|保存|记下|记一下)(?:一下)?[，,：:\s]*/,
      '',
    )
    .replace(/[。.!！\s]+$/, '')
// No inference on personal details. Propose a reversible label, preserve the exact scope.
export function literalProposal(source: string) {
  const quote = literal(source)
  const kind = /偏好|喜欢|希望你|希望.{0,6}(?:回复|回答)|简短|简洁|问我|倾听|提问/.test(quote)
    ? 'preference'
    : /有帮助|有效|没用|没帮助|不适合|不管用|缓解/.test(quote)
      ? 'strategy'
      : /目标|想要|希望|打算|计划|我想/.test(quote)
        ? 'goal'
        : /刚|上次|今天|昨天|周末|下周|最近|这周|开始|正在|准备/.test(quote)
          ? 'event'
          : 'preference'
  return memoryArtifact({ kind, quote }, source)
}
export function memoryArtifact(value: unknown, source: string) {
  const m = z.object({ kind, quote: z.string().trim().min(2).max(240) }).parse(value)
  // A substring can silently reverse polarity ("不喜欢" -> "喜欢").
  // Only a storage command and surrounding punctuation may be removed.
  if (
    literal(source) !== literal(m.quote) ||
    !literal(m.quote) ||
    !source.includes(m.quote) ||
    !canStore(source) ||
    !canStore(m.quote)
  )
    throw Error('BAD_MEMORY')
  return m
}
export function resourceArtifact(value: unknown, rows: Source[]) {
  const { ids } = z.object({ ids: z.array(z.string()).max(3) }).parse(value)
  return [...new Set(ids)].map((id) => {
    const r = rows.find((v) => v.id === id)
    if (!r) throw Error('BAD_EVIDENCE')
    return r
  })
}
