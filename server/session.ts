import {
  empty,
  observe,
  privateTurn,
  resetTopic,
  summarize,
  type State,
  type Turn,
  type Input,
} from './domain'
import { Failure } from './db'
export type Ingress = {
  // null means the HTTP client omitted its snapshot. In-process callers can
  // omit the field when there is no browser draft.
  expectedEpoch?: number | null
  supplementTo?: string
  isolated?: boolean
  replace?: string
  expectIdle?: boolean
}
export function classify(text: string) {
  return observe({ text, id: '', history: [], memory: [], feedback: [], state: empty() })
}
export function joinTurns(first: string, second: string) {
  if (
    [first, second].some((t) => {
      const f = classify(t)
      return f.critical || f.finish || privateTurn(f) || resetTopic.test(t)
    })
  )
    throw new Failure('本条涉及隐私、结束或话题切换，请单独发送', 409)
  const merged = first + '\n' + second
  if (merged.length > 2400) throw new Failure('两条合计超过 2400 字，请缩短或单独发送', 422)
  if (privateTurn(classify(merged))) throw new Failure('这两条需要单独处理', 409)
  return merged
}
// Task state contains control information and pointers, not a second transcript.
export function saveTask(x: Input, state: State): State {
  const current: Turn = { id: x.id, role: 'user', text: x.text }
  const pins = new Map((x.anchors ?? []).map(({ kind, id }) => [kind, { kind, id }]))
  for (const { kind, id } of summarize([current])) pins.set(kind, { kind, id })
  const f = observe(x)
  if (f.act && x.state.mode === 'listen' && pins.get('boundary')?.id !== x.id) {
    const old = x.anchors?.find((t) => t.kind === 'boundary')
    if (old && classify(old.text).listen) pins.delete('boundary')
  }
  const changed = f.listen || f.act || /一起梳理|理一理/.test(x.text)
  return {
    mode: state.mode,
    modeId: changed ? x.id : x.state.modeId,
    avoid: [],
    pins: [...pins.values()],
    previousSkill: state.previousSkill,
    waiting: state.waiting,
    pending: state.pending,
    last: x.id,
  }
}
export function restoreTask(state: State, eligible: Turn[]) {
  const messages = new Map(eligible.filter((t) => t.role === 'user').map((t) => [t.id, t.text]))
  const anchors = (state.pins ?? []).flatMap(({ kind, id }) => {
    const text = messages.get(id)
    return text ? [{ kind, id, text }] : []
  })
  const active: State = { mode: 'explore', avoid: [] }
  if (state.last && messages.has(state.last)) {
    active.previousSkill = state.previousSkill
    active.waiting = state.waiting
    active.pending = state.pending
    active.last = state.last
  }
  if (state.modeId && messages.has(state.modeId)) {
    active.mode = state.mode
    active.modeId = state.modeId
  }
  const goal = anchors.find((t) => t.kind === 'goal')
  if (goal) {
    active.goal = goal.text
    active.goalId = goal.id
  }
  active.avoid = anchors
    .filter((t) => t.kind === 'feedback' && classify(t.text).bad)
    .map((t) => t.text)
  return { state: active, anchors }
}
