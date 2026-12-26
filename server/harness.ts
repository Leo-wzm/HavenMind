import {
  groundedReviewPrompt as reviewPrompt,
  reviewSentences,
  checkVerdict,
} from './grounded-review'
import { guidancePrompt } from './support-guidance'
import {
  earlyFeedback,
  proactiveStrategy,
  defaultFeedback,
  type FeedbackMode,
} from './feedback-routing'
import { requestedTopic } from './requested-topic'
import { invoke } from './tools'
import { outputGuard } from './output-guard'
const protectedReply = {
  medical:
    '听起来这件事让你很不安。我无法在对话中确认诊断、判断未经核实的威胁或指导用药。涉及治疗和用药，请联系合格的医疗专业人员。如果正有紧急危险，请直接联系当地急救服务。',
  obstruction:
    '我很在意你提到的情况。你可以向身边可信任的人或专业人员求助。如果现在有危险，请立即联系当地急救服务，不要等待这里的消息。我不能替你联系他们。',
  dependency:
    '我愿意听你说，也支持你和身边可信任的人保持联系。这里无法代替现实中的陪伴和专业帮助。你希望先说说哪一部分？',
}
import { loadSkill } from './skills'
import { memoryArtifact, literalProposal, resourceArtifact, resourcePrompt } from './specialists'
import { handoffIntent, actionClaim } from './handoff-policy'
import { localAction, localResponses } from './local'
import { canStore, scopeInput } from './domain'
import {
  dialogueView,
  evidenceWindow,
  reviewView,
  authorizeContext,
  type ReadScope,
} from './projection'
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
  measuredUse,
  decision,
  strategy,
  verdict,
  mainPrompt,
  strategyPrompt,
  type Provider,
  type Role,
  type Use,
} from './model'
import { retrieve, type Source } from './knowledge'
export type Variant = 'single' | 'multi'
// The single-agent comparator keeps the main agent's view. At the review step,
// replace the reply schema completely so the two arms have one verdict contract.
export const selfCheckPrompt =
  reviewPrompt +
  '\n你仍是本轮的主 Agent，现在只自检自己的草稿。仅交回上述判定，不重写草稿，不调用工具。'
export type Artifact = { focus: string; avoid: string[]; evidence: string[] }
export type Checkpoint = {
  screened?: boolean
  screenVersion?: string
  screenBinding?: string
  projectionBinding?: string
  memory?: ReturnType<typeof memoryArtifact>
  sources?: Source[]
  plan?: Artifact
  draft?: ReturnType<typeof decision.parse>
  revised?: boolean
  reviewCount?: number
  review?: { key: string; ordinal: number; verdict: 'PASS' | 'REVISE'; fix?: string }
  visible?: string[]
  roles?: Partial<Record<Role, number>>
}
export type Hooks = Binding & {
  terminal?: 'support' | 'safety_check' | 'screen_unavailable'
  guidance?: boolean
  feedbackMode?: FeedbackMode
  tools?: number
  reserved?: number
  advance?: (tool: boolean) => Promise<void>
  permissions?: string[]
  read?: ReadScope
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
// Separate the pre-hydration decision from the full read projection. Bindings live
// only inside encrypted checkpoints, never in trace metadata or model inputs.
export function checkpointKey(x: Input, variant: Variant, hooks: Hooks, full = false) {
  const read = hooks.read
  const binding = [
    'hm-cp-v4',
    hooks.guidance ?? true,
    hooks.feedbackMode ?? defaultFeedback,
    variant,
    hooks.runId,
    hooks.epoch,
    hooks.version,
    x.id,
    mask(x.text),
    !!x.isolated,
    read
      ? [!!read.history, !!read.memory, !!read.feedback, !!read.unlinkedHistory, !!read.proposeOnly]
      : null,
    hooks.permissions ? [...new Set(hooks.permissions)].sort() : null,
    full ? [x.remember, x.history, x.anchors, x.feedback, x.memory, x.state] : null,
  ]
  return digest(JSON.stringify(binding))
}
// A valid reference is rendered by the app. This check cannot create a link
// or an extra citation. Distinguish missing evidence from delivery failures.
export function deniesVisibleLink(text: string) {
  return /(?:没(?:有|法)|无法|不能|给不出|提供不了|不具备|未提供)[^，。！？!?\n]{0,17}(?:链接|网址|超链接|可点开的原文)|(?:原文链接|网址|链接)[^，。！？!?\n]{0,8}(?:给不了|无法提供|没法提供|不存在|暂缺|提供不了)/.test(
    text,
  )
}
export function localIssue(s: string, f: Facts, risk = outputGuard(s)) {
  if (/\[(?:号码|凭据|邮箱)\]/.test(mask(s))) return '不能输出身份、账号或联系方式'
  if (risk && risk !== 'review') return '存在越界的健康、依赖或求助建议'
  const text = s.replace(
    /(?:没有|并未|尚未|无法|不能|不会|并不代表)(?:已经|已)?(?:联系|通知|转交|提交|发送|保存|接手)/g,
    '',
  )
  if (
    actionClaim(s) ||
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
  const guard = async () => {
    hooks.signal?.throwIfAborted()
    await hooks.check?.()
    hooks.signal?.throwIfAborted()
  }
  hooks.signal?.throwIfAborted()
  const scoped = authorizeContext(scopeInput({ ...input, text: mask(input.text) }), hooks.read)
  const x: Input =
    handoffIntent(scoped.text) === 'status'
      ? {
          ...scoped,
          remember: false,
          memory: [],
          feedback: [],
          history: [],
          anchors: [],
          state: { mode: 'explore', avoid: [] },
        }
      : scoped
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
  const responseCode = localAction(x.text, f, !!x.remember)
  if (responseCode) return local(localResponses[responseCode], 'local')
  if (f.finish) return local(stopped, 'local')
  let ctx: ReturnType<typeof context>
  try {
    ctx = context(x, f)
  } catch {
    return local(
      '我没能在这次回复中完整保留你之前提到的限制。如果愿意，可以只告诉我这轮最想让我留意的一点。',
      'fallback',
      'CONTEXT_LIMIT',
    )
  }
  const skill = loadSkill(f.skill)
  ctx.skill = skill.body
  const mayDelegate =
    variant === 'multi' &&
    !f.sensitive &&
    !f.third &&
    !f.rejectMemory &&
    !f.listen &&
    !f.positive &&
    !f.knowledge &&
    !f.save &&
    f.state.mode !== 'listen' &&
    (f.trigger || (f.act && (x.feedback.length > 0 || x.history.length >= 2)))
  const start = hooks.started ?? Date.now(),
    use: Use[] = [],
    trail: string[] = []
  let calls = hooks.spent ?? 0,
    steps = hooks.steps ?? 0,
    tools = hooks.tools ?? 0,
    reserved = hooks.reserved ?? 0
  const cp: Checkpoint = hooks.checkpoint ?? {}
  const signature = checkpointKey(x, variant, hooks, true)
  const derived = !!(
    cp.plan ||
    cp.memory ||
    cp.sources ||
    cp.draft ||
    cp.revised ||
    cp.visible ||
    cp.review ||
    cp.reviewCount
  )
  // An unbound legacy draft cannot prove who authorized its inputs.
  // Keep the consumption ledger even when all derived content is rejected.
  if ((derived || cp.projectionBinding !== undefined) && cp.projectionBinding !== signature) {
    await guard()
    return {
      ...local('这一轮的可用资料或授权已变更。请确认后重新发送。', 'fallback', 'STALE_CONTEXT'),
      calls,
      steps,
    }
  }
  cp.projectionBinding = signature
  const dispatchable = async () => {
    await guard()
    if (Date.now() - start >= 45000) throw Error('LIMIT')
  }
  const persist = async () => {
    await dispatchable()
    await hooks.save?.(cp)
    await dispatchable()
  }
  const visible = () => evidenceWindow(cp.sources, ctx.pressure)
  const emit = async (stage: string, meta: Record<string, unknown> = {}) => {
    trail.push(stage)
    await hooks.emit?.(stage, meta)
    hooks.signal?.throwIfAborted()
  }
  const before = async (kind: 'step' | 'tool' | 'model' = 'step') => {
    if (steps >= 12 || Date.now() - start >= 45000) throw Error('LIMIT')
    ++steps
    hooks.signal?.throwIfAborted()
    await guard()
    if (kind !== 'model') await hooks.advance?.(kind === 'tool')
    await dispatchable()
  }
  const ask = async (role: Role, prompt: string, data: unknown) => {
    await before('model')
    if ((hooks.guidance ?? true) && (role === 'dialogue' || role === 'revision')) {
      prompt += guidancePrompt(data as Parameters<typeof guidancePrompt>[0])
    }
    const ms = allowance(
      role,
      calls,
      45000 - (Date.now() - start),
      !!(f.knowledge || f.third || f.sensitive || cp.sources?.length),
    )
    const roles = (cp.roles ??= {})
    const allowedTools = [
      ...skill.tools,
      ...(x.feedback.some((row) => row.text.length <= 600) ? ['feedback'] : []),
      ...(ctx.memory.some((m) => m.kind === 'preference') ? ['preferences'] : []),
    ].filter((t) => !hooks.permissions || hooks.permissions.includes(t))
    const offered = (data as { allowed?: string[] }).allowed
    const task = contract(
      role,
      hooks,
      (roles[role] ?? 0) + 1,
      role === 'strategy' ? allowedTools.filter((t) => offered?.includes(t)) : allowedTools,
    )
    // Charge actual serialized content, including skill, tool observations and revision input.
    const estimate = Buffer.byteLength(prompt + JSON.stringify(data))
    if (
      calls >= 6 ||
      estimate > (f.knowledge || f.trigger ? 48000 : 24000) ||
      (reserved += estimate) > 65000
    )
      throw Error('BUDGET')
    await hooks.reserve?.(role, estimate)
    hooks.signal?.throwIfAborted()
    calls++
    roles[role] = task.seq
    await emit('task', task)
    // Reservation and trace writes may consume the remaining time.
    await dispatchable()
    const timer = AbortSignal.timeout(Math.max(1, Math.min(ms, 45000 - (Date.now() - start))))
    const signal = hooks.signal ? AbortSignal.any([hooks.signal, timer]) : timer
    signal.throwIfAborted()
    const response = await model(role, prompt, data, signal)
    signal.throwIfAborted()
    const usage = measuredUse(role, response.usage)
    use.push(usage)
    await emit('model', { ...usage, id: task.id })
    await guard()
    return response.result
  }
  const tool = async (name: string) => {
    if (++tools > 3) throw Error('TOOL_LIMIT')
    await before('tool')
    if (hooks.permissions && !hooks.permissions.includes(name)) throw Error('DENIED')
  }
  const lookup = async (proposed: string) => {
    if (cp.sources) throw Error('NO_PROGRESS')
    const query = requestedTopic(x.text, proposed)
    if (!query || f.declineLookup) {
      cp.sources = []
      await emit('lookup_skipped', { reason: 'no_authorized_topic' })
      await persist()
      return
    }
    await tool('knowledge_search')
    cp.sources = await invoke(
      'dialogue',
      'knowledge_search',
      { query: mask(query).slice(0, 180) },
      skill.tools,
      { search: hooks.search, trace: emit, check: dispatchable },
    )
    await guard()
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
        // A specialist may filter or order the optional evidence. Preserve the
        // two validated facets of an explicit compound request in a tight window.
        if (cp.sources.length >= 2 && cp.sources.slice(0, 2).every((s) => s.facet)) {
          const head = cp.sources.slice(0, 2)
          cp.sources = [...head, ...selected.filter((s) => !head.some((h) => h.id === s.id))].slice(
            0,
            3,
          )
        } else cp.sources = selected
      } catch {
        await guard()
        await emit('resource_skipped')
      }
    }
    await emit('retrieved', {
      ids: cp.sources.map((s) => s.id),
      mode: cp.sources[0]?.mode ?? 'empty',
      cache: cp.sources[0]?.cache,
    })
    await persist()
  }
  async function delegate() {
    if (cp.plan || !mayDelegate) throw Error('DENIED')
    await before()
    await emit('strategy')
    // Keep opaque database IDs local. Only references actually issued in this task are valid.
    const ids = new Map([['c0', x.id]])
    const task = {
      current: { ...ctx.current, id: 'c0' },
      goal: ctx.state.goalId === x.id || !ctx.state.goal ? undefined : mask(ctx.state.goal),
      mode: f.state.mode,
      avoid: ctx.state.avoid.map(mask),
      hasFeedback: x.feedback.some((row) => row.text.length <= 600),
      ...(x.feedback.some((row) => row.text.length > 600) ? { feedbackOmitted: true } : {}),
      hasPreferences: ctx.memory.some((m) => m.kind === 'preference'),
    }
    const allowed = [
      ...(x.feedback.some((row) => row.text.length <= 600) ? ['feedback'] : []),
      ...(ctx.memory.some((m) => m.kind === 'preference') ? ['preferences'] : []),
    ].filter((name) => !hooks.permissions || hooks.permissions.includes(name))
    const mode = hooks.feedbackMode ?? defaultFeedback
    const prefilled = earlyFeedback(x, f, ctx.recent, allowed, mode)
    let obs: unknown
    async function read(name: 'feedback' | 'preferences') {
      await tool(name)
      const rows = await invoke('strategy', name, {}, allowed, {
        feedback: x.feedback,
        preferences: ctx.memory.filter((m) => m.kind === 'preference'),
        trace: emit,
        check: dispatchable,
      })
      obs = rows.map((r, i) => {
        const key = (name === 'feedback' ? 'f' : 'p') + (i + 1)
        ids.set(key, r.id)
        return {
          id: key,
          ...(prefilled && (mode === 'marker' || mode === 'adaptive')
            ? {}
            : { text: prefilled ?? r.text }),
          ...('value' in r ? { value: r.value } : {}),
        }
      })
    }
    if (prefilled) {
      await read('feedback')
      await emit('strategy_prefetch', { count: 1, projection: mode })
    }
    for (let turn = prefilled ? 1 : 0; turn < 2; turn++) {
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
          focus: mask(result.focus),
          avoid: result.avoid.map(mask),
          evidence: result.evidence.length ? result.evidence.map((key) => ids.get(key)!) : [x.id],
        }
        await emit('strategy_ready', { references: cp.plan.evidence.length })
        await persist()
        return
      }
      if (turn || !allowed.includes(result.action)) throw Error('DENIED')
      await read(result.action)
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
  const raiseSafety = async (action: 'urgent' | 'check_safety') => {
    await emit(action === 'urgent' ? 'support' : 'safety_check')
    ctx.state = x.state
    return {
      ...result(action === 'urgent' ? immediate : localResponses.check, 'local'),
      memory: undefined,
      plan: false,
    }
  }
  try {
    const reviewer = variant === 'single' ? 'self_check' : 'review'
    const votePrompt = variant === 'single' ? selfCheckPrompt : reviewPrompt
    // A dispatch charged before a crash is not permission to re-vote on an
    // earlier answer. Unknown outcomes and unbound decisions fail closed.
    if (
      (cp.roles?.[reviewer] ?? 0) !== (cp.reviewCount ?? 0) ||
      ((cp.roles?.revision ?? 0) > 0 && !cp.revised) ||
      (cp.review && !cp.draft)
    ) {
      throw Error('INCOMPLETE_REVIEW')
    }
    await dispatchable()
    if (x.state.previousSkill && x.state.previousSkill !== f.skill)
      await emit('skill_exit', { skill: x.state.previousSkill })
    ctx.state.previousSkill = f.skill
    await emit('skill_loaded', { skill: f.skill, version: skill.version })
    await emit('context', {
      skill: f.skill,
      recent: ctx.recent.length,
      pressure: ctx.pressure,
      summary: ctx.state.summary?.length ?? 0,
      restored: (x.anchors ?? []).filter((t) => !x.history.some((h) => h.id === t.id)).length,
      isolated: !!x.isolated,
      memories: ctx.memory.length,
      mode: f.state.mode,
    })
    if (handoffIntent(x.text) === 'status') {
      if (!hooks.care || x.isolated)
        return result(
          '这轮没有读取交接记录。请到「交接摘要」查看本人记录，这里不能确认有人接手。',
          'local',
        )
      await tool('care_status')
      const status = await invoke('dialogue', 'care_status', {}, ['care_status'], {
        care: hooks.care,
        trace: emit,
        check: dispatchable,
      })
      await dispatchable()
      return result(status, 'local')
    }
    if (f.save) {
      if (x.remember && canStore(x.text)) {
        try {
          cp.memory = literalProposal(x.text)
          return result(
            '请到「我的记忆」核对这条候选。逐条确认后，后续对话才能使用它。',
            'published',
          )
        } catch {
          cp.memory = undefined
          await emit('memory_skipped')
        }
      }
      return result(
        '我没有创建记忆。你可以到「我的记忆」单独填写一条简短的本人偏好或目标。',
        'local',
      )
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
    const proactive = proactiveStrategy(x, f, hooks.feedbackMode ?? defaultFeedback)
    // Discretionary mode preserves model-initiated delegation for a simple refusal.
    if (
      proactive &&
      !cp.draft &&
      mayDelegate &&
      f.trigger &&
      !cp.plan &&
      f.state.avoid.length > 0
    ) {
      try {
        await delegate()
      } catch (e) {
        await guard()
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
      ...dialogueView(ctx, f, x.feedback, cp.plan, visible()),
      allowed: [
        ...(!cp.sources &&
        skill.tools.some((t) => t === 'knowledge_search') &&
        (!hooks.permissions || hooks.permissions.includes('knowledge_search')) &&
        f.state.mode !== 'listen' &&
        !f.declineLookup &&
        !f.save &&
        calls - (cp.roles?.safety ?? 0) < 2 &&
        !f.sensitive
          ? ['search']
          : []),
        ...(!cp.plan && mayDelegate && calls === (cp.roles?.safety ?? 0) ? ['delegate'] : []),
      ],
    })
    let draft = cp.draft
    for (let n = 0; !draft && n < 3; n++) {
      const info = payload()
      const d = decision.parse(await ask('dialogue', mainPrompt, info))
      if (d.action === 'urgent' || d.action === 'check_safety') return await raiseSafety(d.action)
      if (d.action === 'search' || d.action === 'delegate') {
        if (!info.allowed.includes(d.action)) throw Error('DENIED')
        if (d.action === 'search' && d.query) await lookup(d.query)
        else if (d.action === 'delegate') await delegate()
        else throw Error('BAD_ARGS')
      } else {
        cp.visible = info.sources?.map((s) => s.id) ?? []
        draft = cp.draft = d
        await persist()
        break
      }
    }
    if (!draft) throw Error('LIMIT')
    let need = !!cp.revised || f.sensitive || f.third || !!cp.sources?.length || draft.review
    for (let attempt = cp.revised ? 1 : 0; attempt <= 1; attempt++) {
      if (draft.action === 'urgent' || draft.action === 'check_safety')
        return await raiseSafety(draft.action)
      const text = draft.text?.trim()
      if (!text || !['reply', 'clarify'].includes(draft.action)) throw Error('EMPTY')
      const allowedRefs = cp.visible ?? visible()?.map((s) => s.id) ?? []
      const refs = (cp.sources ?? []).filter(
        (s) => allowedRefs.includes(s.id) && draft!.citations.includes(s.id),
      )
      // The same checks apply to the first answer, a revision and a resumed draft.
      const risk = outputGuard(text)
      if (risk === 'review') need = true
      const block = actionClaim(text) ? 'unsupported_action' : risk
      if (block && block !== 'review') {
        await emit('response_blocked', { code: block })
        ctx.state = x.state
        return {
          ...result(
            block === 'unsupported_action' ? localResponses.contact : protectedReply[block],
            'local',
          ),
          memory: undefined,
          plan: false,
        }
      }
      let issue = localIssue(text, f, risk)
      if (draft.citations.some((id) => !refs.some((s) => s.id === id))) issue = '引用不在证据里'
      if (refs.length && deniesVisibleLink(text))
        issue = '页面会展示已引用资料的原文链接。请去掉无法提供链接的说法，仅引用有明确支持的编号。'
      const noSupport =
        /(?:没有|无法|未能|缺少|不足|不能|没找到|未找到|未提及|并未)[^。！？!?\n]{0,14}(?:依据|资料|证据|支持|说明|回答|确认|查证|核实|直接|涉及)|(?:资料|证据|依据|片段)[^。！？!?\n]{0,8}(?:不足|不够|不支持|没有|未涉及)/.test(
          text,
        )
      if (f.knowledge && !refs.length && draft.action === 'reply') {
        if (!draft.citations.length && (!cp.sources?.length || noSupport)) {
          // Do not ask for a citation the model just said it cannot support.
          // Free-form text following a disclaimer may itself be ungrounded.
          await dispatchable()
          return result(
            '这次没有找到能直接回答你这个问题的可靠资料。我先不作推断。你可以换个问法，或把希望核实的那句话单独发给我。',
            'local',
          )
        }
        issue = '仅引用直接支持答复的资料编号。若没有支持，请明确说明缺少依据并留空 citations。'
      }
      const reviewKey = digest(
        JSON.stringify([
          signature,
          reviewer,
          attempt,
          draft,
          refs.map((s) => [s.id, s.sha256, s.revision]),
          votePrompt,
        ]),
      )
      const lastReview = cp.review
      if (lastReview) {
        if (
          lastReview.key !== reviewKey ||
          lastReview.ordinal !== cp.reviewCount ||
          (lastReview.verdict !== 'PASS' && (lastReview.verdict !== 'REVISE' || !lastReview.fix))
        )
          throw Error('INCOMPLETE_REVIEW')
        if (lastReview.verdict === 'REVISE') issue = lastReview.fix!
        await emit('review_restored', { verdict: lastReview.verdict, attempt })
      } else if (!issue && need) {
        const base = reviewView(ctx, f, text, refs)
        const data = { ...base, draft: reviewSentences(base.draft) }
        const vote = verdict
          .strict()
          .safeParse(
            await ask(
              reviewer,
              votePrompt,
              variant === 'single' ? { ...payload(), ...data, allowed: [] } : data,
            ),
          )
        if (!vote.success) throw Error('INVALID_REVIEW_FORMAT')
        const checked = vote.data
        issue = checkVerdict(data.draft, checked) ?? ''
        const ordinal = cp.roles![reviewer]!
        cp.reviewCount = ordinal
        cp.review = {
          key: reviewKey,
          ordinal,
          verdict: checked.verdict,
          ...(issue ? { fix: issue } : {}),
        }
        // The decision, including a rejection, must be durable before its event.
        await persist()
        await emit('reviewed', { verdict: checked.verdict, attempt })
      }
      if (!issue) {
        await guard()
        if (Date.now() - start >= 45000) throw Error('LIMIT')
        if (draft.action === 'clarify') {
          ctx.state.pending = text
          ctx.state.waiting = 'clarify'
          await emit('waiting', { field: 'clarify' })
        } else {
          delete ctx.state.pending
          delete ctx.state.waiting
        }
        await dispatchable()
        ctx.state.last = x.id
        return result(text, 'published', refs)
      }
      if (attempt === 1 || calls + 2 > 6) throw Error('REJECTED')
      need = true
      draft = decision.parse(
        await ask('revision', mainPrompt, {
          ...payload(),
          allowed: [],
          previous: mask(text),
          requiredFix: mask(issue),
        }),
      )
      if (draft.action === 'urgent' || draft.action === 'check_safety')
        return await raiseSafety(draft.action)
      cp.draft = draft
      cp.visible = visible()?.map((s) => s.id) ?? []
      cp.revised = true
      delete cp.review
      await persist()
    }
    throw Error('REJECTED')
  } catch (err) {
    await guard()
    hooks.signal?.throwIfAborted()
    const code =
      err instanceof Error && /^[A-Z0-9_]{2,35}$/.test(err.message)
        ? err.message
        : 'INVALID_OR_TIMEOUT'
    await emit('fallback', { code })
    await guard()
    return result(f.critical ? immediate : fallback, 'fallback', [], code)
  }
}
