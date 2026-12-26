import { hash } from './db'
import { createClient } from 'redis'
let client: ReturnType<typeof createClient> | undefined
let retryAt = 0
type Ranked = { id: string; score: number }[]
export async function ranks(query: string, version: string, compute: () => Promise<Ranked>) {
  const url = process.env.REDIS_URL
  if (!url) return { list: await compute(), cache: 'bypass' }
  const key = 'hm:ranks:' + hash(version + '\n' + query)
  let ready = false
  if (Date.now() > retryAt) {
    try {
      if (!client?.isOpen) {
        client = createClient({
          url,
          disableOfflineQueue: true,
          socket: { connectTimeout: 220, reconnectStrategy: false },
        })
        client.on('error', () => {
          retryAt = Date.now() + 3000
        })
        await client.connect()
      }
      ready = client.isReady
      if (ready) {
        const raw = await client.withCommandOptions({ timeout: 180 }).get(key)
        if (raw && raw.slice(0, 64) === hash(key + raw.slice(64)))
          return { list: JSON.parse(raw.slice(64)) as Ranked, cache: 'hit' }
      }
    } catch {
      ready = false
      retryAt = Date.now() + 3000
    }
  }
  const list = await compute()
  if (ready && client) {
    const raw = JSON.stringify(list)
    try {
      await client.withCommandOptions({ timeout: 180 }).set(key, hash(key + raw) + raw, { EX: 180 })
    } catch {
      ready = false
    }
  }
  return { list, cache: ready ? 'miss' : 'bypass' }
}
export function closeCache() {
  if (client?.isOpen) client.destroy()
}
