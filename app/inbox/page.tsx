'use client'
import { sessionFetch } from '../session-client'
import { useState, useEffect, useRef, useCallback } from 'react'
import { Mark } from '../art'

type Receipt = {
  id: string
  desk: boolean
  version: number
  body: string
  delivered: string
  acknowledged: string | null
  closed: string | null
}
const time = (s: string) => new Date(s).toLocaleString('zh-CN', { hour12: false })
export default function Inbox() {
  const [items, set] = useState<Receipt[]>()
  const [error, warn] = useState('')
  const [busy, lock] = useState(false)
  const seq = useRef(0)
  const load = useCallback(async () => {
    const token = ++seq.current
    try {
      const r = await sessionFetch('/api/inbox', { cache: 'no-store' })
      if (!r.ok) throw Error()
      const rows = await r.json()
      if (seq.current === token) {
        set(rows)
        warn('')
      }
    } catch {
      if (seq.current === token) {
        set(undefined)
        warn('暂时无法读取，请确认已登录并刷新。')
      }
    }
  }, [])
  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), 3500)
    return () => clearInterval(timer)
  }, [load])
  async function advance(m: Receipt) {
    if (busy) return
    lock(true)
    try {
      const r = await sessionFetch('/api/actions', {
        method: 'POST',
        headers: { 'x-haven': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          op: m.acknowledged ? 'demo_close' : 'demo_ack',
          id: m.id,
          version: m.version,
        }),
      })
      await load()
      if (!r.ok) warn('状态已变化，请核对最新记录。')
    } catch {
      warn('暂时无法确认操作结果，请刷新核对。')
    } finally {
      lock(false)
    }
  }
  return (
    <main style={{ maxWidth: 680, margin: '4vh auto', padding: 22 }}>
      <Mark />
      <h2 style={{ marginTop: 30 }}>本地收件箱</h2>
      <p>
        仅展示本人演练或明确分配给当前账号的摘要。接手会向提交者显示本地回执，不代表已联系专业机构。
      </p>
      <p>
        <a href="/">返回对话</a> · <button onClick={load}>刷新</button>
      </p>
      {error && <p role="alert">{error}</p>}
      {items?.length === 0 && <p style={{ marginTop: 30 }}>暂无已送达的摘要。</p>}
      {items?.map((m) => (
        <article className="card" key={m.id}>
          <small>
            {m.desk ? '授权交接' : '本人演练'} · 本地送达 · {time(m.delivered)}
          </small>
          <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.body}</p>
          {m.acknowledged && <div>已接手 · {time(m.acknowledged)}</div>}
          {m.closed ? (
            <div>已结束 · {time(m.closed)}</div>
          ) : (
            <button className="primary" disabled={busy} onClick={() => advance(m)}>
              {m.desk
                ? m.acknowledged
                  ? '完成跟进'
                  : '确认接手'
                : m.acknowledged
                  ? '结束模拟跟进'
                  : '确认模拟接手'}
            </button>
          )}
        </article>
      ))}
    </main>
  )
}
