import { z } from 'zod'
import { policy } from './model'
import type { Source } from './knowledge'
import { canStore } from './domain'
export const kind = z.enum(['preference', 'goal', 'event', 'strategy'])
export const memoryPrompt =
  policy +
  '你是记忆整理角色。只从明确授权的这条原话中截取一段连续的、非敏感、用户本人的偏好、目标、事件或策略反馈。不得猜测。返回 {"kind":"preference|goal|event|strategy","quote":"原话片段"}，拒绝时 quote 为空。'
export const resourcePrompt =
  policy +
  '你是资料筛选角色。只从给出的公开资料编号中选出和需求直接相关的最多三个，按相关性排序，不提供医疗意见。无关则返回空数组。返回 {"ids":["编号"]}。'
export function memoryArtifact(value: unknown, source: string) {
  const m = z.object({ kind, quote: z.string().trim().min(2).max(240) }).parse(value)
  if (!source.includes(m.quote) || !canStore(source) || !canStore(m.quote))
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
