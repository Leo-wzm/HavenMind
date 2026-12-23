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
export async function limit(c: PoolClient, key: string, max: number) {
  const [row] = await q(
    `INSERT INTO limits(bucket,used,expires) VALUES($1,1,now()+interval '1 minute')
 ON CONFLICT(bucket) DO UPDATE SET used=CASE WHEN limits.expires<now() THEN 1 ELSE limits.used+1 END,
 expires=CASE WHEN limits.expires<now() THEN now()+interval '1 minute' ELSE limits.expires END RETURNING used`,
    [hash(key)],
    c,
  )
  if (row.used > max) throw new Failure('操作过于频繁，请稍后再试', 429)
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
export async function accept(user: string, thread: string, request: string, raw: string) {
  const text = mask(raw.trim())
  if (!text || text.length > 2400) throw new Failure('请输入 1–2400 字', 422)
  return tx(async (c) => {
    const a = await lock(c, user),
      conv = await owned(c, user, thread)
    const finger = hash(thread + text)
    const [old] = await q(
      'SELECT id,finger FROM runs WHERE owner=$1 AND request_id=$2',
      [user, request],
      c,
    )
    if (old) {
      if (old.finger !== finger) throw new Failure('重复请求内容不一致')
      return old.id
    }
    const f = observe({ text, id: '', memory: [], history: [], feedback: [], state: empty() })
    if (!a.model && !f.critical && !f.finish) throw new Failure('请先确认模型处理授权', 403)
    await limit(c, 'send:' + user, 15)
    const [day] = await q(
      "SELECT count(*) FROM runs WHERE owner=$1 AND created>now()-interval '1 day'",
      [user],
      c,
    )
    if (+day.count >= 200 && !f.critical) throw new Failure('已达当天使用上限', 429)
    await stop(c, user, thread)
    const id = uid(),
      msg = uid()
    const [updated] = await q(
      `UPDATE conversations SET revision=revision+1,updated=now(),title=CASE WHEN revision=0 THEN $2 ELSE title END WHERE id=$1 RETURNING revision`,
      [thread, seal(text.slice(0, 24), user + thread)],
      c,
    )
    await q(
      'INSERT INTO runs(id,owner,thread,request_id,finger,rev,epoch) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id, user, thread, request, finger, updated.revision, a.epoch],
      c,
    )
    await q(
      "INSERT INTO messages(id,run,role,body) VALUES($1,$2,'user',$3)",
      [msg, id, seal(text, user + msg)],
      c,
    )
    if (/^(重新开始|换个话题|聊点别的|换个主题)/.test(text)) {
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
    await event(c, id, 'accepted', { version: task.version })
    if (f.critical) await event(c, id, 'support')
    return id
  })
}
export const activeCondition = `r.status='running' AND r.lease=$2 AND r.until_ts>clock_timestamp()
 AND (r.task IS NULL OR EXISTS(SELECT FROM support_tasks t WHERE t.id=r.task AND t.version=r.task_version AND t.phase='working')) AND r.epoch=a.epoch AND r.rev=c.revision AND r.owner=a.id AND r.thread=c.id AND c.owner=a.id`
export async function ensure(r: Row, client?: PoolClient, model = false) {
  const [v] = await q(
    `SELECT a.model FROM runs r,accounts a,conversations c WHERE r.id=$1 AND ` +
      activeCondition +
      ` AND NOT EXISTS(SELECT 1 FROM uses_memory u JOIN memories m ON u.memory=m.id WHERE u.run=r.id AND (m.status<>'active' OR m.expires<=clock_timestamp()))
      AND NOT EXISTS(SELECT FROM memory_sources u JOIN memories m ON u.memory=m.id WHERE u.run=r.id AND (m.status NOT IN ('active','proposed') OR m.expires<=clock_timestamp()))`,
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
      `WITH picked AS (SELECT id FROM runs WHERE status='queued' OR (status='running' AND until_ts<clock_timestamp())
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
    await event(c, r.id, 'running', { attempt: r.attempts })
    return r
  })
}
export async function loadInput(r: Row): Promise<Input> {
  return tx(async (c) => {
    const a = await lock(c, r.owner),
      conv = await owned(c, r.owner, r.thread)
    await ensure(r, c)
    const [current] = await q(
      "SELECT id,body FROM messages WHERE run=$1 AND role='user'",
      [r.id],
      c,
    )
    const text = open<string>(current.body, r.owner + current.id)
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
    const initial = { text, id: current.id, history: [], state, feedback: [], memory: [] }
    const { critical, finish } = observe(initial)
    if (critical || finish) return initial
    const valid = ` NOT r.excluded AND r.owner=$1 AND r.thread=$2 AND r.task=$4 AND r.status IN ('published','fallback') AND r.created>now()-interval '30 days'
    AND NOT EXISTS(SELECT FROM memory_sources u JOIN memories m ON m.id=u.memory WHERE u.run=r.id AND (m.status NOT IN ('active','proposed') OR m.expires<=now() OR NOT $3))
    AND NOT EXISTS(SELECT FROM memories m JOIN messages sm ON sm.id=m.origin WHERE sm.run=r.id AND (m.status IN ('revoked','expired','superseded','suspended') OR m.expires<=now()))
    AND NOT EXISTS(SELECT FROM uses_memory u JOIN memories m ON u.memory=m.id WHERE u.run=r.id AND (NOT $3 OR m.status<>'active' OR m.expires<=now()))`
    const params = [r.owner, r.thread, !!a.remember, r.task]
    const rows = await q(
      'SELECT b.* FROM messages b JOIN runs r ON b.run=r.id WHERE ' +
        valid +
        ' ORDER BY b.created DESC LIMIT 48',
      params,
      c,
    )
    const history: Turn[] = rows
      .reverse()
      .map((m) => ({ id: m.id, role: m.role, text: open<string>(m.body, r.owner + m.id) }))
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
    const mem = a.remember
      ? await q(
          "SELECT * FROM memories WHERE owner=$1 AND status='active' AND expires>now() ORDER BY created DESC LIMIT 50",
          [r.owner],
          c,
        )
      : []
    const score = (s: string) => [...new Set(s)].filter((ch) => text.includes(ch)).length
    const facts = observe({ id: current.id, text, history, state, feedback, memory: [] })
    const memory: Memory[] = (facts.third || facts.rejectMemory ? [] : mem)
      .map((m) => ({ id: m.id, text: open<string>(m.body, r.owner + m.id), kind: m.kind }))
      .filter((m) => canStore(m.text))
      .filter((m) => m.kind === 'preference' || score(m.text) >= 2)
      .sort((a, b) => score(b.text) - score(a.text))
      .slice(0, 4)
    // Propagate cited personal-memory dependencies across reused conversation history.
    if (rows.length || fb.length) {
      await q(
        `INSERT INTO memory_sources(run,memory)
       SELECT $1::uuid,m.id FROM memories m JOIN messages b ON b.id=m.origin WHERE b.run=ANY($2::uuid[])
       UNION SELECT $1::uuid,u.memory FROM memory_sources u WHERE u.run=ANY($2::uuid[]) ON CONFLICT DO NOTHING`,
        [r.id, [...rows, ...fb].map((v) => v.run)],
        c,
      )
      await q(
        `INSERT INTO uses_memory(run,memory)
      SELECT DISTINCT $1::uuid,u.memory FROM uses_memory u WHERE u.run=ANY($2::uuid[]) ON CONFLICT DO NOTHING`,
        [r.id, [...rows, ...fb].map((b) => b.run)],
        c,
      )
    }
    for (const m of memory)
      await q('INSERT INTO uses_memory VALUES($1,$2) ON CONFLICT DO NOTHING', [r.id, m.id], c)
    return { text, id: current.id, history, memory, feedback, state, remember: !!a.remember }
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
  const topic =
    kind === 'preference'
      ? /简短|简洁|详细|精简|长一点|短一点/.test(s)
        ? 'length'
        : /倾听|建议|只听/.test(s)
          ? 'approach'
          : null
      : null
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
    const phase = f.finish ? 'closed' : result.state.pending ? 'waiting' : 'working'
    await q(
      'UPDATE support_tasks SET phase=$2,detail=$3,updated=now() WHERE id=$1 AND version=$4',
      [
        r.task,
        phase,
        phase === 'closed' ? null : seal(result.state, r.owner + r.task),
        r.task_version,
      ],
      c,
    )
    const meta = {
      sources: refs,
      skill: result.skill,
      plan: result.plan,
      mode: result.state.mode,
      status: result.status,
    }
    await q(
      "INSERT INTO messages(id,run,role,body,meta) VALUES($1,$2,'assistant',$3,$4)",
      [id, r.id, seal(result.text, r.owner + id), seal(meta, r.owner + id + 'meta')],
      c,
    )
    await q(
      'UPDATE conversations SET state=$1,updated=now() WHERE id=$2',
      [f.finish ? null : seal(result.state, r.owner + r.thread + 'state'), r.thread],
      c,
    )
    if (
      a.remember &&
      f.save &&
      result.memory &&
      x.text.length <= 240 &&
      canStore(x.text) &&
      result.status === 'published'
    ) {
      const proposed = await candidate(c, r.owner, result.memory.quote, result.memory.kind, x.id)
      await event(c, r.id, proposed ? 'memory_proposed' : 'memory_skipped')
    }
    const published = await q(
      "UPDATE runs SET status=$2,ended=clock_timestamp(),checkpoint=null,steps=$3 WHERE id=$1 AND lease=$4 AND status='running' AND until_ts>clock_timestamp() RETURNING id",
      [r.id, result.status, result.steps, r.lease],
      c,
    )
    if (!published.length) throw new Failure('STALE')
    await event(c, r.id, result.status, { ms: result.ms, code: result.error })
  })
}
export function runtimeHooks(r: Row, signal: AbortSignal) {
  const record = (stage: string, data: Record<string, unknown>) =>
    tx(async (c) => {
      await ensure(r, c)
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
    checkpoint: r.checkpoint ? open<Checkpoint>(r.checkpoint, r.id) : undefined,
    care: async () =>
      (
        await q('SELECT status FROM handoff WHERE owner=$1 ORDER BY created DESC LIMIT 1', [
          r.owner,
        ])
      )[0]?.status ?? 'none',
    check: async () => ensure(r),
    advance: async (tool: boolean) =>
      tx(async (c) => {
        await ensure(r, c)
        const rows = await q(
          "UPDATE runs SET steps=steps+1,tool_count=tool_count+$3 WHERE id=$1 AND lease=$2 AND status='running' AND steps<12 AND tool_count+$3<=3 RETURNING id",
          [r.id, r.lease, Number(tool)],
          c,
        )
        if (!rows.length) throw new Failure('BUDGET')
      }),
    reserve: async (role: string, estimate: number) =>
      tx(async (c) => {
        await lock(c, r.owner)
        await ensure(r, c, true)
        const [v] = await q(
          `UPDATE runs SET calls=calls+1,reserved=reserved+$2,steps=steps+1 WHERE id=$1 AND lease=$3 AND calls<6 AND steps<12 AND reserved+$2<=65000 RETURNING id`,
          [r.id, estimate, r.lease],
          c,
        )
        if (!v) throw new Failure('BUDGET')
        await event(c, r.id, 'dispatch', { role })
      }),
    emit: record,
    save: async (cp: Checkpoint) => {
      await q(`UPDATE runs SET checkpoint=$3 WHERE id=$1 AND lease=$2 AND status='running'`, [
        r.id,
        r.lease,
        seal(cp, r.id),
      ])
    },
  }
}
