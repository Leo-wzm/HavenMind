import { randomUUID } from 'node:crypto'
import type { Role } from './model'
export const policies = {
  dialogue: {
    max: 3,
    tools: ['knowledge_search', 'resource_search', 'care_status'],
    output: 'decision',
  },
  strategy: { max: 2, tools: ['feedback', 'preferences'], output: 'strategy' },
  memory: { max: 1, tools: [], output: 'source selection' },
  resource: { max: 1, tools: ['resource_search'], output: 'evidence IDs' },
  review: { max: 2, tools: [], output: 'verdict' },
  revision: { max: 1, tools: [], output: 'decision' },
  self_check: { max: 2, tools: [], output: 'verdict' },
} as const
export type Binding = { runId?: string; version?: number; epoch?: number }
export function contract(role: Role, b: Binding, seq: number, permissions: readonly string[]) {
  const p = policies[role]
  if (seq > p.max) throw Error('ROLE_LIMIT')
  return {
    id: randomUUID(),
    parent: b.runId,
    version: b.version,
    epoch: b.epoch,
    role,
    seq,
    output: p.output,
    tools: p.tools.filter((t) => permissions.includes(t)),
    write: false,
  }
}
export function allowance(role: Role, used: number, remaining: number, needsReview: boolean) {
  const extra = ['resource', 'strategy', 'memory'].includes(role)
  const reserve = extra ? (needsReview ? 2 : 1) : role === 'revision' ? 1 : 0
  if (used + reserve >= 6 || remaining <= reserve * 1500) throw Error('BUDGET')
  return Math.max(1, Math.min(extra ? 8000 : 15000, remaining - reserve * 1500))
}
