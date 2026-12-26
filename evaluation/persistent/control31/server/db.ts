import pg from 'pg'
import {
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHmac,
  scrypt,
  timingSafeEqual,
} from 'node:crypto'
import { existsSync } from 'node:fs'
if (!process.env.DATABASE_URL && existsSync('.env.local')) process.loadEnvFile('.env.local')
const globals = globalThis as typeof globalThis & { hmPool?: pg.Pool }
export const db = (globals.hmPool ??= new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 4000,
}))
export const q = async (sql: string, args: unknown[] = [], c: pg.Pool | pg.PoolClient = db) =>
  (await c.query(sql, args)).rows
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>) {
  const c = await db.connect()
  try {
    await c.query('BEGIN')
    const value = await fn(c)
    await c.query('COMMIT')
    return value
  } catch (err) {
    await c.query('ROLLBACK')
    throw err
  } finally {
    c.release()
  }
}
export class Failure extends Error {
  constructor(
    message: string,
    public status = 409,
  ) {
    super(message)
  }
}
export function requireRow<T>(v: T | null | undefined, msg = '内容不可用'): T {
  if (!v) throw new Failure(msg, 404)
  return v
}
export const uid = () => crypto.randomUUID()
const key = () => {
  const k = process.env.DATA_KEY || ''
  if (!/^[0-9a-f]{64}$/i.test(k)) throw new Error('DATA_KEY missing')
  return Buffer.from(k, 'hex')
}
export const hash = (value: string) => createHmac('sha256', key()).update(value).digest('hex')
export function seal(data: unknown, scope: string) {
  const nonce = randomBytes(12),
    enc = createCipheriv('aes-256-gcm', key(), nonce)
  enc.setAAD(Buffer.from(scope))
  return Buffer.concat([
    nonce,
    enc.update(JSON.stringify(data), 'utf8'),
    enc.final(),
    enc.getAuthTag(),
  ]).toString('base64')
}
export function open<T>(s: string, scope: string): T {
  const all = Buffer.from(s, 'base64')
  const dec = createDecipheriv('aes-256-gcm', key(), all.subarray(0, 12))
  dec.setAAD(Buffer.from(scope))
  dec.setAuthTag(all.subarray(-16))
  return JSON.parse(Buffer.concat([dec.update(all.subarray(12, -16)), dec.final()]).toString())
}
export const password = (text: string, salt: string) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(text, salt, 64, (err, k) => (err ? reject(err) : resolve(k))),
  )
export async function matches(text: string, salt: string, desired: string) {
  return timingSafeEqual(await password(text, salt), Buffer.from(desired, 'hex'))
}
