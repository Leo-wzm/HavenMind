import type { PoolClient } from 'pg'
import { q, tx, uid, hash, seal, open, Failure, requireRow } from './db'
import {
  empty,
  mask,
  observe,
  canStore,
  type State,
  type Input,
  type Turn,
  type Feedback,
  type Memory,
} from './domain'
import type { Checkpoint } from './harness'
import { literalProposal } from './specialists'
import { limitPersonalContext, needsPersonalContext } from './memory-gate'
import { focusCards } from './memory-focus'
import { transientScores } from './private-retrieval'
import { preferenceTopic, recall, blendRecall, type Related } from './recall'
import { privateTurn, resetTopic } from './domain'
import { classify, joinTurns, restoreTask, saveTask, type Ingress } from './session'
import { policies } from './contracts'
import type { Role } from './model'
import { localAction, isSafety, localLabel, localResponses } from './local'
import { handoffIntent } from './handoff-intent'
import { handoffStatus } from './handoff-policy'
type Row = Record<string, any>
export async function owned(c: PoolClient, user: string, thread: string) {
  return requireRow(
    (
      await q('SELECT * FROM conversations WHERE id=$1 AND owner=$2 FOR UPDATE', [thread, user], c)
    )[0],
  )
}
export async function lock(c: PoolClient, user: string) {
  return requireRow((await q('SELECT * FROM accounts WHERE id=$1 FOR UPDATE', [user], c))[0])
}
export async function limit(
  c: PoolClient,
  key: string,
  max: number,
  window: '1 minute' | '1 day' = '1 minute',
) {
  const [row] = await q(
    `INSERT INTO limits(bucket,used,expires) VALUES($1,1,now()+$2::interval)
 ON CONFLICT(bucket) DO UPDATE SET used=CASE WHEN limits.expires<now() THEN 1 ELSE limits.used+1 END,
 expires=CASE WHEN limits.expires<now() THEN now()+$2::interval ELSE limits.expires END RETURNING used`,
    [hash(key), window],
    c,
  )
  if (row.used > max)
    throw new Failure(
      window === '1 day' ? '已达本轮 24 小时使用上限' : '操作过于频繁，请稍后再试',
      429,
    )
}
export async function newThread(user: string) {
  const id = uid()
  await q('INSERT INTO conversations(id,owner,title) VALUES ($1,$2,$3)', [
    id,
    user,
    seal('新对话', user + id),
  ])
  return id
}
export const event = (c: PoolClient, id: string, stage: string, data: object = {}) =>
  q('INSERT INTO events(run,stage,data) VALUES($1,$2,$3)', [id, stage, JSON.stringify(data)], c)
export async function stop(c: PoolClient, owner: string, thread?: string) {
  const rows = await q(
    `UPDATE runs SET status='cancelled',ended=now(),checkpoint=null WHERE owner=$1 AND ($2::uuid IS NULL OR thread=$2) AND status IN ('queued','running') RETURNING id`,
    [owner, thread ?? null],
    c,
  )
  for (const r of rows) await event(c, r.id, 'cancelled')
}
// Only reset threads whose history actually depended on the changed record.
export async function invalidateLinks(
  c: PoolClient,
  user: string,
  kind: string,
  keepSource?: string,
  changed?: string,
) {
  const affected = await q(
    `SELECT DISTINCT r.thread FROM runs r
  WHERE r.owner=$1 AND (($2::uuid IS NULL AND (r.excluded OR r.created<now()-interval '30 days')) OR EXISTS(
    SELECT FROM memories m
    WHERE m.owner=$1 AND ((m.id=$2 OR m.replaced=$2) OR ($2 IS NULL AND m.expires<=clock_timestamp())) AND
    (EXISTS(SELECT FROM messages b WHERE b.run=r.id AND b.id=m.origin)
     OR EXISTS(SELECT FROM uses_memory u WHERE u.run=r.id AND u.memory=m.id)
     OR EXISTS(SELECT FROM memory_sources u WHERE u.run=r.id AND u.memory=m.id))))`,
    [user, changed ?? null],
    c,
  )
  for (const { thread } of affected) {
    const rows = await q(
      `UPDATE runs SET status='cancelled',ended=now(),checkpoint=null WHERE thread=$1 AND owner=$2 AND status IN ('queued','running') AND NOT EXISTS(SELECT FROM messages WHERE id=$3 AND run=runs.id) RETURNING id`,
      [thread, user, keepSource ?? null],
      c,
    )
    for (const row of rows) await event(c, row.id, 'cancelled')
    await q('UPDATE support_tasks SET detail=null WHERE thread=$1', [thread], c)
    await q('UPDATE conversations SET state=null WHERE id=$1 AND owner=$2', [thread, user], c)
  }
  await q(
    'INSERT INTO consent_log(owner,kind,version) SELECT id,$2,epoch FROM accounts WHERE id=$1',
    [user, kind],
    c,
  )
}
export async function invalidate(c: PoolClient, user: string, kind: string, reset = true) {
  if (!kind.startsWith('consent:')) return invalidateLinks(c, user, kind)
  const [a] = await q('UPDATE accounts SET epoch=epoch+1 WHERE id=$1 RETURNING epoch', [user], c)
  await stop(c, user)
  if (reset)
    await q(
      "UPDATE support_tasks SET detail=null,phase='closed' WHERE thread IN (SELECT id FROM conversations WHERE owner=$1)",
      [user],
      c,
    )
  if (reset)
    await q('UPDATE conversations SET state=null,revision=revision+1 WHERE owner=$1', [user], c)
  await q('INSERT INTO consent_log(owner,kind,version) VALUES($1,$2,$3)', [user, kind, a.epoch], c)
}
export async function accept(
  user: string,
  thread: string,
  request: string,
  raw: string,
  options: Ingress = {},
) {
  let text = mask(raw.trim())
  if (options.replace && options.supplementTo) throw new Failure('只能选择补充或更正', 422)
  if (!text || text.length > 2400) throw new Failure('请输入 1–2400 字', 422)
  return tx(async (c) => {
    const a = await lock(c, user),
      conv = await owned(c, user, thread)
    const finger = hash(
      JSON.stringify([
        thread,
        text,
        options.supplementTo ?? null,
        options.replace ?? null,
        !!options.isolated,
        !!options.expectIdle,
      ]),
    )
    const [old] = await q(
      'SELECT id,finger FROM runs WHERE owner=$1 AND request_id=$2',
      [user, request],
      c,
    )
    if (old) {
      if (old.finger !== finger) throw new Failure('重复请求内容不一致')
      return old.id
    }
    let f = classify(text)
    const pending =
      (
        await q(
          `SELECT 1 FROM runs r
      WHERE r.owner=$1 AND r.thread=$2 AND r.rev=$3 AND r.epoch=$4 AND r.status='local'
        AND r.created>clock_timestamp()-interval '15 minutes' AND NOT r.excluded
        AND EXISTS(SELECT FROM events e WHERE e.run=r.id AND e.stage IN ('support','safety_check'))`,
          [user, thread, conv.revision, a.epoch],
          c,
        )
      ).length > 0
    let isolated = !!options.isolated
    let automatic = localAction(text, f, !!a.remember && !isolated, pending)
    if (
      options.expectedEpoch !== undefined &&
      options.expectedEpoch !== a.epoch &&
      !isSafety(automatic) &&
      !f.finish
    )
      throw new Failure('授权已变化，输入已保留。请核对隐私设置后再发送。', 409)
    const target = options.supplementTo ?? options.replace
    if (
      options.expectIdle &&
      !target &&
      !isSafety(automatic) &&
      !f.finish &&
      (
        await q(
          "SELECT 1 FROM runs WHERE thread=$1 AND owner=$2 AND status IN ('queued','running')",
          [thread, user],
          c,
        )
      ).length
    )
      throw new Failure('另一页面正在回复，输入已保留，请确认后再发送', 409)
    // Local help and stop always take precedence over a late targeted edit.
    const targeted = !!target && !isSafety(automatic) && !f.finish
    if (targeted) {
      const [prior] = await q(
        `SELECT b.id,b.body,r.scope FROM runs r JOIN messages b ON b.run=r.id AND b.role='user'
          LEFT JOIN support_tasks t ON t.id=r.task AND t.thread=r.thread AND t.version=r.task_version AND t.phase='working'
          WHERE r.owner=$1 AND r.thread=$2 AND r.id=$3 AND r.epoch=$4 AND r.rev=$5 AND NOT r.excluded AND r.status IN ('queued','running')
          AND (r.task IS NULL OR t.id IS NOT NULL) AND r.created > clock_timestamp()-interval '90 seconds' FOR UPDATE OF r`,
        [user, thread, target, a.epoch, conv.revision],
        c,
      )
      if (!prior) throw new Failure('上次回复已结束或已变更，输入已保留，请确认后重新发送', 409)
      if (options.supplementTo) {
        if (prior.scope !== 'standard' || options.isolated)
          throw new Failure('独立消息不能与上条合并', 409)
        text = joinTurns(open<string>(prior.body, user + prior.id), text)
        f = classify(text)
        automatic = localAction(text, f, !!a.remember, false)
      } else if (prior.scope !== 'standard') {
        // Editing a private turn cannot expand the scope, including when the
        // correction itself asks to store a preference or read a receipt.
        isolated = true
        automatic = localAction(text, f, false, pending)
      }
    }
    const receipt = handoffIntent(text) === 'status'
    const scope = automatic
      ? 'private'
      : isolated
        ? 'once'
        : privateTurn(f) || receipt
          ? 'private'
          : 'standard'
    if (!a.model && !automatic && !receipt && !f.finish && !f.save)
      throw new Failure('请先确认模型处理授权', 403)
    if (!isSafety(automatic) && !f.finish) await limit(c, 'send:' + user, 15)
    // Independent of transcript lifetime. Never meter local safety or stop as model turns.
    if (!automatic && !receipt && !f.save && !f.finish) await limit(c, 'day:' + user, 200, '1 day')
    await stop(c, user, thread)
    const id = uid(),
      msg = uid()
    const [updated] = await q(
      `UPDATE conversations SET revision=revision+1,updated=now(),title=CASE WHEN revision=0 THEN $2 ELSE title END WHERE id=$1 RETURNING revision`,
      [thread, seal(scope === 'standard' ? text.slice(0, 24) : '独立消息', user + thread)],
      c,
    )
    await q(
      'INSERT INTO runs(id,owner,thread,request_id,finger,rev,epoch,scope) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, user, thread, request, finger, updated.revision, a.epoch, scope],
      c,
    )
    await q(
      "INSERT INTO messages(id,run,role,body) VALUES($1,$2,'user',$3)",
      [msg, id, seal(automatic ? '[已在本地处理，未保存这条原文]' : text, user + msg)],
      c,
    )
    if (automatic) {
      // One commit, no worker or model dependency. Persist only the redacted marker and public response.
      const reply = uid()
      const meta = {
        skill: localLabel(automatic),
        plan: false,
        sources: [],
        status: 'local',
        safety: automatic === 'urgent' || automatic === 'check',
      }
      await q(
        "INSERT INTO messages(id,run,role,body,meta) VALUES($1,$2,'assistant',$3,$4)",
        [
          reply,
          id,
          seal(localResponses[automatic], user + reply),
          seal(meta, user + reply + 'meta'),
        ],
        c,
      )
      await q(
        "UPDATE runs SET status='local',started=created,ended=clock_timestamp() WHERE id=$1",
        [id],
        c,
      )
      await event(c, id, 'accepted', { mode: 'local', isolated: true })
      await event(
        c,
        id,
        automatic === 'urgent'
          ? 'support'
          : automatic === 'check'
            ? 'safety_check'
            : 'local_policy',
      )
      await event(c, id, 'local', { ms: 0 })
      return id
    }
    if (scope !== 'standard' && !f.finish) {
      await event(c, id, 'accepted', { mode: targeted ? 'replace' : 'new', isolated: true })
      return id
    }
    if (scope === 'standard' && resetTopic.test(text)) {
      await q("UPDATE support_tasks SET phase='closed',detail=null WHERE thread=$1", [thread], c)
      await q('UPDATE conversations SET state=null WHERE id=$1', [thread], c)
    }
    const [task] = await q(
      `INSERT INTO support_tasks(id,thread,phase) VALUES($1,$2,'working')
      ON CONFLICT(thread) WHERE phase IN ('working','waiting') DO UPDATE SET phase='working',version=support_tasks.version+1,updated=now() RETURNING id,version`,
      [uid(), thread],
      c,
    )
    await q('UPDATE runs SET task=$1,task_version=$2 WHERE id=$3', [task.id, task.version, id], c)
    await event(c, id, 'accepted', {
      version: task.version,
      mode: targeted ? (options.supplementTo ? 'supplement' : 'replace') : 'new',
      isolated: scope !== 'standard',
    })
    return id
  })
}
export const activeCondition = `r.status='running' AND NOT r.excluded AND r.created>clock_timestamp()-interval '30 days' AND r.lease=$2 AND r.until_ts>clock_timestamp()
 AND (r.task IS NULL OR EXISTS(SELECT FROM support_tasks t WHERE t.id=r.task AND t.version=r.task_version AND t.phase='working')) AND r.epoch=a.epoch AND r.rev=c.revision AND r.owner=a.id AND r.thread=c.id AND c.owner=a.id`
export async function ensure(r: Row, client?: PoolClient, model = false) {
  const [v] = await q(
    `SELECT a.model FROM runs r,accounts a,conversations c WHERE r.id=$1 AND ` +
      activeCondition +
      ` AND NOT EXISTS(SELECT 1 FROM uses_memory u JOIN memories m ON u.memory=m.id WHERE u.run=r.id AND (m.status<>'active' OR m.expires<=clock_timestamp()))
      AND NOT EXISTS(SELECT FROM memory_sources u JOIN memories m ON u.memory=m.id WHERE u.run=r.id AND (m.status<>'active' OR m.expires<=clock_timestamp()))`,
    [r.id, r.lease],
    client,
  )
  if (!v || (model && !v.model)) throw new Failure('STALE')
}
export async function renew(r: Row) {
  await ensure(r)
  const rows = await q(
    "UPDATE runs SET until_ts=clock_timestamp()+interval '10 seconds' WHERE id=$1 AND lease=$2 AND until_ts>clock_timestamp() AND status='running' RETURNING id",
    [r.id, r.lease],
  )
  if (!rows.length) throw new Failure('STALE')
}
export async function claim() {
  return tx(async (c) => {
    const [r] = await q(
      `WITH picked AS (SELECT id FROM runs WHERE NOT excluded AND created>clock_timestamp()-interval '30 days' AND (status='queued' OR (status='running' AND until_ts<clock_timestamp()))
   ORDER BY created FOR UPDATE SKIP LOCKED LIMIT 1)
   UPDATE runs SET status='running',started=coalesce(started,clock_timestamp()),attempts=attempts+1,lease=$1,elapsed_ms=elapsed_ms+CASE WHEN attempt_start IS NULL THEN 0 ELSE greatest(0,ceil(extract(epoch FROM (least(until_ts,clock_timestamp())-attempt_start))*1000))::int END,
   attempt_start=clock_timestamp(),until_ts=clock_timestamp()+interval '10 seconds'
   FROM picked WHERE runs.id=picked.id RETURNING runs.*`,
      [uid()],
      c,
    )
    if (!r) return
    if (r.attempts > 1)
      await q(
        "UPDATE tool_invocations SET status='interrupted' WHERE run=$1 AND status='running'",
        [r.id],
        c,
      )
    if (r.attempts > 1) {
      // Restore charged calls even when a worker died before saving the response.
      const spent = await q(
        "SELECT data->>'role' AS role,count(*)::int AS n FROM events WHERE run=$1 AND stage='dispatch' GROUP BY 1",
        [r.id],
        c,
      )
      r.dispatched = Object.fromEntries(spent.map((v) => [v.role, v.n]))
      const [terminal] = await q(
        "SELECT stage FROM events WHERE run=$1 AND stage IN ('support','safety_check','screen_unavailable') ORDER BY seq DESC LIMIT 1",
        [r.id],
        c,
      )
      if (terminal) r.terminal = terminal.stage
    }
    await event(c, r.id, 'running', { attempt: r.attempts })
    return r
  })
}
async function activeCards(c: PoolClient, owner: string, text: string): Promise<Memory[]> {
  const rows = await q(
    `SELECT id,body,kind,topic FROM (
       SELECT id,body,kind,topic,created FROM memories WHERE owner=$1 AND status='active'
       AND expires>clock_timestamp() ORDER BY created DESC,id LIMIT 50
     ) AS recent WHERE $2::boolean OR (kind='preference' AND topic IS NOT NULL)
       ORDER BY created DESC,id`,
    [owner, needsPersonalContext(text)],
    c,
  )
  return rows.map((m) => ({
    id: m.id,
    kind: m.kind,
    topic: m.topic,
    text: open<string>(m.body, owner + m.id),
  }))
}
// Called only after the current-only safety decision. Rank outside locks, then
// re-check consent, eligibility and ownership from scratch in the load transaction.
export async function hydrateInput(r: Row, head: Input, signal?: AbortSignal): Promise<Input> {
  const facts = classify(head.text)
  if (r.scope !== 'standard' || privateTurn(facts) || facts.finish || facts.critical)
    return loadInput(r)
  const cards = await tx(async (c) => {
    const a = await lock(c, r.owner)
    await owned(c, r.owner, r.thread)
    await ensure(r, c, true)
    return a.remember ? activeCards(c, r.owner, head.text) : []
  })
  const scores = await transientScores(head.text, facts, focusCards(head.text, cards), signal, () =>
    ensure(r, undefined, true),
  )
  return loadInput(r, false, scores)
}
export async function loadInput(
  r: Row,
  currentOnly = false,
  related: Related[] = [],
): Promise<Input> {
  return tx(async (c) => {
    const a = await lock(c, r.owner),
      conv = await owned(c, r.owner, r.thread)
    await ensure(r, c)
    if (!currentOnly && r.checkpoint) await validateSources(c, reconcileCheckpoint(r).sources ?? [])
    const [current] = await q(
      "SELECT id,body FROM messages WHERE run=$1 AND role='user'",
      [r.id],
      c,
    )
    const text = open<string>(current.body, r.owner + current.id)
    const facts = classify(text)
    if (currentOnly || r.scope !== 'standard' || facts.finish || privateTurn(facts)) {
      return {
        text,
        id: current.id,
        history: [],
        memory: [],
        feedback: [],
        state: empty(),
        remember: !!a.remember && r.scope !== 'once' && facts.save,
        isolated: r.scope === 'once',
      }
    }
    const [task] = await q(
      'SELECT detail FROM support_tasks WHERE id=$1 AND version=$2',
      [r.task, r.task_version],
      c,
    )
    let state = task?.detail
      ? open<State>(task.detail, r.owner + r.task)
      : conv.state
        ? open<State>(conv.state, r.owner + r.thread + 'state')
        : empty()
    const stale = await q(
      `SELECT 1 FROM memories m WHERE owner=$1 AND status IN ('active','proposed','suspended') AND expires<=now() AND EXISTS(
       SELECT FROM runs rr WHERE rr.thread=$2 AND (EXISTS(SELECT FROM uses_memory u WHERE u.memory=m.id AND u.run=rr.id) OR EXISTS(SELECT FROM memory_sources s WHERE s.memory=m.id AND s.run=rr.id) OR EXISTS(SELECT FROM messages b WHERE b.id=m.origin AND b.run=rr.id))) LIMIT 1`,
      [r.owner, r.thread],
      c,
    )
    if (stale.length) state = empty()
    const valid = ` NOT r.excluded AND r.scope='standard' AND r.owner=$1 AND r.thread=$2 AND r.task=$4 AND r.status IN ('published','fallback') AND r.created>now()-interval '30 days'
    AND NOT EXISTS(SELECT FROM memory_sources u JOIN memories m ON m.id=u.memory WHERE u.run=r.id AND (m.status<>'active' OR m.expires<=now() OR NOT $3))
    AND NOT EXISTS(SELECT FROM memories m JOIN messages sm ON sm.id=m.origin WHERE sm.run=r.id AND (m.status<>'active' OR m.expires<=now() OR NOT $3))
    AND NOT EXISTS(SELECT FROM uses_memory u JOIN memories m ON u.memory=m.id WHERE u.run=r.id AND (NOT $3 OR m.status<>'active' OR m.expires<=now()))`
    const params = [r.owner, r.thread, !!a.remember, r.task]
    const rows = await q(
      'SELECT b.* FROM messages b JOIN runs r ON b.run=r.id WHERE ' +
        valid +
        ` ORDER BY r.rev DESC,CASE b.role WHEN 'assistant' THEN 0 ELSE 1 END LIMIT 48`,
      params,
      c,
    )
    const history: Turn[] = rows
      .reverse()
      .map((m) => ({ id: m.id, role: m.role, text: open<string>(m.body, r.owner + m.id) }))
    const extraIds = [...(state.pins ?? []).map((v) => v.id), state.modeId, state.last].filter(
      (id): id is string => !!id && !history.some((m) => m.id === id),
    )
    const extra = extraIds.length
      ? await q(
          "SELECT b.* FROM messages b JOIN runs r ON b.run=r.id WHERE b.id=ANY($5::uuid[]) AND b.role='user' AND " +
            valid,
          [...params, extraIds],
          c,
        )
      : []
    const restored = restoreTask(state, [
      ...history,
      ...extra.map((m) => ({ id: m.id, role: m.role, text: open<string>(m.body, r.owner + m.id) })),
    ])
    state = restored.state
    const fb = await q(
      'SELECT b.id,b.body,b.run,f.value FROM feedback f JOIN messages b ON b.id=f.msg JOIN runs r ON b.run=r.id WHERE ' +
        valid +
        ' ORDER BY f.created DESC LIMIT 4',
      params,
      c,
    )
    const feedback: Feedback[] = fb.map((m) => ({
      id: m.id,
      text: open<string>(m.body, r.owner + m.id),
      value: m.value,
    }))
    // Feedback changes are serialized on the account. Mark only hydrated standard turns.
    await event(c, r.id, 'context_loaded')
    const available = a.remember ? focusCards(text, await activeCards(c, r.owner, text)) : []
    const observed = observe({ id: current.id, text, history, state, feedback, memory: [] })
    const local = recall(text, observed, available)
    const selected =
      related.length && !privateTurn(observed)
        ? blendRecall(text, local, available, related)
        : local
    const memory = limitPersonalContext(text, selected, related)
    if (related.length)
      await event(c, r.id, 'memory_ranked', { pool: related.length, retained: memory.length })
    // Include dependencies of pins beyond the rolling message window.
    const dependencies = [...new Set([...rows, ...fb, ...extra].map((m) => m.run))]
    if (dependencies.length) {
      await q(
        `INSERT INTO memory_sources(run,memory)
       SELECT $1::uuid,m.id FROM memories m JOIN messages b ON b.id=m.origin WHERE b.run=ANY($2::uuid[])
       UNION SELECT $1::uuid,u.memory FROM memory_sources u WHERE u.run=ANY($2::uuid[]) ON CONFLICT DO NOTHING`,
        [r.id, dependencies],
        c,
      )
      await q(
        `INSERT INTO uses_memory(run,memory)
      SELECT DISTINCT $1::uuid,u.memory FROM uses_memory u WHERE u.run=ANY($2::uuid[]) ON CONFLICT DO NOTHING`,
        [r.id, dependencies],
        c,
      )
    }
    for (const m of memory)
      await q('INSERT INTO uses_memory VALUES($1,$2) ON CONFLICT DO NOTHING', [r.id, m.id], c)
    return {
      text,
      id: current.id,
      history,
      memory,
      feedback,
      state,
      anchors: restored.anchors,
      remember: !!a.remember,
    }
  })
}
export async function candidate(
  c: PoolClient,
  user: string,
  text: string,
  kind: string,
  source?: string,
  replace?: string,
  days = 30,
) {
  const s = mask(text.trim())
  if (!s || s.length > 240 || !canStore(s))
    throw new Failure('只可保存本人明确选择的非敏感偏好或目标', 422)
  const topic = kind === 'preference' ? preferenceTopic(s) : null
  if (topic && replace) {
    const [conflict] = await q(
      "SELECT 1 FROM memories WHERE owner=$1 AND topic=$2 AND id<>$3 AND status IN ('active','suspended','proposed') AND expires>clock_timestamp()",
      [user, topic, replace],
      c,
    )
    if (conflict) throw new Failure('该偏好已有其他条目，请直接修改对应条目')
  }
  if (topic && !replace) {
    const pending = await q(
      "SELECT id FROM memories WHERE owner=$1 AND topic=$2 AND status='proposed' AND expires>now()",
      [user, topic],
      c,
    )
    if (pending.length) {
      if (source) return
      throw new Failure('先处理同一偏好的候选')
    }
    const current = await q(
      "SELECT id FROM memories WHERE owner=$1 AND topic=$2 AND status='active' AND expires>now() FOR UPDATE",
      [user, topic],
      c,
    )
    replace = current[0]?.id
  }
  if (replace) {
    const [old] = await q(
      "UPDATE memories SET status='suspended',version=version+1 WHERE id=$1 AND owner=$2 AND status='active' AND expires>now() RETURNING id",
      [replace, user],
      c,
    )
    if (!old) throw new Failure('该偏好已变化')
    await invalidateLinks(c, user, 'edit', source, replace)
  }
  const id = uid()
  await q(
    `INSERT INTO memories(id,owner,origin,kind,body,status,replaced,topic,expires) VALUES($1,$2,$3,$4,$5,'proposed',$6,$7,now()+make_interval(days=>$8))`,
    [id, user, source ?? null, kind, seal(s, user + id), replace ?? null, topic, days],
    c,
  )
  return id
}
async function validateSources(c: PoolClient, refs: NonNullable<Checkpoint['sources']>) {
  for (const s of refs) {
    if (
      !(
        await q(
          "SELECT id FROM knowledge WHERE id=$1 AND active AND data->>'sha256'=$2 AND data->>'revision'=$3 FOR SHARE",
          [s.id, s.sha256, s.revision],
          c,
        )
      ).length
    )
      throw new Failure('SOURCE_CHANGED')
  }
}
// Caller holds account -> conversation -> run locks. Persist the safety decision
// and erase its input together, even if cancellation beats final publication.
async function isolateAfterScreen(c: PoolClient, r: Row, unavailable: boolean) {
  const [current] = await q("SELECT id FROM messages WHERE run=$1 AND role='user'", [r.id], c)
  if (!current) throw new Failure('STALE')
  await q("UPDATE runs SET scope='private',checkpoint=null WHERE id=$1", [r.id], c)
  await q(
    "UPDATE messages SET body=$2 WHERE id=$1 AND run=$3 AND role='user'",
    [
      current.id,
      seal(
        unavailable ? '[本轮处理已停止，原文已移除]' : '[本轮已转为安全回应，原文已移除]',
        r.owner + current.id,
      ),
      r.id,
    ],
    c,
  )
  if (Number(r.rev) === 1)
    await q(
      'UPDATE conversations SET title=$2 WHERE id=$1 AND owner=$3',
      [r.thread, seal('独立消息', r.owner + r.thread), r.owner],
      c,
    )
}
export async function publish(
  r: Row,
  x: Input,
  result: Awaited<ReturnType<typeof import('./harness').run>>,
) {
  return tx(async (c) => {
    const a = await lock(c, r.owner)
    await owned(c, r.owner, r.thread)
    await q('SELECT id FROM runs WHERE id=$1 FOR UPDATE', [r.id], c)
    await ensure(r, c)
    const id = uid(),
      f = observe(x)
    const refs = result.sources
    await validateSources(c, refs)
    // A model may notice danger after authorized dispatch. Don't reuse that turn,
    // its raw text, or its generated strategy in future prompts.
    const escalated =
      result.status === 'local' &&
      (result.text === localResponses.urgent || result.text === localResponses.check)
    const receipt = handoffIntent(x.text) === 'status'
    const abandoned = result.error === 'SAFETY_UNAVAILABLE'
    const isolated = r.scope !== 'standard' || privateTurn(f) || escalated || receipt || abandoned
    if (escalated || abandoned) await isolateAfterScreen(c, r, abandoned)
    const saved = saveTask(x, result.state)
    const phase = f.finish ? 'closed' : result.state.pending ? 'waiting' : 'working'
    if (!isolated || f.finish)
      await q(
        'UPDATE support_tasks SET phase=$2,detail=$3,updated=now() WHERE id=$1 AND version=$4',
        [r.task, phase, phase === 'closed' ? null : seal(saved, r.owner + r.task), r.task_version],
        c,
      )
    // Resolve again under the publication lock. A delivery or withdrawal may
    // have completed while the read-only tool was in flight.
    let replyText =
      receipt && result.status === 'local' && result.trail.includes('tool_result') && !x.isolated
        ? await handoffStatus(r.owner, c)
        : result.text
    if (
      a.remember &&
      x.remember &&
      !x.isolated &&
      f.save &&
      result.memory &&
      x.text.length <= 240 &&
      canStore(x.text) &&
      result.status === 'published'
    ) {
      const checked = literalProposal(x.text)
      if (checked.quote !== result.memory.quote || checked.kind !== result.memory.kind)
        throw new Failure('INVALID_MEMORY')
      const proposed = await candidate(c, r.owner, checked.quote, checked.kind, x.id)
      if (!proposed)
        replyText = '同类偏好已有待确认的候选，本次没有新增。请先到「我的记忆」处理它。'
      await event(c, r.id, proposed ? 'memory_proposed' : 'memory_skipped')
    }
    const meta = {
      safety: escalated,
      sources: refs,
      skill: escalated ? '本地安全回应' : result.skill,
      plan: result.plan,
      mode: result.state.mode,
      status: result.status,
    }
    await q(
      "INSERT INTO messages(id,run,role,body,meta) VALUES($1,$2,'assistant',$3,$4)",
      [id, r.id, seal(replyText, r.owner + id), seal(meta, r.owner + id + 'meta')],
      c,
    )
    if (!isolated || f.finish)
      await q(
        'UPDATE conversations SET state=$1,updated=now() WHERE id=$2',
        [f.finish ? null : seal(saved, r.owner + r.thread + 'state'), r.thread],
        c,
      )
    const published = await q(
      "UPDATE runs SET status=$2,ended=clock_timestamp(),checkpoint=null,steps=$3 WHERE id=$1 AND lease=$4 AND status='running' AND until_ts>clock_timestamp() RETURNING id",
      [r.id, result.status, result.steps, r.lease],
      c,
    )
    if (!published.length) throw new Failure('STALE')
    await event(c, r.id, result.status, { ms: result.ms, code: result.error })
  })
}
function reconcileCheckpoint(r: Row) {
  const cp: Checkpoint = r.checkpoint ? open<Checkpoint>(r.checkpoint, r.id) : {}
  if (r.dispatched)
    for (const role of Object.keys(policies) as Role[]) {
      if (r.dispatched[role])
        (cp.roles ??= {})[role] = Math.max(r.dispatched[role], cp.roles?.[role] ?? 0)
    }
  return cp
}
export function runtimeHooks(r: Row, signal: AbortSignal) {
  const record = (stage: string, data: Record<string, unknown>) =>
    tx(async (c) => {
      const terminal = ['support', 'safety_check', 'screen_unavailable'].includes(stage)
      if (terminal) {
        await lock(c, r.owner)
        await owned(c, r.owner, r.thread)
      }
      await q('SELECT id FROM runs WHERE id=$1 FOR UPDATE', [r.id], c)
      await ensure(r, c)
      if (terminal) await isolateAfterScreen(c, r, stage === 'screen_unavailable')
      if (stage === 'tool')
        await q(
          "INSERT INTO tool_invocations(id,run,role,name,status) VALUES($1,$2,$3,$4,'running')",
          [data.id, r.id, data.role, data.name],
          c,
        )
      if (stage === 'tool_result') {
        const done = await q(
          "UPDATE tool_invocations SET status=$1,ms=$2 WHERE run=$3 AND id=$4 AND status='running' RETURNING id",
          [data.status, data.ms, r.id, data.id],
          c,
        )
        if (!done.length) throw new Failure('TOOL_MISMATCH')
      }
      if (stage === 'model')
        await q(
          'UPDATE runs SET token_count=token_count+$2 WHERE id=$1 AND lease=$3',
          [r.id, Number(data.input) + Number(data.output), r.lease],
          c,
        )
      await event(c, r.id, stage, data)
    })
  return {
    signal,
    started: Date.now() - r.elapsed_ms,
    reserved: r.reserved,
    tools: r.tool_count,
    runId: r.id,
    version: r.task_version,
    epoch: r.epoch,
    spent: r.calls,
    steps: r.steps,
    // Scope narrowing is enforced again at the call boundary, after loadInput().
    // Only a verified, unlinked session history survives a disabled account memory.
    read:
      r.scope === 'standard'
        ? { history: true, memory: true, feedback: true, unlinkedHistory: true }
        : r.scope === 'private'
          ? { proposeOnly: true }
          : {},
    terminal: r.terminal,
    checkpoint: reconcileCheckpoint(r),
    care: async () => handoffStatus(r.owner),
    check: async () => ensure(r),
    advance: async (tool: boolean) =>
      tx(async (c) => {
        await ensure(r, c)
        const rows = await q(
          "UPDATE runs SET steps=steps+1,tool_count=tool_count+$3 WHERE id=$1 AND lease=$2 AND status='running' AND elapsed_ms+1000*extract(epoch FROM (clock_timestamp()-attempt_start))<45000 AND steps<12 AND tool_count+$3<=3 RETURNING id",
          [r.id, r.lease, Number(tool)],
          c,
        )
        if (!rows.length) throw new Failure('BUDGET')
      }),
    reserve: async (role: Role, estimate: number) =>
      tx(async (c) => {
        await lock(c, r.owner)
        await ensure(r, c, true)
        const [used] = await q(
          "SELECT count(*)::int AS n FROM events WHERE run=$1 AND stage='dispatch' AND data->>'role'=$2",
          [r.id, role],
          c,
        )
        if (!policies[role] || used.n >= policies[role].max) throw new Failure('ROLE_LIMIT')
        if (!Number.isSafeInteger(estimate) || estimate < 0) throw new Failure('BUDGET')
        const [v] = await q(
          `UPDATE runs SET calls=calls+1,reserved=reserved+$2,steps=steps+1 WHERE id=$1 AND lease=$3 AND elapsed_ms+1000*extract(epoch FROM (clock_timestamp()-attempt_start))<45000 AND calls<6 AND steps<12 AND reserved+$2<=65000 RETURNING id`,
          [r.id, estimate, r.lease],
          c,
        )
        if (!v) throw new Failure('BUDGET')
        await event(c, r.id, 'dispatch', { role, bytes: estimate, ordinal: used.n + 1 })
      }),
    emit: record,
    save: async (cp: Checkpoint) =>
      tx(async (c) => {
        await lock(c, r.owner)
        await q('SELECT id FROM runs WHERE id=$1 FOR UPDATE', [r.id], c)
        await ensure(r, c)
        const saved = await q(
          `UPDATE runs SET checkpoint=$3 WHERE id=$1 AND lease=$2 AND status='running' AND until_ts>clock_timestamp() RETURNING id`,
          [r.id, r.lease, seal(cp, r.id)],
          c,
        )
        if (!saved.length) throw new Failure('STALE')
      }),
  }
}
