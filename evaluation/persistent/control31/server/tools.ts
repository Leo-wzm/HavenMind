import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { mask, type Feedback, type Memory } from './domain'
import { retrieve, type Source } from './knowledge'
import { policies } from './contracts'
const query = z.object({ query: z.string().trim().min(1).max(180) }).strict()
const empty = z.object({}).strict()
export const publicTools = ['knowledge_search', 'resource_search'] as const
export const registry = {
  knowledge_search: query,
  resource_search: query,
  feedback: empty,
  preferences: empty,
  care_status: empty,
}
type Scope = {
  search?: typeof retrieve
  feedback?: Feedback[]
  preferences?: Memory[]
  care?: () => Promise<string>
  trace?: (step: string, meta: Record<string, unknown>) => Promise<void>
  check?: () => Promise<void>
}
export async function invoke<N extends keyof typeof registry>(
  role: 'public' | 'dialogue' | 'strategy' | 'resource',
  name: N,
  args: unknown,
  allowed: readonly string[],
  scope: Scope,
): Promise<
  N extends 'care_status'
    ? string
    : N extends 'preferences' | 'feedback'
      ? (Feedback | Memory)[]
      : Source[]
> {
  const granted: readonly string[] = role === 'public' ? publicTools : policies[role].tools
  if (!allowed.includes(name) || !granted.includes(name)) throw Error('DENIED')
  const input = registry[name].parse(args)
  const id = randomUUID(),
    start = Date.now()
  await scope.check?.()
  await scope.trace?.('tool', { id, name, role })
  let status = 'failed'
  try {
    let value: unknown
    if ('query' in input) {
      const rows = await (scope.search ?? retrieve)(mask(input.query))
      if (
        rows.length > 3 ||
        rows.some(
          (s) => !s.id || !s.text || !/^https:\/\/www\.(nhs\.uk|nimh\.nih\.gov)\//.test(s.url),
        )
      )
        throw Error('INVALID_SOURCES')
      value = rows
    } else if (name === 'care_status' && scope.care) {
      value = z
        .enum([
          'draft',
          'queued',
          'simulated',
          'demo_acknowledged',
          'demo_closed',
          'failed',
          'withdrawn',
          'none',
        ])
        .parse(await scope.care())
    } else if (name === 'feedback' || name === 'preferences') {
      const items = name === 'feedback' ? scope.feedback : scope.preferences
      if (!items?.length) throw Error('DENIED')
      value = items.slice(0, 3).map((r) => ({ ...r, text: mask(r.text).slice(0, 175) }))
    } else throw Error('DENIED')
    await scope.check?.()
    status = 'done'
    return value as never
  } finally {
    await scope.trace?.('tool_result', { id, name, role, status, ms: Date.now() - start })
  }
}
