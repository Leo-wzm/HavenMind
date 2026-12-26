import { mask, empty, type Input, type Facts, type Feedback, type context } from './domain'
import type { Source } from './knowledge'
type Context = ReturnType<typeof context>
type Plan = { focus: string; avoid: string[] }
export type ReadScope = Readonly<
  Partial<Record<'history' | 'memory' | 'feedback', boolean>> & {
    // These internal grants are issued only by the worker after the database has
    // excluded all history derived from memory. Neither flag is accepted by the API.
    unlinkedHistory?: boolean
    proposeOnly?: boolean
  }
>
// Tool grants and model visibility are different capabilities. A narrowed
// projection drops derived history as well, since it can quote a revoked card.
export function authorizeContext(input: Input, scope?: ReadScope): Input {
  if (!scope) return input
  const memory = scope.memory && input.remember !== false
  const cleanSession = scope.unlinkedHistory && input.remember === false && !input.memory.length
  const feedback = scope.feedback && (memory || cleanSession)
  const history = scope.history && feedback
  return {
    ...input,
    remember:
      !!memory || !!(scope.proposeOnly && input.isolated && input.remember && !input.memory.length),
    memory: memory ? input.memory : [],
    state: history ? input.state : empty(),
    history: history ? input.history : [],
    anchors: history ? input.anchors : [],
    feedback: feedback ? input.feedback : [],
  }
}

export function evidenceWindow(rows: Source[] | undefined, pressure: number) {
  // Evidence cards are short reviewed texts. Never strip trailing qualifications to fit.
  return rows?.slice(0, pressure >= 70 ? 2 : 3)
}
export function publicCard(s: Source) {
  // Derive the publisher from the admitted host. Do not copy untrusted
  // tool metadata, parameters or URLs to model inputs.
  const publisher = s.url.startsWith('https://www.nhs.uk/')
    ? 'NHS'
    : s.url.startsWith('https://www.nimh.nih.gov/')
      ? 'NIMH'
      : undefined
  return { id: s.id, subject: s.title, text: s.text, ...(publisher ? { publisher } : {}) }
}
function referenceSurface(rows?: Source[]) {
  if (!rows?.length || !rows.every((row) => publicCard(row).publisher)) return {}
  return {
    citationDisplay:
      '页面会将 citations 中的编号自动转成「查看依据」内可点击的原文链接。正文可提醒在此查看。不需写网址，不要声称无法提供链接。',
  }
}
export function qualifiers(f: Facts) {
  return [
    ...new Set(
      f.signals.flatMap((s) => [
        ...(s.other ? ['other'] : []),
        ...(s.past ? ['past'] : []),
        ...(s.fiction ? ['quote'] : []),
        ...(s.denied ? ['denied'] : []),
        ...(s.danger ? ['sensitive'] : []),
      ]),
    ),
  ]
}
export function dialogueView(
  c: Context,
  f: Facts,
  feedback: Feedback[],
  plan: Plan | undefined,
  rows: Source[] | undefined,
) {
  const recent = c.recent.map(({ role, text }) => ({ role, text: mask(text) }))
  const used = new Set([c.current.text, ...recent.map((t) => t.text)])
  const notes: { kind: string; text: string }[] = []
  const add = (kind: string, text?: string) => {
    if (!text || used.has(text)) return
    notes.push({ kind, text: mask(text) })
    used.add(text)
  }
  const latest = new Map((c.state.summary ?? []).map((s) => [s.kind, s]))
  for (const t of latest.values()) add(t.kind, t.text)
  for (const t of c.priority) {
    if (c.recent.some((r) => r.id === t.id)) continue
    if (/纠正|其实|更正|说错/.test(t.text) && latest.has('correction')) continue
    add('priority', t.text)
  }
  if (c.state.goalId !== c.current.id && !latest.has('goal')) add('goal', c.state.goal)
  for (const t of c.state.avoid) if (!c.current.text.startsWith(t)) add('avoid', t)
  if (c.state.pending && !recent.some((t) => t.text.startsWith(c.state.pending!)))
    add('previousQuestion', c.state.pending)
  const flags = qualifiers(f)
  // Stable rule text first. No private record, task, trace, or account identifiers leave the service.
  return {
    skill: c.skill,
    mode: c.state.mode,
    ...(notes.length ? { notes } : {}),
    ...(c.memory.length
      ? { memory: c.memory.map(({ kind, text }) => ({ kind, text: mask(text) })) }
      : {}),
    ...(recent.length ? { recent } : {}),
    ...(feedback.length
      ? {
          feedback: feedback
            .filter((row) => row.text.length <= 600)
            .slice(0, 3)
            .map(({ value, text }) => ({ value, text: mask(text) })),
          ...(feedback.some((row) => row.text.length > 600) ? { feedbackOmitted: true } : {}),
        }
      : {}),
    ...(flags.length ? { qualifiers: flags } : {}),
    current: { text: c.current.text },
    ...(plan ? { strategy: { focus: mask(plan.focus), avoid: plan.avoid.map(mask) } } : {}),
    ...(rows ? { sources: rows.map(publicCard) } : {}),
    ...referenceSurface(rows),
  }
}
export function reviewView(c: Context, f: Facts, text: string, refs: Source[]) {
  return {
    actualAction: '本轮未执行任何外部写操作，交接状态需本人另行查询',
    current: { text: c.current.text },
    qualifiers: qualifiers(f),
    mode: c.state.mode,
    avoid: c.state.avoid.map(mask),
    recent: c.recent.slice(-2).map(({ role, text }) => ({ role, text: mask(text) })),
    boundaries: c.state.summary
      ?.filter((s) => s.kind === 'boundary' || s.kind === 'correction')
      .map((s) => mask(s.text)),
    sources: refs.map(publicCard),
    ...referenceSurface(refs),
    draft: mask(text),
  }
}
