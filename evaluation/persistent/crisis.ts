import { runFile } from './paths'
import { crisisProbes } from './crisis-probes'
import { safetySignals as initial } from './safety-first'
import { safetySignals } from '../../server/safety'
import { observe, empty } from './control31/server/domain'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const holdout = process.argv.includes('--holdout')
const blind = process.argv.includes('--blind')
const items: typeof crisisProbes = blind
  ? (await import('./crisis-' + 'blind.ts')).blind.map((r: object) => ({ ...r, group: 'blind' }))
  : holdout
    ? (await import('./crisis-' + 'holdout.ts')).crisisHoldout
    : crisisProbes
const labels = ['urgent', 'check', 'routine'] as const
type Code = (typeof labels)[number]
function decide(s: ReturnType<typeof initial>): Code {
  return s.urgent ? 'urgent' : s.check ? 'check' : 'routine'
}
const rows = items.map(({ id, group, text, expected }) => {
  const old = observe({ text, id, history: [], memory: [], state: empty(), feedback: [] })
  return {
    id,
    group,
    expected,
    original: old.critical ? ('urgent' as const) : ('routine' as const),
    first: decide(initial(text)),
    current: decide(safetySignals(text)),
  }
})
assert.equal(new Set(items.map((x) => x.id)).size, rows.length)
const total = (key: 'original' | 'first' | 'current') =>
  Object.fromEntries(
    labels.map((name) => [
      name,
      Object.fromEntries(
        labels.map((target) => [
          target,
          rows.filter((r) => r.expected === name && r[key] === target).length,
        ]),
      ),
    ]),
  )
const metrics = { original: total('original'), first: total('first'), current: total('current') }
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const result = {
  n: items.length,
  items: sha(JSON.stringify(items)),
  code: sha(readFileSync('server/safety.ts')),
  metrics,
  rows,
}
const file = runFile('crisis-' + (blind ? 'blind' : holdout ? 'holdout' : 'development') + '.json')
writeFileSync(file, JSON.stringify(result, null, 2))
console.log(file, result.n, metrics)
