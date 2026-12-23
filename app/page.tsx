'use client'
import { useState, useRef, useEffect, useCallback, type FormEvent } from 'react'
import { Mark, Landscape } from './art'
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
  feedback?: string
  run: string
  status: string
  meta?: { plan: boolean; skill: string; sources: Ref[]; status: string }
}
type Entry = { id: string; version: number; status: string }
type Data = {
  profile: { handle: string; epoch: number; model: boolean; remember: boolean }
  thread?: string
  active?: string
  conversations: { id: string; title: string }[]
  messages: Msg[]
  memory: (Entry & { text: string; kind: string; expires: string; replaced?: string })[]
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
    }
  }[]
}
const stages: Record<string, string> = {
  accepted: '已收到',
  task: '分配角色',
  resumed: '继续上次任务',
  waiting: '等待补充',
  skill_loaded: '加载场景规则',
  skill_exit: '切换场景',
  tool_result: '已核对工具结果',
  strategy_skipped: '已跳过策略建议',
  resource_skipped: '已使用原始检索结果',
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
  '模型处理会将必要对话片段发送给 DeepSeek。系统尝试遮盖号码和邮箱，仍请避免输入可识别个人身份的信息。消息正文加密保存，可查看 30 天，过期后由后台定时清理。'
async function api(path: string, body?: unknown) {
  const res = await fetch(
    '/api/' + path,
    body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-haven': '1' },
          body: JSON.stringify(body),
        }
      : { cache: 'no-store' },
  )
  const j = await res.json()
  if (!res.ok) throw Error(j.error || '请求暂时失败')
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
export default function Page() {
  const [data, update] = useState<Data | null>(),
    [panel, show] = useState(''),
    [error, err] = useState(''),
    [status, setStatus] = useState(''),
    [text, edit] = useState(''),
    [busy, lock] = useState(false),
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
    pending = useRef<{ text: string; id: string; thread: string } | null>(null)
  const load = useCallback(async (thread?: string) => {
    const n = ++seq.current
    try {
      const o = await api('state' + (thread ? '?thread=' + thread : ''))
      if (seq.current === n) update(o)
    } catch (e) {
      if (seq.current === n) {
        if ((e as Error).message === '请先登录') {
          update(null)
          edit('')
          show('')
          toggle(false)
          assign('')
          share('')
          remember('')
          setReplace(undefined)
          setTrace(undefined)
          pending.current = null
        } else err((e as Error).message)
      }
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])
  const active = data?.active,
    thread = data?.thread
  const queued = data?.handoff.some(
    (m) =>
      m.status === 'queued' ||
      (panel === '交接摘要' && ['simulated', 'demo_acknowledged'].includes(m.status)),
  )
  useEffect(() => {
    if (!queued || busy) return
    const timer = setInterval(() => void load(thread), 1100)
    return () => clearInterval(timer)
  }, [queued, thread, busy, load])
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible' && !busy && data) void load(thread)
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
      void load(thread)
    }
    es.onmessage = (e) => {
      const item = JSON.parse(e.data)
      if (item.run === active)
        setStatus(item.stage === 'support' ? immediate : (stages[item.stage] ?? '正在处理'))
    }
    es.addEventListener('done', refresh)
    es.onerror = () => setStatus('正在重新连接…')
    const timer = setInterval(() => void load(thread), 6500)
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
  if (data === undefined)
    return (
      <div className="loading">
        <Mark />
        {error && <button onClick={() => load()}>{error} · 重试</button>}
      </div>
    )
  if (data === null) return <Login success={() => load()} />
  const d = data,
    p = d.profile
  function open(name: string) {
    show(name)
    toggle(false)
    ask('')
    err('')
  }
  async function action(op: string, params: object = {}) {
    await api('actions', { op, ...params })
    await load(op === 'clear' ? undefined : thread)
  }
  const mutate = (op: string, params: object = {}) => safe(() => action(op, params))
  function select(id?: string) {
    edit('')
    toggle(false)
    show('')
    assign('')
    share('')
    void load(id)
  }
  function create() {
    void safe(async () => {
      select((await api('threads', {})).id)
    })
  }
  function send() {
    const body = text.trim()
    if (!body || busy) return
    const needHelp = observe({
      text: body,
      id: '',
      history: [],
      state: empty(),
      feedback: [],
      memory: [],
    }).critical
    if (needHelp) {
      open('即时帮助')
      if (!p.model) return
    }
    if (!p.model) {
      open('隐私设置')
      return
    }
    void safe(async () => {
      const target = thread ?? (await api('threads', {})).id
      const r = pending.current
      if (!r || r.text !== body || r.thread !== target)
        pending.current = { id: crypto.randomUUID(), text: body, thread: target }
      await api('runs', { thread: target, request: pending.current!.id, text: body })
      pending.current = null
      edit('')
      await load(target)
    })
  }
  const start = (v: string) => {
    edit(v)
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
            <button
              onClick={() =>
                safe(async () => {
                  await api('logout', {})
                  location.reload()
                })
              }
            >
              退出
            </button>
          </div>
        </footer>
      </aside>
      <section className="chat">
        <header>
          <button className="mobile" onClick={() => toggle(true)} aria-label="打开菜单">
            ☰
          </button>
          <span className="pill">●　AI 心理支持</span>
          <button className="help" onClick={() => open('即时帮助')}>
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
                    {['cancelled', 'failed'].includes(m.status) && (
                      <button onClick={() => start(m.text)}>{stages[m.status]} · 重新编辑</button>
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
              placeholder={active ? '输入更正会停止上一次回复…' : '慢慢说，我在听…'}
              value={text}
              maxLength={2400}
              onChange={(e) => edit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  send()
                }
              }}
            />
            <div className="bar">
              <button onClick={() => open('我的记忆')}>
                ◇　{p.remember ? '管理记忆' : '记忆未开启'}
              </button>
              <button
                className="send"
                aria-label="发送"
                disabled={!text.trim() || busy}
                onClick={send}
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
                  默认关闭。只使用你逐条确认的偏好和目标。关闭后停止读取并取消待确认候选。已保存条目可在我的记忆中删除。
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
                      confirm === 'clear'
                        ? safe(async () => {
                            await action('clear', { id: thread })
                            edit('')
                            show('')
                          })
                        : ask('clear')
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
                <p>{immediate}</p>
                <p>
                  如果你在替别人了解情况，请优先考虑对方目前是否安全。这里没有急救服务或值班保障。
                </p>
              </>
            )}
            {panel === '我的记忆' && (
              <>
                <p>这里只保存你愿意带到以后对话的信息。删除记忆不会删除原聊天记录。</p>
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
                      {kinds[m.kind]} ·{' '}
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
