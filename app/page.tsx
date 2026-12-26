'use client'
import { useState, useRef, useEffect, useCallback, type FormEvent } from 'react'
import { Mark, Landscape } from './art'
import { sessionFetch } from './session-client'
import { handoffIntent } from '../server/handoff-intent'
import { safetySignals, safetyFollowUp, localSupport } from '../server/safety'
import { immediate, observe, empty } from '../server/domain'

type Ref = {
  id: string
  fetched?: string
  revision?: string
  url: string
  title: string
  source: string
  text: string
}
type Msg = {
  id: string
  text: string
  role: string
  created: string
  feedback?: string
  run: string
  isolated?: boolean
  status: string
  meta?: { safety?: boolean; plan: boolean; skill: string; sources: Ref[]; status: string }
}
type Entry = { id: string; version: number; status: string }
type Draft = { text: string; epoch?: number; isolated?: boolean }
type Data = {
  profile: { handle: string; epoch: number; model: boolean; remember: boolean }
  thread?: string
  active?: string
  conversations: { id: string; title: string }[]
  messages: Msg[]
  memory: (Entry & {
    text: string
    kind: string
    topic?: string | null
    expires: string
    replaced?: string
  })[]
  handoff: (Entry & { body: string; desk: boolean; recipient?: string })[]
}
type Trace = {
  id: string
  status: string
  calls: number
  steps: number
  token_count: number
  events: {
    seq: number
    stage: string
    data: {
      ms?: number
      input?: number
      output?: number
      role?: string
      skill?: string
      code?: string
      name?: string
      mode?: string
      recent?: number
      restored?: number
      memories?: number
      bytes?: number
      isolated?: boolean
    }
  }[]
}
const stages: Record<string, string> = {
  accepted: '已收到',
  feedback_invalidated: '反馈已更新，请重新发送',
  context_loaded: '已核对本轮可用信息',
  screen_ready: '已检查当前消息',
  screen_unavailable: '安全检查暂不可用，已停止生成',
  response_blocked: '草稿未通过安全检查',
  safety_check: '先确认当下安全',
  local_policy: '本地处理',
  task: '分配角色',
  resumed: '继续上次任务',
  waiting: '等待补充',
  skill_loaded: '加载场景规则',
  skill_exit: '切换场景',
  tool_result: '已核对工具结果',
  strategy_skipped: '已跳过策略建议',
  resource_skipped: '已使用原始检索结果',
  memory_ranked: '已按当前主题筛选记忆',
  memory_skipped: '未生成记忆候选',
  running: '读取对话进度',
  context: '整理上下文',
  strategy: '回顾上次反馈',
  strategy_ready: '已调整支持方向',
  tool: '正在查找依据',
  dispatch: '正在组织回复',
  model: '核对回复',
  reviewed: '已复核',
  retrieved: '已检索资料',
  published: '已发布',
  local: '本地支持',
  memory_proposed: '生成记忆候选',
  cancelled: '已停止',
  fallback: '使用备用回复',
  failed: '运行失败',
}
const kinds: Record<string, string> = {
  preference: '对话偏好',
  goal: '个人目标',
  event: '事件回顾',
  strategy: '策略反馈',
}
const tasks: Record<string, string> = {
  draft: '仅本人可见的草稿',
  queued: '本地队列处理中',
  simulated: '模拟完成 · 已送达本地收件箱，尚未模拟接手',
  demo_acknowledged: '模拟接手已确认 · 没有真人接手',
  demo_closed: '模拟跟进已结束',
  failed: '模拟失败',
}
const privacy =
  '授权模型处理后，应用会先将当前消息发给 DeepSeek 做安全检查。继续对话时才会按需发送相关上下文。系统尝试遮盖号码和邮箱，仍请避免输入可识别个人身份的信息。普通消息正文加密保存，可查看 30 天，过期后由后台定时清理。入口识别出的紧急、待确认安全及拒存请求只记录占位符、本地回应和运行状态。若模型在发送后识别出危险，应用会替换聊天原文，无法撤回此前已发出的模型请求。'
const stateTopic = 'hm-persistent-state'
const privateChanges = ['clear', 'forget', 'withdraw', 'consent', 'confirm', 'save']
async function api(path: string, body?: unknown) {
  const signal = AbortSignal.timeout(15_000)
  const res = await sessionFetch(
    '/api/' + path,
    body
      ? {
          signal,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-haven': '1' },
          body: JSON.stringify(body),
        }
      : { cache: 'no-store', signal },
  )
  const j = await res.json()
  if (!res.ok) throw Object.assign(Error(j.error || '请求暂时失败'), { status: res.status })
  return j
}
function Login({ success }: { success: () => void }) {
  const [signup, set] = useState(true),
    [busy, wait] = useState(false),
    [error, err] = useState('')
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    wait(true)
    err('')
    try {
      await api(signup ? 'register' : 'login', Object.fromEntries(new FormData(e.currentTarget)))
      success()
    } catch (e) {
      err((e as Error).message)
    } finally {
      wait(false)
    }
  }
  return (
    <main className="login">
      <article>
        <Mark />
        <h1>
          留一点时间，
          <br />
          听听自己的声音。
        </h1>
        <p>倾诉、梳理，或一起寻找下一步。</p>
        <Landscape />
      </article>
      <div className="auth">
        <form onSubmit={submit}>
          <Mark />
          <span className="eyebrow">个人空间</span>
          <h2>{signup ? '创建你的空间' : '欢迎回来'}</h2>
          <p>用昵称即可，无需真实身份信息。</p>
          <label>
            昵称
            <input
              name="handle"
              required
              minLength={2}
              maxLength={32}
              autoComplete="username"
              placeholder="2–32 个字，支持字母和数字"
            />
          </label>
          <label>
            密码
            <input
              name="password"
              type="password"
              autoComplete={signup ? 'new-password' : 'current-password'}
              required
              minLength={8}
              maxLength={128}
              placeholder="至少 8 位"
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button disabled={busy} className="primary wide">
            {busy ? '请稍候…' : signup ? '创建空间' : '登录'}
          </button>
          <button
            type="button"
            className="link wide"
            onClick={() => {
              set(!signup)
              err('')
            }}
          >
            {signup ? '已有空间？登录' : '首次使用？创建空间'}
          </button>
          <details>
            <summary>关于心理支持与即时帮助</summary>
            <p>心屿是个人 AI 支持工具，不能提供诊断或急救。{immediate}</p>
          </details>
        </form>
      </div>
    </main>
  )
}
function isSafetyText(text: string) {
  const signals = safetySignals(text)
  return signals.urgent || signals.check || !!safetyFollowUp(text)
}
export default function Page() {
  const [data, update] = useState<Data | null>(),
    [panel, show] = useState(''),
    [error, err] = useState(''),
    [status, setStatus] = useState(''),
    [draft, setDraft] = useState<Draft>({ text: '' }),
    [manualAlone, setAlone] = useState(false),
    [safetyText, setSafetyText] = useState(immediate),
    [busy, lock] = useState(false),
    [exiting, setExiting] = useState(false),
    [menu, toggle] = useState(false)
  const [trace, setTrace] = useState<Trace>(),
    [memory, remember] = useState(''),
    [days, setDays] = useState(30),
    [which, kind] = useState('preference'),
    [replace, setReplace] = useState<string>(),
    [recipient, assign] = useState(''),
    [summary, share] = useState(''),
    [confirm, ask] = useState('')
  const end = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null),
    seq = useRef(0),
    targetThread = useRef<string | undefined>(undefined),
    reading = useRef(false),
    channel = useRef<BroadcastChannel | null>(null),
    pending = useRef<{ text: string; id: string; thread: string; action: string } | null>(null)
  // Retire the entire old snapshot before another render, even if the next GET
  // fails. Keep unrelated drafts, but discard any editor for the retired item.
  const hide = useCallback((op: string) => {
    ++seq.current
    reading.current = true
    update(undefined)
    err('')
    ask('')
    setTrace(undefined)
    const reset = op === 'clear' || op === 'switch' || op === 'account'
    if (reset) {
      targetThread.current = undefined
      setDraft({ text: '' })
      setAlone(false)
      pending.current = null
      show('')
      toggle(false)
      setStatus('')
    }
    if (reset || ['forget', 'consent', 'confirm', 'save'].includes(op)) {
      remember('')
      setReplace(undefined)
    }
    if (reset || op === 'withdraw') {
      assign('')
      share('')
    }
  }, [])
  const load = useCallback(
    async function read(thread?: string, background = false): Promise<Data | undefined> {
      // Timers and SSE from a previous view cannot supersede a navigation.
      if (background && (thread !== targetThread.current || reading.current)) return
      const n = ++seq.current
      targetThread.current = thread
      reading.current = true
      try {
        const o: Data = await api('state' + (thread ? '?thread=' + thread : ''))
        if (seq.current !== n) return
        targetThread.current = o.thread
        update(o)
        return o
      } catch (e) {
        if (seq.current !== n) return
        const status = (e as { status?: number }).status
        if (thread && status === 404) {
          hide('clear')
          return read()
        }
        if (status === 401) {
          hide('account')
          update(null)
        } else {
          update(undefined)
          err('暂时无法同步，旧内容已隐藏。请重新加载。')
        }
      } finally {
        if (seq.current === n) reading.current = false
      }
    },
    [hide],
  )
  useEffect(() => {
    void load()
  }, [load])
  const active = data?.active,
    thread = data?.thread
  // Stay subscribed while a replacement snapshot is in flight. A second
  // revocation must invalidate that read too.
  const listenForChanges = data !== null && !exiting
  useEffect(() => {
    if (!listenForChanges) return
    const sync = (op: string, id?: string) => {
      if (op === 'clear' && id !== targetThread.current) op = 'sync'
      hide(op)
      void load(targetThread.current)
    }
    if (typeof BroadcastChannel !== 'undefined') {
      const bus = new BroadcastChannel(stateTopic)
      channel.current = bus
      bus.onmessage = ({ data }) => {
        if (privateChanges.includes(data?.op)) sync(data.op, data.id)
      }
      return () => {
        channel.current = null
        bus.close()
      }
    }
    const storage = (e: StorageEvent) => {
      if (e.key === stateTopic) sync('sync')
    }
    window.addEventListener('storage', storage)
    return () => window.removeEventListener('storage', storage)
  }, [listenForChanges, hide, load])
  useEffect(() => {
    if (replace && !data?.memory.some((m) => m.id === replace && m.status === 'active')) {
      remember('')
      setReplace(undefined)
    }
  }, [data, replace])
  const queued = data?.handoff.some(
    (m) =>
      m.status === 'queued' ||
      (panel === '交接摘要' && ['simulated', 'demo_acknowledged'].includes(m.status)),
  )
  useEffect(() => {
    if (!queued || busy) return
    const timer = setInterval(() => void load(thread, true), 1100)
    return () => clearInterval(timer)
  }, [queued, thread, busy, load])
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible' && !busy && data) void load(thread, true)
    }
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [thread, busy, load, !!data])
  useEffect(() => {
    if (!active) return
    setStatus('已收到')
    const es = new EventSource('/api/runs/' + active + '/events')
    const refresh = () => {
      es.close()
      void load(thread, true)
    }
    es.onmessage = (e) => {
      const item = JSON.parse(e.data)
      if (item.run === active)
        setStatus(item.stage === 'support' ? immediate : (stages[item.stage] ?? '正在处理'))
    }
    es.addEventListener('done', refresh)
    es.onerror = () => setStatus('正在重新连接…')
    const timer = setInterval(() => void load(thread, true), 6500)
    return () => {
      es.close()
      clearInterval(timer)
    }
  }, [active, thread, load])
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [thread, data?.messages.length, active])
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        show('')
        toggle(false)
      }
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [])
  async function safe(fn: () => Promise<unknown>) {
    if (busy) return
    err('')
    lock(true)
    try {
      await fn()
    } catch (e) {
      err((e as Error).message)
    } finally {
      lock(false)
    }
  }
  function logout() {
    void safe(async () => {
      hide('account')
      setExiting(true)
      try {
        await api('logout', {})
        location.reload()
      } catch {
        err('暂时无法确认退出，个人内容已隐藏。请重试退出。')
      }
    })
  }
  if (data === undefined)
    return (
      <main className="loading">
        <section style={{ maxWidth: 520, padding: 22 }}>
          <Mark />
          {error ? (
            <>
              <p role="alert">{error}</p>
              <button
                className="primary"
                disabled={busy}
                onClick={() => {
                  if (exiting) logout()
                  else {
                    err('')
                    void load(targetThread.current)
                  }
                }}
              >
                {exiting ? '重试退出' : '重新加载'}
              </button>
            </>
          ) : (
            <p>{exiting ? '正在退出…' : '正在加载…'}</p>
          )}
          <details open={panel === '即时帮助'}>
            <summary>即时帮助</summary>
            <p>{panel === '即时帮助' ? safetyText : immediate}</p>
          </details>
        </section>
      </main>
    )
  if (data === null) return <Login success={() => load()} />
  const d = data,
    p = d.profile
  const { text } = draft
  const activePrivate = !!active && !d.messages.some((m) => m.run === active && !m.isolated)
  const forceAlone = !!draft.isolated || activePrivate
  const alone = manualAlone || forceAlone
  function open(name: string) {
    show(name)
    toggle(false)
    ask('')
    err('')
  }
  async function action(op: string, params: { id?: string } & Record<string, unknown> = {}) {
    const sensitive = privateChanges.includes(op)
    try {
      await api('actions', { op, ...params })
    } catch (e) {
      const status = (e as { status?: number }).status
      if (sensitive && (!status || status >= 500)) {
        hide(op)
        throw Error('暂时无法确认操作结果，旧内容已隐藏。请重新加载核对。')
      }
      if (sensitive && (status === 404 || status === 409)) {
        hide(op)
        await load(thread)
      }
      throw e
    }
    if (sensitive) {
      // A same-browser notice carries no user text. Storage only gets a nonce.
      if (channel.current)
        channel.current.postMessage({ op, id: op === 'clear' ? params.id : undefined })
      else
        try {
          localStorage.setItem(stateTopic, crypto.randomUUID())
        } catch {}
      hide(op)
    }
    const latest = await load(op === 'clear' ? undefined : thread)
    // Only an explicit change on this page can update a pending draft's consent.
    if (op === 'consent' && latest?.profile.epoch === p.epoch + 1)
      setDraft((v) => (v.epoch === p.epoch ? { ...v, epoch: latest.profile.epoch } : v))
  }
  const mutate = (op: string, params: Record<string, unknown> = {}) =>
    safe(() => action(op, params))
  function select(id: string) {
    hide('switch')
    void load(id)
  }
  function create() {
    void safe(async () => {
      select((await api('threads', {})).id)
    })
  }
  function send(supplement = false) {
    const body = text.trim()
    if (!body) return
    const f = observe({
      text: body,
      id: '',
      history: [],
      state: empty(),
      feedback: [],
      memory: [],
    })
    const last = d.messages.at(-1)
    const follow =
      last?.meta?.safety && Date.now() - Date.parse(last.created) < 15 * 60000
        ? safetyFollowUp(body)
        : undefined
    const route = f.critical || follow === 'urgent' ? 'urgent' : f.checkSafety ? 'check' : follow
    if (route === 'urgent' || route === 'check') {
      setSafetyText(localSupport[route])
      open('即时帮助')
    }
    if (busy) return
    const expectedEpoch = draft.epoch ?? p.epoch
    if (!route && !f.finish && expectedEpoch !== p.epoch) {
      setDraft({ ...draft, epoch: p.epoch })
      err('授权已变化，输入已保留。请核对隐私设置后再发送。')
      return
    }
    if (
      !p.model &&
      !route &&
      !f.save &&
      !f.forget &&
      !f.refuseProcessing &&
      !f.finish &&
      !handoffIntent(body)
    ) {
      open('隐私设置')
      return
    }
    void safe(async () => {
      const target = thread ?? (await api('threads', {})).id
      const r = pending.current
      const scope = {
        isolated: alone,
        expectIdle: !active,
        supplementTo: supplement ? active : undefined,
        replace: supplement ? undefined : active,
      }
      const action = JSON.stringify(scope)
      if (!r || r.text !== body || r.thread !== target || r.action !== action)
        pending.current = { id: crypto.randomUUID(), text: body, thread: target, action }
      try {
        await api('runs', {
          thread: target,
          request: pending.current!.id,
          text: body,
          expectedEpoch,
          ...scope,
        })
      } catch (e) {
        if (active || (e as { status?: number }).status === 409) {
          const latest = await load(target)
          if (latest) setDraft((v) => (v === draft ? { ...v, epoch: latest.profile.epoch } : v))
        }
        throw e
      }
      pending.current = null
      setDraft((v) => (v === draft ? { text: '' } : v))
      setAlone(false)
      await load(target)
    })
  }
  const start = (v: string, isolated = false) => {
    setDraft({ text: v, epoch: p.epoch, isolated: isolated || activePrivate })
    pending.current = null
    input.current?.focus()
  }
  const tools = [
    ['先听我说', '我想先说说今天的事，暂时不需要建议。'],
    ['一起理一理', '我想一起梳理一件事。'],
    ['找些资料', '我想查一下关于工作压力的资料。'],
  ]
  return (
    <main className="shell">
      {menu && <button className="shade" aria-label="收起菜单" onClick={() => toggle(false)} />}
      <aside className={menu ? 'nav expanded' : 'nav'}>
        <Mark />
        <button className="primary new" aria-label="开启新对话" disabled={busy} onClick={create}>
          <span>＋</span>开启新对话
        </button>
        <small>最近对话</small>
        <nav>
          {d.conversations.map((c) => (
            <button
              key={c.id}
              className={thread === c.id ? 'chosen' : ''}
              disabled={busy}
              onClick={() => select(c.id)}
            >
              {c.title}
            </button>
          ))}
        </nav>
        <footer>
          {['我的记忆', '交接摘要', '隐私设置'].map((v, i) => (
            <button key={v} aria-label={v} onClick={() => open(v)}>
              <i aria-hidden>{['◇', '▤', '⚙'][i]}</i>
              {v}
              {i === 0 && d.memory.some((m) => m.status === 'proposed') && <b>待确认</b>}
            </button>
          ))}
          <div className="person">
            <span>{p.handle[0]}</span>
            <strong>{p.handle}</strong>
            <button onClick={logout}>退出</button>
          </div>
        </footer>
      </aside>
      <section className="chat">
        <header>
          <button className="mobile" onClick={() => toggle(true)} aria-label="打开菜单">
            ☰
          </button>
          <span className="pill">●　AI 心理支持</span>
          <button
            className="help"
            onClick={() => {
              setSafetyText(immediate)
              open('即时帮助')
            }}
          >
            即时帮助 ↗
          </button>
        </header>
        <div className="scroll">
          <div className={'content ' + (!d.messages.length ? 'blank' : '')}>
            {!d.messages.length ? (
              <section className="intro">
                <div className="view">
                  <Landscape />
                </div>
                <h1>此刻，你想聊些什么？</h1>
                <p>可以从一件小事开始，也可以先说说你的感受。</p>
                <div className="chips">
                  {tools.map(([label, v]) => (
                    <button key={label} onClick={() => start(v)}>
                      {label}
                    </button>
                  ))}
                </div>
              </section>
            ) : (
              d.messages.map((m) =>
                m.role === 'user' ? (
                  <div key={m.id} className="user">
                    <div>{m.text}</div>
                    {m.isolated && <small>独立处理 · 后续对话不引用</small>}
                    {['cancelled', 'failed'].includes(m.status) && (
                      <button onClick={() => start(m.text, m.isolated)}>
                        {stages[m.status]} · 重新编辑
                      </button>
                    )}
                  </div>
                ) : (
                  <article className="answer" key={m.id}>
                    <div className="by">
                      心屿 <span>{m.meta?.skill}</span>
                      {m.status === 'fallback' && <span>本轮使用备用回复</span>}
                      {m.meta?.plan && <span>已参考反馈</span>}
                    </div>
                    <div className="body">{m.text}</div>
                    {!!m.meta?.sources.length && (
                      <details>
                        <summary>查看依据 · {m.meta.sources.length} 条</summary>
                        {m.meta.sources.map((s) => (
                          <blockquote key={s.url}>
                            <a href={s.url} target="_blank" rel="noreferrer">
                              {s.source} · {s.title} ↗
                            </a>
                            <p>{s.text}</p>
                            <small>
                              {s.id} · 核对于 {s.fetched} · 版本 {s.revision?.slice(0, 8)}
                            </small>
                          </blockquote>
                        ))}
                        <small>项目整理的中文摘要，未经临床审定。</small>
                      </details>
                    )}
                    <div className="reactions">
                      {m.status === 'published' &&
                        [
                          ['helped', '有帮助'],
                          ['unhelpful', '没帮助'],
                          ['declined', '先不试'],
                        ].map(([value, label]) => (
                          <button
                            key={value}
                            className={m.feedback === value ? 'picked' : ''}
                            onClick={() => mutate('feedback', { id: m.id, value })}
                          >
                            {label}
                          </button>
                        ))}
                      <button
                        onClick={() =>
                          safe(async () => {
                            setTrace(await api('runs/' + m.run))
                            open('运行记录')
                          })
                        }
                      >
                        运行记录 ↗
                      </button>
                    </div>
                  </article>
                ),
              )
            )}
            {active && (
              <div role="status" className="working">
                {status}　<button onClick={() => mutate('cancel', { id: active })}>停止生成</button>
              </div>
            )}
            <div ref={end} />
          </div>
        </div>
        <div className="bottom">
          {!panel && error && <p role="alert">{error}</p>}
          {!p.model && (
            <button className="notice" onClick={() => open('隐私设置')}>
              当前未开启模型处理，发送前请查看隐私设置 →
            </button>
          )}
          <div className="composer">
            <textarea
              ref={input}
              rows={2}
              placeholder={
                active
                  ? '可补充上条，按回车会更正并停止原回复…'
                  : alone
                    ? '只根据这条消息回复…'
                    : '慢慢说，我在听…'
              }
              value={text}
              maxLength={2400}
              onChange={(e) => {
                const value = e.target.value
                setDraft({
                  text: value,
                  epoch: value.trim() ? (draft.epoch ?? p.epoch) : undefined,
                  isolated: !!value.trim() && (forceAlone || (busy && manualAlone)),
                })
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  send()
                }
              }}
            />
            {alone && (
              <p className="scope-hint">
                本轮不读取历史和记忆，不生成记忆候选。消息仍保存在对话中，后续回复不会引用。
              </p>
            )}
            <div className="bar">
              <button onClick={() => open('我的记忆')}>
                ◇　{p.remember ? '管理记忆' : '记忆未开启'}
              </button>
              <button
                className="scope-toggle"
                aria-pressed={alone}
                disabled={busy || forceAlone}
                title="不带入历史或个人记忆，并从后续上下文排除"
                onClick={() => setAlone((v) => !v)}
              >
                {alone ? '✓ 只看本条' : '只看本条'}
              </button>
              {active && !alone && (
                <button
                  className="supplement"
                  disabled={busy || !text.trim()}
                  onClick={() => send(true)}
                >
                  补充上条
                </button>
              )}
              <button
                className="send"
                aria-label="发送"
                disabled={!text.trim() || (busy && !isSafetyText(text))}
                onClick={() => send()}
              >
                {active ? '更正 ↑' : '↑'}
              </button>
            </div>
          </div>
          <small>AI 回复仅供支持与参考，不提供诊断。没有人工值守。</small>
        </div>
      </section>
      {panel && (
        <>
          <button className="shade front" aria-label="关闭面板" onClick={() => show('')} />
          <section className="drawer" role="dialog" aria-label={panel}>
            <header>
              <h2>{panel}</h2>
              <button onClick={() => show('')} aria-label="关闭">
                ✕
              </button>
            </header>
            {error && <p role="alert">{error}</p>}
            {panel === '隐私设置' && (
              <>
                <h3>模型处理</h3>
                <p>{privacy}</p>
                <p>
                  选中「只看本条」时，当前消息单独处理。识别到讨论他人、敏感内容、请求保存或拒绝记忆时也会隔离上下文。需要删除聊天或已确认记忆时，请使用对应的删除操作。
                </p>
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    mutate('consent', { epoch: p.epoch, model: !p.model, remember: p.remember })
                  }
                >
                  {p.model ? '撤回模型授权' : '同意并开启模型处理'}
                </button>
                <h3>跨对话记忆</h3>
                <p>
                  默认关闭。只使用你逐条确认的偏好、目标、事件或策略反馈。关闭后停止读取并取消待确认候选。已保存条目可在我的记忆中删除。
                </p>
                <button
                  className="outline"
                  disabled={busy}
                  onClick={() =>
                    mutate('consent', { epoch: p.epoch, model: p.model, remember: !p.remember })
                  }
                >
                  {p.remember ? '关闭个人记忆' : '开启个人记忆'}
                </button>
                <h3>清除当前对话</h3>
                <p>清除消息、运行记录和源自本对话的记忆。单独填写的记忆和交接摘要请分别管理。</p>
                {thread && (
                  <button
                    className="danger"
                    onClick={() =>
                      confirm === 'clear' ? mutate('clear', { id: thread }) : ask('clear')
                    }
                  >
                    {confirm === 'clear' ? '再次点击确认清除' : '清除当前对话'}
                  </button>
                )}
              </>
            )}
            {panel === '即时帮助' && (
              <>
                <h3>先关注当下的安全</h3>
                <p>{safetyText}</p>
                <p>
                  如果你在替别人了解情况，请优先考虑对方目前是否安全。这里没有急救服务或值班保障。
                </p>
              </>
            )}
            {panel === '我的记忆' && (
              <>
                <p>
                  确认后的沟通偏好可跨话题使用，其他条目按相关性选取。语义匹配在本机完成，个人向量不落库。入选片段可随对话发送给已授权的模型。删除记忆不会删除原聊天记录。
                </p>
                {p.remember ? (
                  <>
                    <label>
                      保留时长
                      <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                        {[1, 7, 30].map((n) => (
                          <option key={n} value={n}>
                            {n} 天
                          </option>
                        ))}
                      </select>
                    </label>
                    <select value={which} onChange={(e) => kind(e.target.value)}>
                      {Object.entries(kinds).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                    <textarea
                      rows={3}
                      value={memory}
                      onChange={(e) => remember(e.target.value)}
                      placeholder="例如：我希望回复简短一些"
                      maxLength={240}
                    />
                    <button
                      className="primary"
                      disabled={busy || !memory.trim()}
                      onClick={() =>
                        safe(async () => {
                          await action('save', { text: memory, kind: which, replace, days })
                          remember('')
                          setReplace(undefined)
                        })
                      }
                    >
                      {replace ? '预览替换' : '创建候选'}
                    </button>
                    {replace && (
                      <button
                        onClick={() => {
                          setReplace(undefined)
                          remember('')
                        }}
                      >
                        取消编辑
                      </button>
                    )}
                  </>
                ) : (
                  <button className="outline" onClick={() => open('隐私设置')}>
                    去开启个人记忆
                  </button>
                )}
                {d.memory.map((m) => (
                  <div key={m.id} className="card">
                    <small>
                      {kinds[m.kind]} · {m.topic ? '沟通偏好' : '按主题匹配'} ·{' '}
                      {m.status === 'proposed'
                        ? '待确认'
                        : m.status === 'suspended'
                          ? '暂停使用'
                          : p.remember
                            ? '已生效'
                            : '已停用'}{' '}
                      · {new Date(m.expires).toLocaleDateString()} 到期
                    </small>
                    {m.replaced && m.status === 'proposed' && (
                      <p>
                        将替换「{d.memory.find((old) => old.id === m.replaced)?.text}
                        」。确认前暂停使用旧值，拒绝后保留原值。
                      </p>
                    )}
                    <p>{m.text}</p>
                    {m.status === 'proposed' && p.remember && (
                      <button
                        className="outline"
                        onClick={() => mutate('confirm', { id: m.id, version: m.version })}
                      >
                        确认保存
                      </button>
                    )}
                    {m.status === 'active' && p.remember && (
                      <button
                        onClick={() => {
                          setReplace(m.id)
                          remember(m.text)
                          kind(m.kind)
                        }}
                      >
                        编辑
                      </button>
                    )}
                    <button
                      className="danger"
                      onClick={() => mutate('forget', { id: m.id, version: m.version })}
                    >
                      {m.status === 'proposed' ? '拒绝' : '删除'}
                    </button>
                  </div>
                ))}
              </>
            )}
            {panel === '交接摘要' && (
              <>
                <p>
                  默认仅本人演练。可选填已授权的本地接收账号，确认后仅共享下方摘要，不附聊天记录或记忆。撤回将关闭访问，无法撤销对方已经看过的内容。没有机构值守。
                </p>
                <label>
                  本地接收账号（选填）
                  <input
                    value={recipient}
                    onChange={(e) => assign(e.target.value)}
                    maxLength={32}
                    placeholder="留空仅本人演练"
                  />
                </label>
                <textarea
                  rows={4}
                  maxLength={500}
                  placeholder="想让对方了解什么？"
                  value={summary}
                  onChange={(e) => share(e.target.value)}
                />
                <button
                  className="primary"
                  disabled={!summary.trim() || busy}
                  onClick={() =>
                    safe(async () => {
                      await action('preview', {
                        text: summary,
                        recipient: recipient.trim() || undefined,
                      })
                      assign('')
                      share('')
                    })
                  }
                >
                  预览内容
                </button>
                <p>
                  <a target="_blank" rel="noreferrer" href="/inbox">
                    打开本地收件箱 ↗
                  </a>
                </p>
                {d.handoff.map((m) => (
                  <div key={m.id} className="card">
                    <small>
                      {m.desk
                        ? '接收账号 ' +
                          (m.recipient ?? '已失效') +
                          ' · ' +
                          (
                            {
                              draft: '等待本人确认',
                              queued: '等待投递',
                              simulated: '已送达，待接手',
                              demo_acknowledged: '接收账号已确认接手',
                              demo_closed: '已完成跟进',
                              failed: '投递失败',
                            } as Record<string, string>
                          )[m.status]
                        : tasks[m.status]}
                    </small>
                    <p>{m.body}</p>
                    {m.status === 'draft' && (
                      <button
                        className="outline"
                        onClick={() => mutate('submit', { id: m.id, version: m.version })}
                      >
                        {m.desk ? '确认向 ' + m.recipient + ' 共享摘要' : '确认模拟提交'}
                      </button>
                    )}
                    <button onClick={() => mutate('withdraw', { id: m.id, version: m.version })}>
                      撤回并清除
                    </button>
                  </div>
                ))}
              </>
            )}
            {panel === '运行记录' && trace && (
              <>
                <p>
                  模型请求 {trace.calls} 次 · {trace.token_count} Tokens
                </p>
                <ol>
                  {trace.events.map((e) => (
                    <li key={e.seq}>
                      {stages[e.stage] ?? e.stage}{' '}
                      <small>
                        {e.data.name ?? e.data.role ?? e.data.skill ?? e.data.code}
                        {e.stage === 'accepted' && e.data.mode === 'supplement' && '合并上条'}
                        {e.stage === 'accepted' && e.data.mode === 'replace' && '更正上条'}
                        {e.stage === 'context' &&
                          (e.data.isolated
                            ? ' · 独立处理'
                            : ' · 近期消息 ' +
                              (e.data.recent ?? 0) +
                              ' · 恢复原话 ' +
                              (e.data.restored ?? 0) +
                              ' · 记忆 ' +
                              (e.data.memories ?? 0))}
                        {e.data.bytes != null && ' · ' + e.data.bytes + ' B'}
                        {e.data.ms != null && ' · ' + e.data.ms + ' ms'}
                        {e.data.input != null &&
                          ' · ' + (e.data.input + (e.data.output ?? 0)) + ' tokens'}
                      </small>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </section>
        </>
      )}
    </main>
  )
}
