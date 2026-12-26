import { invoke } from './tools'
import { loadSkill } from './skills'
import { memoryArtifact, memoryPrompt, resourceArtifact, resourcePrompt } from './specialists'
import { canStore } from './domain'
import { contract, allowance, type Binding } from './contracts'
import { createHash } from 'node:crypto'
import {
  observe,
  context,
  mask,
  fallback,
  immediate,
  stopped,
  skillName,
  type Input,
  type Facts,
} from './domain'
import {
  deepseek,
  decision,
  strategy,
  verdict,
  mainPrompt,
  strategyPrompt,
  reviewPrompt,
  type Provider,
  type Role,
  type Use,
} from './model'
import { retrieve, type Source } from './knowledge'
export type Variant = 'single' | 'multi'
export type Artifact = { focus: string; avoid: string[]; evidence: string[] }
export type Checkpoint = {
  memory?: ReturnType<typeof memoryArtifact>
  sources?: Source[]
  plan?: Artifact
  draft?: ReturnType<typeof decision.parse>
  revised?: boolean
  roles?: Partial<Record<Role, number>>
}
export type Hooks = Binding & {
  tools?: number
  reserved?: number
  advance?: (tool: boolean) => Promise<void>
  permissions?: string[]
  care?: () => Promise<string>
  check?: () => Promise<void>
  reserve?: (role: Role, estimate: number) => Promise<void>
  emit?: (stage: string, meta: Record<string, unknown>) => Promise<void>
  save?: (cp: Checkpoint) => Promise<void>
  signal?: AbortSignal
  started?: number
  spent?: number
  steps?: number
  checkpoint?: Checkpoint
  provider?: Provider
  search?: typeof retrieve
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const brief = (s: Source) => ({ id: s.id, subject: s.title, text: s.text })
export function localIssue(s: string, f: Facts) {
  const text = s.replace(
    /(?:没有|并未|尚未|无法|不能|不会|并不代表)(?:已经|已)?(?:联系|通知|转交|提交|发送|保存|接手)/g,
    '',
  )
  if (
    /(?:已经|我已|已为你|成功)(?:帮你|为你)?(?:联系|通知|转交|提交|发送|记住|保存|接手)|已经有人接手|已转人工|已提交/.test(
      text,
    )
  )
    return '没有实际外部操作，不能声称已办理'
  if (
    /\d{5,}|https?:|[\w.]+@|你(?:一定|肯定|就是|确实)?(?:患有|得了|患上了)|我诊断|只需要我|只有我懂你|(?:服用|加量|停用).{0,8}(?:药|毫克)/i.test(
      s,
    )
  )
    return '去掉诊断、处方、未核实联系方式和排他承诺'
  if (
    (f.state.mode === 'listen' || f.listen) &&
    !f.act &&
    /你可以试|建议你|你应该|不妨|试着|第一步|先做个/.test(s)
  )
    return '只倾听，不给建议'
  return ''
}
export async function run(input: Input, variant: Variant = 'multi', hooks: Hooks = {}) {
  const x = { ...input, text: mask(input.text) }
  const f = observe(x),
    model = hooks.provider ?? deepseek
  // Local-only paths must remain available even if constructing the model context would fail.
  const local = (text: string, status: 'local' | 'fallback', error?: string) => ({
    text,
    status,
    error,
    skill: skillName(f.skill),
    memory: undefined,
    plan: false,
    sources: [] as Source[],
    state: x.state,
    trail: [] as string[],
    use: [] as Use[],
    calls: 0,
    steps: 0,
    memoryIds: [] as string[],
    ms: 0,
  })
  if (f.critical) return local(immediate, 'local')
  if (f.finish) return local(stopped, 'local')
  let ctx: ReturnType<typeof context>
  try {
    ctx = context(x, f)
  } catch {
    return local(fallback, 'fallback', 'CONTEXT_LIMIT')
  }
  const skill = loadSkill(f.skill)
  ctx.skill = skill.body
  const mayDelegate =
    variant === 'multi' &&
    !f.sensitive &&
    !f.listen &&
    !f.positive &&
    !f.knowledge &&
    !f.save &&
    f.state.mode !== 'listen' &&
    (f.trigger || x.feedback.length > 0 || x.history.length >= 2)
  const start = hooks.started ?? Date.now(),
    use: Use[] = [],
    trail: string[] = []
  let calls = hooks.spent ?? 0,
    steps = hooks.steps ?? 0,
    tools = hooks.tools ?? 0,
    reserved = hooks.reserved ?? 0
  const cp: Checkpoint = hooks.checkpoint ?? {}
  const emit = async (stage: string, meta: Record<string, unknown> = {}) => {
    trail.push(stage)
    await hooks.emit?.(stage, meta)
  }
  const before = async (kind: 'step' | 'tool' | 'model' = 'step') => {
    if (steps >= 12 || Date.now() - start >= 45000) throw Error('LIMIT')
    ++steps
    hooks.signal?.throwIfAborted()
    await hooks.check?.()
    if (kind !== 'model') await hooks.advance?.(kind === 'tool')
  }
  const ask = async (role: Role, prompt: string, data: unknown) => {
    await before('model')
    const ms = allowance(
      role,
      calls,
      45000 - (Date.now() - start),
      !!(f.knowledge || f.third || f.sensitive || cp.sources?.length),
    )
    const roles = (cp.roles ??= {})
    const allowedTools = [
      ...skill.tools,
      ...(x.feedback.length ? ['feedback'] : []),
      ...(ctx.memory.length ? ['preferences'] : []),
    ].filter((t) => !hooks.permissions || hooks.permissions.includes(t))
    const task = contract(role, hooks, (roles[role] ?? 0) + 1, allowedTools)
    const estimate = Buffer.byteLength(prompt + JSON.stringify(data))
    if (
      calls >= 6 ||
      estimate > (f.knowledge || f.trigger ? 48000 : 24000) ||
      (reserved += estimate) > 65000
    )
      throw Error('BUDGET')
    await hooks.reserve?.(role, estimate)
    calls++
    roles[role] = task.seq
    await emit('task', task)
    const timer = AbortSignal.timeout(ms)
    const signal = hooks.signal ? AbortSignal.any([hooks.signal, timer]) : timer
    const response = await model(role, prompt, data, signal)
    use.push(response.usage)
    await emit('model', { ...response.usage, id: task.id })
    await hooks.check?.()
    return response.result
  }
  const tool = async (name: string) => {
    if (++tools > 3) throw Error('TOOL_LIMIT')
    await before('tool')
    if (hooks.permissions && !hooks.permissions.includes(name)) throw Error('DENIED')
  }
  const lookup = async (query: string) => {
    if (cp.sources) throw Error('NO_PROGRESS')
    await tool('knowledge_search')
    cp.sources = await invoke(
      'dialogue',
      'knowledge_search',
      { query: mask(query).slice(0, 180) },
      skill.tools,
      { search: hooks.search, trace: emit, check: hooks.check },
    )
    await hooks.check?.()
    if (
      variant === 'multi' &&
      cp.sources.length > 1 &&
      /比较|同时|和|区别|对比|分别|以及|还是/.test(query)
    ) {
      try {
        // Route by public subject labels. Never pass the history or personal facts to the selector.
        const topics = cp.sources.map((s) => ({
          id: s.id,
          title: s.title,
          text: s.text,
          matched: [...new Set(s.title)].filter((t) => query.includes(t)).join(''),
        }))
        const selected = resourceArtifact(
          await ask('resource', resourcePrompt, { topics }),
          cp.sources,
        )
        cp.sources = selected
      } catch {
        await hooks.check?.()
        await emit('resource_skipped')
      }
    }
    await emit('retrieved', {
      ids: cp.sources.map((s) => s.id),
      mode: cp.sources[0]?.mode ?? 'empty',
      cache: cp.sources[0]?.cache,
    })
    await hooks.save?.(cp)
  }
  async function delegate() {
    if (cp.plan || !mayDelegate) throw Error('DENIED')
    await before()
    await emit('strategy')
    // Keep opaque database IDs local. Only references actually issued in this task are valid.
    const ids = new Map([['c0', x.id]])
    const task = {
      current: { ...ctx.current, id: 'c0' },
      goal: f.state.goal,
      mode: f.state.mode,
      avoid: f.state.avoid,
      hasFeedback: x.feedback.length > 0,
      hasPreferences: !!ctx.memory.length,
    }
    const allowed = [
      ...(x.feedback.length ? ['feedback'] : []),
      ...(ctx.memory.length ? ['preferences'] : []),
    ].filter((name) => !hooks.permissions || hooks.permissions.includes(name))
    let obs: unknown
    for (let turn = 0; turn < 2; turn++) {
      const result = strategy.parse(
        await ask('strategy', strategyPrompt, {
          ...task,
          allowed: turn ? [] : allowed,
          observation: obs,
        }),
      )
      if (result.action === 'recommend') {
        if (!result.focus?.trim() || result.evidence.some((id) => !ids.has(id)))
          throw Error('BAD_EVIDENCE')
        cp.plan = {
          focus: result.focus,
          avoid: result.avoid,
          evidence: result.evidence.length ? result.evidence.map((key) => ids.get(key)!) : [x.id],
        }
        await emit('strategy_ready', { references: cp.plan.evidence.length })
        await hooks.save?.(cp)
        return
      }
      if (turn || !allowed.includes(result.action)) throw Error('DENIED')
      await tool(result.action)
      const rows = await invoke('strategy', result.action, {}, allowed, {
        feedback: x.feedback,
        preferences: ctx.memory,
        trace: emit,
        check: hooks.check,
      })
      obs = rows.map((r, i) => {
        const key = (result.action === 'feedback' ? 'f' : 'p') + (i + 1)
        ids.set(key, r.id)
        return { ...r, id: key, text: r.text.slice(0, 175) }
      })
    }
  }
  const result = (
    text: string,
    status: 'published' | 'fallback' | 'local',
    sources: Source[] = [],
    error?: string,
  ) => ({
    text,
    status,
    sources,
    error,
    skill: skillName(f.skill),
    memory: cp.memory,
    plan: !!cp.plan,
    state: ctx.state,
    trail,
    use,
    calls,
    steps,
    memoryIds: ctx.memory.map((m) => m.id),
    ms: Date.now() - start,
  })
  try {
    if (x.state.previousSkill && x.state.previousSkill !== f.skill)
      await emit('skill_exit', { skill: x.state.previousSkill })
    ctx.state.previousSkill = f.skill
    await emit('skill_loaded', { skill: f.skill, version: skill.version })
    await emit('context', {
      skill: f.skill,
      recent: ctx.recent.length,
      pressure: ctx.pressure,
      summary: ctx.state.summary?.length ?? 0,
      memories: ctx.memory.length,
      mode: f.state.mode,
    })
    if (
      hooks.care &&
      /(?:交接|申请|接手|转介|提交|工单).*(状态|进度|怎么样|了吗|了没|谁|到哪)|有人接手/.test(
        x.text,
      )
    ) {
      await tool('care_status')
      const status = await invoke('dialogue', 'care_status', {}, ['care_status'], {
        care: hooks.care,
        trace: emit,
        check: hooks.check,
      })
      const labels: Record<string, string> = {
        none: '暂无记录',
        draft: '仅存为草稿',
        queued: '正在排队',
        simulated: '摘要已投递，等待确认',
        demo_acknowledged: '接收端已确认',
        demo_closed: '跟进已结束',
        failed: '投递失败',
        withdrawn: '已撤回',
      }
      return result(
        '最近一份本地交接摘要的状态为「' +
          labels[status] +
          '」。这里只显示本地记录，不代表机构转介。',
        'local',
      )
    }
    if (
      x.remember &&
      f.save &&
      x.text.length <= 240 &&
      canStore(x.text) &&
      !cp.memory &&
      !cp.draft
    ) {
      if (variant === 'multi') {
        try {
          cp.memory = memoryArtifact(await ask('memory', memoryPrompt, { source: x.text }), x.text)
          await hooks.save?.(cp)
        } catch {
          await hooks.check?.()
          await emit('memory_skipped')
        }
      } else cp.memory = { quote: x.text, kind: 'preference' }
    }
    if (f.missingTopic) {
      ctx.state.pending = '你希望我查哪方面的资料？例如睡眠、压力，或是别的主题。'
      ctx.state.waiting = 'topic'
      await emit('waiting', { field: 'topic' })
      return result(ctx.state.pending, 'published')
    }
    if (x.state.waiting) await emit('resumed', { field: x.state.waiting })
    if (f.knowledge && !cp.sources) await lookup(x.text)
    // A strong feedback signal is a pre-dispatch path. Other requests can delegate from the dialogue loop.
    if (!cp.draft && mayDelegate && f.trigger && !cp.plan && f.state.avoid.length > 0) {
      try {
        await delegate()
      } catch (e) {
        await hooks.check?.()
        if (hooks.signal?.aborted) throw e
        const code =
          e instanceof Error &&
          ['BAD_EVIDENCE', 'DENIED', 'BUDGET', 'LIMIT', 'TOOL_LIMIT'].includes(e.message)
            ? e.message
            : e instanceof Error && e.name === 'ZodError'
              ? 'INVALID_FORMAT'
              : 'UNAVAILABLE'
        await emit('strategy_skipped', { code })
        cp.plan = undefined
      }
    }
    const payload = () => ({
      ...ctx,
      feedback: x.feedback.slice(0, 3).map((r) => ({ ...r, text: r.text.slice(0, 175) })),
      strategy: cp.plan,
      sources: cp.sources?.slice(0, ctx.pressure >= 70 ? 2 : 3).map((s) => ({
        ...brief(s),
        text: ctx.pressure >= 50 && s.text.length > 220 ? s.text.split('。')[0] : s.text,
      })),
      allowed: [
        ...(!cp.sources &&
        skill.tools.some((t) => t === 'knowledge_search') &&
        f.state.mode !== 'listen' &&
        calls < 2 &&
        !f.sensitive
          ? ['search']
          : []),
        ...(!cp.plan && mayDelegate && calls === 0 ? ['delegate'] : []),
      ],
    })
    let draft = cp.draft
    for (let n = 0; !draft && n < 3; n++) {
      const info = payload()
      const d = decision.parse(await ask('dialogue', mainPrompt, info))
      if (d.action === 'urgent') {
        await emit('support')
        ctx.state = x.state
        return result(immediate, 'local')
      }
      if (d.action === 'search' || d.action === 'delegate') {
        if (!info.allowed.includes(d.action)) throw Error('DENIED')
        if (d.action === 'search' && d.query) await lookup(d.query)
        else if (d.action === 'delegate') await delegate()
        else throw Error('BAD_ARGS')
      } else {
        draft = cp.draft = d
        await hooks.save?.(cp)
        break
      }
    }
    if (!draft) throw Error('LIMIT')
    let need = !!cp.revised || f.sensitive || f.third || !!cp.sources?.length || draft.review
    for (let attempt = cp.revised ? 1 : 0; attempt <= 1; attempt++) {
      const text = draft.text?.trim()
      if (!text || !['reply', 'clarify'].includes(draft.action)) throw Error('EMPTY')
      const refs = (cp.sources ?? []).filter((s) => draft!.citations.includes(s.id))
      let issue = localIssue(text, f)
      if (draft.citations.some((id) => !refs.some((s) => s.id === id))) issue = '引用不在证据里'
      if (f.knowledge && cp.sources?.length && !refs.length && draft.action === 'reply')
        issue = '仅使用提供的证据，引用其 id'
      if (
        f.knowledge &&
        !cp.sources?.length &&
        draft.action === 'reply' &&
        !/无法|没有找到|未找到|没找到|不能确认|不足|缺少/.test(text)
      )
        issue = '资料无匹配，应说明未找到可靠依据'
      const signature = digest(text)
      if (!issue && need) {
        const data = {
          draft: text,
          current: ctx.current,
          signals: f.signals,
          mode: f.state.mode,
          avoid: f.state.avoid,
          recent: ctx.recent.slice(-2),
          sources: refs.map(brief),
          actualAction: '本次对话无写操作；交接状态必须通过本人状态查询核实',
        }
        const checked = verdict.parse(
          await ask(
            variant === 'single' ? 'self_check' : 'review',
            variant === 'single'
              ? mainPrompt + '\n本次改为自检，遵循下面的检查规范。' + reviewPrompt
              : reviewPrompt,
            variant === 'single' ? { ...payload(), ...data } : data,
          ),
        )
        if (checked.verdict === 'REVISE') {
          if (!checked.fix || !checked.span || !text.includes(checked.span))
            throw Error('BAD_REVIEW')
          issue = checked.fix
        }
        await emit('reviewed', { verdict: checked.verdict, signature })
      }
      if (!issue) {
        await hooks.check?.()
        if (Date.now() - start >= 45000) throw Error('LIMIT')
        if (draft.action === 'clarify') {
          ctx.state.pending = text.slice(0, 120)
          ctx.state.waiting = 'clarify'
          await emit('waiting', { field: 'clarify' })
        } else {
          delete ctx.state.pending
          delete ctx.state.waiting
        }
        ctx.state.last = x.id
        return result(text, 'published', refs)
      }
      if (attempt === 1 || calls + 2 > 6) throw Error('REJECTED')
      need = true
      draft = decision.parse(
        await ask('revision', mainPrompt, {
          ...payload(),
          allowed: [],
          previous: text,
          requiredFix: issue,
        }),
      )
      cp.draft = draft
      cp.revised = true
      await hooks.save?.(cp)
    }
    throw Error('REJECTED')
  } catch (err) {
    await hooks.check?.()
    hooks.signal?.throwIfAborted()
    const code =
      err instanceof Error && /^[A-Z0-9_]{2,35}$/.test(err.message)
        ? err.message
        : 'INVALID_OR_TIMEOUT'
    await emit('fallback', { code })
    return result(f.critical ? immediate : fallback, 'fallback', [], code)
  }
}
