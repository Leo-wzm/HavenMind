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
    // A trace write is asynchronous. Permissions may have changed while it was pending.
    await scope.check?.()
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
      // Neither tool-specific metadata nor arbitrary fields may enter events or a response.
      value = rows.map(
        ({
          id,
          doc,
          title,
          source,
          url,
          text,
          sha256,
          mode,
          cache,
          revision,
          fetched,
          rank,
          facet,
        }) => ({
          id,
          doc,
          title,
          source,
          url,
          text,
          sha256,
          mode: ['hybrid', 'bm25', 'bm25_fallback'].includes(mode) ? mode : 'unknown',
          ...(cache && ['hit', 'miss', 'bypass'].includes(cache) ? { cache } : {}),
          ...(revision ? { revision } : {}),
          ...(fetched ? { fetched } : {}),
          ...(Number.isFinite(rank) ? { rank } : {}),
          ...(facet === true ? { facet: true } : {}),
        }),
      )
    } else if (name === 'care_status' && scope.care) {
      // Only the trusted local receipt reducer can supply this output.
      value = z
        .string()
        .min(1)
        .max(240)
        .parse(await scope.care())
    } else if (name === 'feedback' || name === 'preferences') {
      const valid =
        name === 'feedback'
          ? scope.feedback
              ?.filter((row) => row.text.length <= 600)
              .map(({ id, text, value }) => ({ id, text: mask(text), value }))
          : scope.preferences
              ?.filter((row) => row.kind === 'preference' && row.text.length <= 240)
              .map(({ id, text, kind }) => ({ id, text: mask(text), kind }))
      if (!valid?.length) throw Error('DENIED')
      value = valid.slice(0, 3)
    } else throw Error('DENIED')
    await scope.check?.()
    status = 'done'
    return value as never
  } finally {
    await scope.trace?.('tool_result', { id, name, role, status, ms: Date.now() - start })
    if (status === 'done') await scope.check?.()
  }
}
