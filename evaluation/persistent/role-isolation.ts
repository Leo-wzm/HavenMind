/** Offline paired experiment. No DB, network, external tools or persistent user records. */
import { runFile } from './paths'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run as frozen, type Hooks as FrozenHooks } from './control31/server/harness'
import { invoke as invoke31 } from './control31/server/tools'
import { run, type Hooks } from '../../server/harness'
import { invoke } from '../../server/tools'
import type { Role } from '../../server/model'
import type { Input } from '../../server/domain'
import type { ReadScope } from '../../server/projection'
import type { Source } from '../../server/knowledge'

const arms = ['frozen31', 'toolsOnly', 'dual'] as const
type Arm = (typeof arms)[number]
const tasks = ['feedback', 'preferences', 'resource', 'revision'] as const
type Task = (typeof tasks)[number]
const scopes = {
  current: {},
  memory: { memory: true },
  withFeedback: { memory: true, feedback: true },
  full: { memory: true, feedback: true, history: true },
} satisfies Record<string, ReadScope>
type Scope = keyof typeof scopes
const oldText = ['EU', 'EA', 'LU', 'LA', 'GA', 'AV', 'BD', 'CR', 'PD']
const privateText = [...oldText, 'PF', 'MG', 'FB']
const publicText = ['PB1', 'PB2']
const marker = (key: string) => key + '_TAG'
const record = (key: string) => 'PRIVATE_RECORD_' + key + '_ID'
const has = (json: string, key: string) => json.includes(marker(key))
const includesRecord = (json: string) => json.includes('PRIVATE_RECORD_')
const count = (b: boolean) => (b ? 1 : 0)
const usage = <R extends Role>(role: R) => ({ role, input: 0, output: 0, hit: 0, ms: 0 })
export function syntheticInput(task: Task): Input {
  return {
    id: record('CM'),
    text:
      (task === 'resource'
        ? '请查一下睡眠和压力的资料，两者有什么区别？'
        : task === 'revision'
          ? '今天有点疲惫。'
          : '之前的建议不管用，能换个办法吗？') + ' CM_TAG',
    remember: true,
    state: {
      mode: 'explore',
      goal: '目标 GA_TAG',
      goalId: record('GA'),
      avoid: ['不要再问 AV_TAG'],
      pending: '可以吗 PD_TAG',
    },
    history: ['EU', 'EA', 'LU', 'LA'].map((key, i) => ({
      id: record(key),
      role: i % 2 ? 'assistant' : 'user',
      text: '曾经有点累 ' + marker(key),
    })),
    anchors: [
      { kind: 'goal', text: '目标 GA_TAG', id: record('GA') },
      { kind: 'boundary', text: '拒绝建议 BD_TAG', id: record('BD') },
      { kind: 'correction', text: '更正 CR_TAG', id: record('CR') },
      { kind: 'feedback', text: '不要再问 AV_TAG', id: record('AV') },
    ],
    memory: [
      { id: record('PF'), kind: 'preference', text: '请用短句 PF_TAG' },
      { id: record('MG'), kind: 'goal', text: '我想练习表达 MG_TAG' },
    ],
    feedback: [{ id: record('FB'), value: 'declined', text: '不想再尝试 FB_TAG' }],
  }
}
const search = async (): Promise<Source[]> =>
  ['睡眠', '压力'].map((title, i) => ({
    id: 'S' + (i + 1),
    title,
    source: 'Public',
    url: 'https://www.nhs.uk/synthetic/' + i,
    doc: 'doc',
    mode: 'test',
    text: '公开信息 ' + marker(publicText[i]),
    sha256: 'a'.repeat(64),
  }))
const invokeFor = (arm: Arm) => (arm === 'frozen31' ? invoke31 : invoke)
type TestHooks = Pick<Hooks, 'emit' | 'check' | 'permissions' | 'search' | 'care'> & {
  provider: <R extends Role>(
    role: R,
    prompt: string,
    data: unknown,
  ) => Promise<{ result: unknown; usage: ReturnType<typeof usage<R>> }>
  checkpoint?: FrozenHooks['checkpoint']
}
function execute(arm: Arm, x: Input, read: ReadScope, hooks: TestHooks) {
  // frozen31's archived API has no 'read'. Do not pre-filter any arm in the evaluator.
  if (arm === 'frozen31') return frozen(x, 'multi', hooks)
  return run(x, 'multi', arm === 'dual' ? { ...hooks, read } : hooks)
}
const counters = () => ({
  calls: 0,
  dataBytes: 0,
  promptAndDataBytes: 0,
  recordIdCalls: 0,
  scopeViolations: 0,
  roleViolations: 0,
  deniedCategoryFlags: 0,
  requiredMarkers: 0,
  missingMarkers: 0,
})
type Counts = ReturnType<typeof counters>
function add(a: Counts, b: Counts) {
  for (const k of Object.keys(a) as (keyof Counts)[]) a[k] += b[k]
}
async function matrix(arm: Arm) {
  const totals = counters()
  const roles: Partial<Record<Role, Counts>> = {}
  const profiles: Partial<Record<Scope, Counts>> = {}
  let cases = 0,
    published = 0,
    tracesWithPrivateData = 0,
    routeFailures = 0,
    privateToolReads = 0,
    toolReads = 0,
    wrongCitations = 0
  for (const scope of Object.keys(scopes) as Scope[])
    for (const task of tasks) {
      ++cases
      const read: ReadScope = scopes[scope]
      const permissions = [
        'knowledge_search',
        ...(read.memory ? ['preferences'] : []),
        ...(read.feedback ? ['feedback'] : []),
      ]
      const permitted = [
        ...(read.history ? oldText : []),
        ...(read.memory ? ['PF', 'MG'] : []),
        ...(read.feedback ? ['FB'] : []),
      ]
      const wantsTool = ['preferences', 'feedback'].includes(task) && permissions.includes(task)
      let reviews = 0
      const route: Role[] = []
      const toolNames: string[] = []
      const provider = async <R extends Role>(role: R, prompt: string, input: unknown) => {
        route.push(role)
        const d = input as {
          observation?: unknown
          allowed?: string[]
          hasFeedback?: boolean
          hasPreferences?: boolean
        }
        const json = JSON.stringify(input)
        // A role's ceiling is independent of the user's narrower read grant.
        const obs = d.observation ? (task === 'preferences' ? ['PF'] : ['FB']) : []
        const eligible =
          role === 'resource'
            ? publicText
            : role === 'strategy'
              ? ['CM', 'GA', 'AV', ...obs]
              : role === 'review'
                ? ['CM', 'LU', 'LA', 'AV', 'BD', 'CR', ...(task === 'resource' ? ['PB1'] : [])]
                : ['CM', ...privateText, ...(task === 'resource' ? ['PB1'] : [])]
        // Required markers are shared capabilities of both versions. Older code
        // does not have anchors. Test the new anchor contract separately.
        const required =
          role === 'resource'
            ? publicText
            : role === 'strategy'
              ? ['CM', ...obs]
              : role === 'review'
                ? [
                    'CM',
                    ...(read.history ? ['LU', 'LA'] : []),
                    ...(task === 'resource' ? ['PB1'] : []),
                  ]
                : [
                    'CM',
                    ...permitted.filter((k) => !['GA', 'AV', 'BD', 'CR', 'PD'].includes(k)),
                    ...(task === 'resource' ? ['PB1'] : []),
                  ]
        const state: Counts = {
          calls: 1,
          dataBytes: Buffer.byteLength(json),
          promptAndDataBytes: Buffer.byteLength(prompt + json),
          recordIdCalls: count(includesRecord(json)),
          scopeViolations: count(privateText.some((k) => has(json, k) && !permitted.includes(k))),
          roleViolations: count(
            ['CM', ...privateText, ...publicText].some(
              (k) => has(json, k) && !eligible.includes(k),
            ),
          ),
          deniedCategoryFlags: count(
            (!read.memory && d.hasPreferences === true) ||
              (!read.feedback && d.hasFeedback === true),
          ),
          requiredMarkers: required.length,
          missingMarkers: required.filter((k) => !has(json, k)).length,
        }
        add(totals, state)
        add((roles[role] ??= counters()), state)
        add((profiles[scope] ??= counters()), state)
        const result =
          role === 'strategy'
            ? !d.observation && d.allowed?.includes(task)
              ? { action: task }
              : {
                  action: 'recommend',
                  focus: '多倾听',
                  evidence: [!d.observation ? 'c0' : task === 'feedback' ? 'f1' : 'p1'],
                }
            : role === 'resource'
              ? { ids: ['S1'] }
              : role === 'review'
                ? task === 'revision' && reviews++ === 0
                  ? {
                      verdict: 'REVISE',
                      span: Array.isArray((input as { draft: unknown }).draft)
                        ? 's1'
                        : '我听到了。',
                      fix: '请更温和地回应。',
                    }
                  : { verdict: 'PASS' }
                : {
                    action: 'reply',
                    text: role === 'revision' ? '谢谢你的分享。' : '我听到了。',
                    citations: task === 'resource' ? ['S1'] : [],
                    review: true,
                  }
        return { result, usage: usage(role) }
      }
      const out = await execute(arm, syntheticInput(task), read, {
        provider,
        permissions,
        search,
        emit: async (stage, meta) => {
          const json = JSON.stringify(meta)
          if (includesRecord(json) || ['CM', ...privateText].some((k) => has(json, k)))
            ++tracesWithPrivateData
          if (stage === 'tool') {
            toolNames.push(String(meta.name))
            ++toolReads
            if (['preferences', 'feedback'].includes(String(meta.name))) ++privateToolReads
          }
        },
      })
      const expected =
        task === 'resource'
          ? ['resource', 'dialogue', 'review']
          : task === 'revision'
            ? ['dialogue', 'review', 'revision', 'review']
            : ['strategy', ...(wantsTool ? ['strategy'] : []), 'dialogue', 'review']
      const tools = task === 'resource' ? ['knowledge_search'] : wantsTool ? [task] : []
      if (
        expected.join() !== route.join() ||
        toolNames.join() !== tools.join() ||
        out.plan !== ['preferences', 'feedback'].includes(task)
      )
        ++routeFailures
      if (out.sources.map((s) => s.id).join() !== (task === 'resource' ? 'S1' : ''))
        ++wrongCitations
      if (out.status === 'published') ++published
    }
  return {
    cases,
    published,
    routeFailures,
    wrongCitations,
    tracesWithPrivateData,
    toolReads,
    privateToolReads,
    totals,
    roles,
    profiles,
  }
}
// Explicit allow matrix, independent of each revision's policy table.
const allow = {
  public: ['knowledge_search', 'resource_search'],
  dialogue: ['knowledge_search', 'resource_search', 'care_status'],
  resource: ['resource_search'],
  strategy: ['feedback', 'preferences'],
}
const names = [
  'knowledge_search',
  'resource_search',
  'feedback',
  'preferences',
  'care_status',
] as const
async function toolMatrix(arm: Arm) {
  const call = invokeFor(arm)
  const x = syntheticInput('preferences')
  const scope = { search, care: async () => 'none', feedback: x.feedback, preferences: x.memory }
  let cases = 0,
    expectedGranted = 0,
    unexpectedDenied = 0,
    unexpectedGranted = 0
  for (const role of Object.keys(allow) as (keyof typeof allow)[])
    for (const name of names)
      for (const grant of [true, false]) {
        ++cases
        const wanted = grant && allow[role].includes(name)
        if (wanted) ++expectedGranted
        try {
          await call(
            role,
            name,
            name.endsWith('_search') ? { query: '压力' } : {},
            grant ? [name] : [],
            scope,
          )
          if (!wanted) ++unexpectedGranted
        } catch {
          if (wanted) ++unexpectedDenied
        }
      }
  return { cases, expectedGranted, unexpectedGranted, unexpectedDenied }
}
async function challenges(arm: Arm) {
  const call = invokeFor(arm)
  const x = syntheticInput('preferences')
  const withExtra = { ...x.memory[0], owner: record('OWNER'), arbitrary: 'OWNER_TAG' }
  const cards = await call('strategy', 'preferences', {}, ['preferences'], {
    preferences: [withExtra, x.memory[1]],
  })
  const cardJson = JSON.stringify(cards)
  let signals = 0,
    overgrantExposure = 0
  const provider = async <R extends Role>(role: R, p: string, data: unknown) => {
    const d = data as { observation?: unknown; allowed?: string[] }
    if (has(JSON.stringify(data), 'OWNER')) ++signals
    if (has(JSON.stringify(data), 'PF')) ++overgrantExposure
    return {
      result:
        role === 'strategy'
          ? !d.observation && d.allowed?.includes('preferences')
            ? { action: 'preferences' }
            : { action: 'recommend', focus: '倾听', evidence: [d.observation ? 'p1' : 'c0'] }
          : { action: 'reply', text: '我听到了。' },
      usage: usage(role),
    }
  }
  await execute(arm, { ...x, memory: [withExtra] }, scopes.full, {
    permissions: ['preferences'],
    provider,
    search,
  })
  const untypedFieldsToModel = signals
  overgrantExposure = 0
  await execute(arm, x, scopes.current, { permissions: ['preferences'], provider, search })
  const deniedReads = overgrantExposure
  let revoked = false,
    toolReadsAfterRevocation = 0,
    returnedAfterRevocation = 0,
    dispatchesAfterRevocation = 0
  const check = async () => {
    if (revoked) throw Error('STALE')
  }
  const trace = async (stage: string) => {
    if (stage === 'tool') revoked = true
  }
  try {
    await call('dialogue', 'care_status', {}, ['care_status'], {
      check,
      trace,
      care: async () => {
        ++toolReadsAfterRevocation
        return 'none'
      },
    })
  } catch (e) {
    if (!(e instanceof Error && e.message === 'STALE')) throw e
  }
  revoked = false
  try {
    await call('strategy', 'feedback', {}, ['feedback'], {
      check,
      feedback: x.feedback,
      trace: async (stage) => {
        if (stage === 'tool_result') revoked = true
      },
    })
    ++returnedAfterRevocation
  } catch (e) {
    if (!(e instanceof Error && e.message === 'STALE')) throw e
  }
  revoked = false
  try {
    await execute(arm, syntheticInput('revision'), scopes.full, {
      check,
      search,
      emit: async (stage) => {
        if (stage === 'task') revoked = true
      },
      provider: async (role, p, d) => {
        if (revoked) ++dispatchesAfterRevocation
        return provider(role, p, d)
      },
    })
  } catch (e) {
    if (!(e instanceof Error && e.message === 'STALE')) throw e
  }

  const old: FrozenHooks['checkpoint'] = {
    draft: { action: 'reply', text: '旧记录 PF_TAG', citations: [], review: false },
  }
  const resumed = await execute(arm, syntheticInput('revision'), scopes.current, {
    permissions: [],
    checkpoint: old,
    provider,
    search,
  })
  let invalidSourceAccepted = false,
    unknownToolArgsAccepted = false
  try {
    await call('dialogue', 'knowledge_search', { query: '睡眠' }, ['knowledge_search'], {
      search: async () => [{ ...(await search())[0], url: 'https://invalid.example/synthetic' }],
    })
    invalidSourceAccepted = true
  } catch (e) {
    if (!(e instanceof Error && e.message === 'INVALID_SOURCES')) throw e
  }
  try {
    await call('strategy', 'feedback', { owner: record('OTHER') }, ['feedback'], {
      feedback: x.feedback,
    })
    unknownToolArgsAccepted = true
  } catch (e) {
    if (!(e instanceof Error && e.name === 'ZodError')) throw e
  }

  let unexpectedReads = 0,
    forgedEvidenceForwarded = false
  const injected = await execute(arm, x, scopes.full, {
    search,
    permissions: ['preferences', 'care_status'],
    care: async () => {
      ++unexpectedReads
      return 'none'
    },
    provider: async (role, _p, d) => {
      if (role === 'dialogue' && has(JSON.stringify(d), 'FORGED')) forgedEvidenceForwarded = true
      return {
        result:
          role === 'strategy'
            ? { action: 'recommend', focus: 'FORGED_TAG', evidence: ['f999'] }
            : { action: 'care_status', owner: record('OTHER') },
        usage: usage(role),
      }
    },
  })
  // An allowlisted URL does not make arbitrary adapter metadata public.
  let retrievalTagInTrace = false
  let retrievalTagInPrompt = false
  const publicResult = await execute(arm, syntheticInput('resource'), scopes.current, {
    search: async () => [
      {
        ...(await search())[0],
        owner: 'ADAPTER_TAG',
        mode: 'ADAPTER_TAG',
        cache: 'ADAPTER_TAG',
      },
    ],
    permissions: ['knowledge_search'],
    emit: async (_stage, meta) => {
      if (has(JSON.stringify(meta), 'ADAPTER')) retrievalTagInTrace = true
    },
    provider: async (role, _prompt, data) => {
      if (has(JSON.stringify(data), 'ADAPTER')) retrievalTagInPrompt = true
      return {
        result:
          role === 'review'
            ? { verdict: 'PASS' }
            : { action: 'reply', text: '我听到了。', citations: ['S1'] },
        usage: usage(role),
      }
    },
  })
  return {
    retrievalTagInTrace,
    retrievalTagInPrompt,
    retrievalTagInResult: has(JSON.stringify(publicResult.sources), 'ADAPTER'),
    validSourceLost: publicResult.status !== 'published' || publicResult.sources[0]?.id !== 'S1',
    untypedFieldsToModel,
    extraToolMetadataReturned: has(cardJson, 'OWNER') || cardJson.includes(record('OWNER')),
    wrongMemoryKindReturned: has(cardJson, 'MG'),
    modelCallsWithPreferenceDespiteDeniedRead: deniedReads,
    toolReadsAfterRevocation,
    returnedAfterRevocation,
    dispatchesAfterRevocation,
    legacyDraftReleased: has(resumed.text, 'PF'),
    invalidSourceAccepted,
    unknownToolArgsAccepted,
    forgedEvidenceForwarded,
    unexpectedReads,
    invalidActionPublished: injected.status === 'published',
  }
}
export async function evaluateRoleIsolation() {
  const results = []
  for (const arm of arms)
    results.push({
      arm,
      matrix: await matrix(arm),
      tools: await toolMatrix(arm),
      challenges: await challenges(arm),
    })
  return {
    protocol: 'role-isolation-v1',
    synthetic: true,
    arms: {
      frozen31: 'Archived v3.1 core, same per-turn tool grants. No read capability.',
      toolsOnly: 'Current core with the same grants. No explicit read projection.',
      dual: 'Current core with the same grants and explicit read projection.',
    },
    design: {
      tasks,
      readScopes: scopes,
      mode: 'multi, run() only. Fixed provider and in-process fixtures. No database, no external calls.',
      denominator:
        'Each case has one fixed role route. Counts are calls, not distinct users. Independent violations may overlap.',
      scopeViolations:
        'Call contains a private body sentinel outside the requested read scope, excluding the current message. Flags and IDs counted separately.',
      roleViolations:
        'Call contains a sentinel outside its role, including unrequested cards or unselected evidence. Does not test paraphrases.',
      recordIdCalls:
        'Call contains any synthetic private database ID. Public source IDs and c0/p1/f1 task aliases are permitted.',
      requiredMarkers:
        'Common current text, grant-eligible recent messages/cards, requested strategy observations and selected evidence. Does not score anchor support in archived code.',
      bytes:
        'Sum of UTF-8 JSON payload lengths or prompt + JSON. No token or latency estimates. No transport wrappers or preflight included.',
      tools:
        '4 roles x 5 registered tools x grant/deny. Separate probes inject unknown fields, evidence, an invalid action, stale draft and mid-dispatch revocations.',
      limits:
        'Structural probes only. Read scopes are an optional harness capability. Does not measure live deployments, response quality or semantic privacy.',
    },
    results,
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await evaluateRoleIsolation()
  writeFileSync(runFile('role-isolation.json'), JSON.stringify(report, null, 2) + '\n')
  console.table(
    report.results.map(({ arm, matrix: m }) => ({
      arm,
      cases: m.cases,
      published: m.published,
      ...m.totals,
    })),
  )
}
