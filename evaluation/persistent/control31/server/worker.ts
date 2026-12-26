import { q, db, tx, Failure } from './db'
import { claim, loadInput, publish, runtimeHooks, renew, event } from './store'
import { run } from './harness'
import { deliver, cleanup } from './actions'
let running = true
process.once('SIGTERM', () => (running = false))
process.once('SIGINT', () => (running = false))
async function step() {
  const r = await claim()
  if (!r) return false
  const ctrl = new AbortController()
  const watch = setInterval(() => renew(r).catch(() => ctrl.abort()), 1500)
  try {
    if (r.attempts > 3) throw new Failure('LIMIT')
    const x = await loadInput(r)
    const result = await run(x, 'multi', runtimeHooks(r, ctrl.signal))
    await publish(r, x, result)
  } catch (e) {
    await tx(async (c) => {
      const updated = await q(
        `UPDATE runs SET status='failed',checkpoint=null,ended=now() WHERE id=$1 AND lease=$2 AND status='running' RETURNING id`,
        [r.id, r.lease],
        c,
      )
      if (updated.length)
        await event(c, r.id, 'failed', { code: e instanceof Failure ? e.message : 'WORKER_ERROR' })
    })
  } finally {
    clearInterval(watch)
  }
  return true
}
let clean = 0,
  heartbeat = 0
const wait = (ms: number) => new Promise((res) => setTimeout(res, ms))
async function work() {
  while (running) {
    try {
      if (!(await step())) await wait(300)
    } catch {
      await wait(1500)
    }
  }
}
async function maintenance() {
  while (running) {
    try {
      if (Date.now() > heartbeat) {
        await q(
          `INSERT INTO worker_health VALUES(1,now(),$1) ON CONFLICT(id) DO UPDATE SET last_seen=now(),configured=excluded.configured`,
          [!!process.env.DEEPSEEK_API_KEY],
        )
        heartbeat = Date.now() + 5000
      }
      if (Date.now() > clean) {
        await cleanup()
        clean = Date.now() + 3600000
      }
      await deliver()
    } catch {
      console.warn('Maintenance unavailable')
    }
    await wait(900)
  }
}
console.log('HavenMind • worker started')
await Promise.all([maintenance(), work(), work()])
;(await import('./cache')).closeCache()
await db.end()
