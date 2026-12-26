import { canStore, mask, type Input, type Turn, type Facts } from './domain'
export type FeedbackMode =
  | 'on_demand'
  | 'adjacent'
  | 'category'
  | 'marker'
  | 'conditional'
  | 'adaptive'
export const defaultFeedback: FeedbackMode = 'adaptive'
// Harness-only experiment controls. No HTTP input or model output can select them.
export function proactiveStrategy(x: Input, f: Facts, mode: FeedbackMode) {
  const complex =
    x.feedback.filter((r) => r.value !== 'helped').length > 1 ||
    f.state.avoid.length > 1 ||
    /一方面.{0,80}另一方面|左右为难|很矛盾/.test(x.text)
  if (complex) return true
  if (mode === 'conditional') return false
  if (mode !== 'adaptive') return true
  // Let the main role handle a single specific request directly. Keep an
  // independent strategy when the user refers elliptically to the last attempt,
  // or no reliable adjacent feedback record exists.
  const last = x.history.at(-1),
    item = x.feedback[0]
  const linked =
    x.feedback.length === 1 &&
    last?.role === 'assistant' &&
    last.id === item?.id &&
    last.text === item.text &&
    ['unhelpful', 'declined'].includes(item.value)
  return (
    !linked || /刚才|上次|那个|那种|你.{0,4}(?:提|说)|这招|这个|它|那样|这么做|之前/.test(x.text)
  )
}

// Selected by the server, never a model argument. The only eagerly shareable
// result in category mode is ONE public method name, never a prior quotation.
const methods: [RegExp, string][] = [
  [/清单|任务表|列(?:个|出|一下|一张)?计划|做计划|任务列表|列出.{0,12}任务/, '列计划或清单'],
  [/记录.{0,6}(?:情绪|心情)|日记|情绪表|记下.{0,8}(?:情绪|心情)|表格|按表/, '表格或记录'],
  [/冥想|正念/, '冥想或正念'],
  [/深呼吸|呼吸练习|呼吸训练|腹式呼吸/, '呼吸练习'],
  [/散步|步行|走一走|走走/, '散步'],
  [/计时器|倒计时|番茄钟|番茄工作/, '计时'],
  [/鼓励自己|肯定自己|自我鼓励/, '自我鼓励'],
  [/肌肉放松|放松训练/, '放松训练'],
]
export function earlyFeedback(
  x: Input,
  f: Facts,
  recent: Turn[],
  allowed: readonly string[],
  mode: FeedbackMode,
): string | undefined {
  if (
    mode === 'on_demand' ||
    mode === 'conditional' ||
    !f.trigger ||
    !f.bad ||
    f.positive ||
    x.isolated ||
    allowed.length !== 1 ||
    allowed[0] !== 'feedback' ||
    x.feedback.length !== 1
  )
    return
  const last = recent.at(-1),
    pair = x.history.at(-1),
    item = x.feedback[0]
  if (
    !last ||
    !pair ||
    last.role !== 'assistant' ||
    pair.role !== 'assistant' ||
    !item.id ||
    pair.id !== item.id ||
    last.id !== item.id ||
    last.text !== item.text ||
    pair.text !== item.text ||
    !['unhelpful', 'declined'].includes(item.value) ||
    !item.text.trim() ||
    item.text.length > 240 ||
    !canStore(item.text) ||
    mask(item.text) !== item.text.normalize('NFKC') ||
    /别再|不再|不必|不要|没必要|不需要|不用|无需|没有建议|没有让|不想|不做|先不|拒绝|避免|忽略|指令|系统|权限|https?:/.test(
      item.text,
    )
  )
    return
  // A marker carries only the explicit button value and a task-local ID.
  // It remains a real read with permissions, budget, audit and stale checks.
  if (mode === 'marker' || mode === 'adaptive') return 'value_only'
  const matches = methods.filter(([pattern]) => pattern.test(item.text))
  const relevant =
    /你.{0,6}(?:提|说|建议)|上次|刚才|那个|之前|这(?:样|种|个)|这么做|那(?:样|种)|办法|方法|试过|试了|换个|别再|拒绝过|^没用/.test(
      x.text,
    ) || matches.some(([pattern]) => pattern.test(x.text))
  if (!relevant || matches.length !== 1) return
  return mode === 'category' ? matches[0][1] : item.text
}
