// Run deterministic harness tests outside the web process. Never inherit a live model key.
import { runFile } from './paths'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync, appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
if (!process.env.DATABASE_URL && existsSync('.env.local')) process.loadEnvFile('.env.local')
const url = new URL(process.env.DATABASE_URL!)
assert(
  ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '18464',
  'Expected the isolated local PostgreSQL copy on port 18464',
)
const tasks = [
  'crisis',
  'crisis --holdout',
  'crisis --blind',
  'context-pressure',
  'role-isolation',
  'runtime-faults',
  'replay',
  'memory-check',
  'memory-blind',
  'memory-variants',
  'memory-variants --blind',
  'memory-focus-study',
  'validate-memory',
  'memory-transfer regression',
  'retrieval',
  'retrieval --check',
  'ranking',
  'ranking --validation',
  'external',
  'facet-experiment',
  'facet-transfer',
  'topic-policy',
  'memory-warrant regression',
  'abstention',
]
const log = runFile('offline-final.txt')
writeFileSync(log, '')
const failed: string[] = []
for (const task of tasks) {
  const [entry, ...args] = task.split(' ')
  const name = runFile('recheck-' + task.replace(/ --?/g, '-').replaceAll(' ', '-') + '.txt')
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'evaluation/persistent/' + entry + '.ts', ...args],
    {
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, DEEPSEEK_API_KEY: '', NEXT_TELEMETRY_DISABLED: '1' },
    },
  )
  const ok = result.status === 0 && !result.error
  writeFileSync(name, (result.stdout ?? '') + (result.stderr ?? ''))
  const message = (ok ? 'PASS ' : 'FAIL ') + task
  appendFileSync(log, message + '\n')
  console.log(message)
  if (!ok) failed.push(task)
}
if (failed.length) throw Error('Investigate these offline checks: ' + failed.join(', '))
