import { z } from 'zod'
import { q, tx, open, seal, requireRow, uid, Failure } from './db'
import { lock, owned, invalidateLinks, invalidate, candidate, event } from './store'
import { mask, canStore } from './domain'
const id = z.string().uuid(),
  version = z.number().int().positive()
export const mutation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('consent'), model: z.boolean(), remember: z.boolean(), epoch: version }),
  z.object({ op: z.literal('forget'), id, version }),
  z.object({ op: z.literal('confirm'), id, version }),
  z.object({
    op: z.literal('save'),
    text: z.string().trim().min(1).max(240),
    kind: z.enum(['preference', 'goal', 'event', 'strategy']),
    replace: id.optional(),
    days: z.number().int().min(1).max(30).optional(),
  }),
  z.object({ op: z.literal('clear'), id }),
  z.object({ op: z.literal('cancel'), id }),
  z.object({ op: z.literal('feedback'), id, value: z.enum(['helped', 'unhelpful', 'declined']) }),
  z.object({
    op: z.literal('preview'),
    recipient: z.string().trim().min(2).max(32).optional(),
    text: z.string().trim().min(1).max(500),
  }),
  z.object({ op: z.literal('submit'), id, version }),
  z.object({ op: z.literal('withdraw'), id, version }),
  z.object({ op: z.literal('demo_ack'), id, version }),
  z.object({ op: z.literal('demo_close'), id, version }),
])
// The account row is locked. Settle only pending edits before deleting either
// source: the FK on origin cascades, while replaced is a historical identifier.
async function settleEdits(c: import('pg').PoolClient, owner: string, thread: string | null) {
  const links = await q(
    `WITH retiring AS (
   SELECT m.id FROM memories m LEFT JOIN messages b ON b.id=m.origin
     LEFT JOIN runs r ON r.id=b.run
   WHERE m.owner=$1 AND (r.thread=$2 OR ($2::uuid IS NULL AND
     (m.expires<=now() OR r.created<now()-interval '30 days')))
 )
 SELECT e.id,e.replaced, (p.id IS NULL OR p.status<>'suspended' OR p.expires<=now()
   OR p.id IN (SELECT id FROM retiring)) AS lost_original
 FROM memories e LEFT JOIN memories p ON p.id=e.replaced AND p.owner=e.owner
 WHERE e.owner=$1 AND e.status='proposed' AND e.replaced IS NOT NULL AND
   (p.id IS NULL OR p.status<>'suspended' OR p.expires<=now()
   OR e.id IN (SELECT id FROM retiring) OR p.id IN (SELECT id FROM retiring))`,
    [owner, thread],
    c,
  )
  for (const link of links) {
    await q(
      "UPDATE memories SET body=null,status='revoked',version=version+1 WHERE owner=$1 AND id=$2 AND status='proposed'",
      [owner, link.id],
      c,
    )
    if (!link.lost_original)
      await q(
        "UPDATE memories SET status='active',version=version+1 WHERE owner=$1 AND id=$2 AND status='suspended' AND expires>now()",
        [owner, link.replaced],
        c,
      )
    await invalidateLinks(c, owner, 'retire_edit', undefined, link.id)
  }
}
// Keep a tombstone on derived turns even when a cascading delete removes the source edge.
async function retire(c: import('pg').PoolClient, owner: string, thread: string | null) {
  await settleEdits(c, owner, thread)
  await q(
    `UPDATE runs SET excluded=true WHERE owner=$1 AND id IN(
 SELECT u.run FROM (SELECT * FROM uses_memory UNION SELECT * FROM memory_sources) u JOIN memories m ON m.id=u.memory JOIN messages b ON b.id=m.origin JOIN runs src ON src.id=b.run
 WHERE src.owner=$1 AND (src.thread=$2 OR ($2 IS NULL AND src.created<now()-interval '30 days')))`,
    [owner, thread],
    c,
  )
}
export async function act(user: string, data: z.infer<typeof mutation>) {
  return tx(async (c) => {
    const a = await lock(c, user)
    switch (data.op) {
      case 'consent': {
        if (a.epoch !== data.epoch) throw new Failure('授权已变化，请刷新')
        await q(
          'UPDATE accounts SET model=$2,remember=$3 WHERE id=$1',
          [user, data.model, data.remember],
          c,
        )
        if (!data.remember)
          await q(
            "UPDATE memories SET status='active',version=version+1 WHERE owner=$1 AND status='suspended' AND expires>now()",
            [user],
            c,
          )
        if (!data.remember)
          await q(
            "UPDATE memories SET status='revoked',version=version+1,body=null WHERE owner=$1 AND status='proposed'",
            [user],
            c,
          )
        await invalidate(
          c,
          user,
          'consent:' + String(data.model) + ':' + String(data.remember),
          !data.remember,
        )
        break
      }
      case 'save': {
        if (!a.remember) throw new Failure('未开启个人记忆', 403)
        return {
          id: await candidate(c, user, data.text, data.kind, undefined, data.replace, data.days),
        }
      }
      case 'forget':
      case 'confirm': {
        const m = requireRow(
          (
            await q(
              "SELECT * FROM memories WHERE owner=$1 AND id=$2 AND version=$3 AND status IN ('proposed','active','suspended') FOR UPDATE",
              [user, data.id, data.version],
              c,
            )
          )[0],
        )
        if (data.op === 'confirm') {
          if (!m.body || !canStore(open<string>(m.body, user + m.id)))
            throw new Failure('记忆内容不可用')
          if (!a.remember || m.expires <= new Date() || m.status !== 'proposed')
            throw new Failure('候选不可用')
          if (m.topic) {
            const [conflict] = await q(
              "SELECT 1 FROM memories WHERE owner=$1 AND topic=$2 AND status='active' AND id<>$3 AND expires>clock_timestamp()",
              [user, m.topic, m.id],
              c,
            )
            if (conflict) throw new Failure('同主题偏好已改变，请重新确认')
          }
          if (m.replaced) {
            const prev = await q(
              "UPDATE memories SET status='superseded',version=version+1,body=null WHERE id=$1 AND owner=$2 AND status='suspended' AND expires>clock_timestamp() RETURNING id",
              [m.replaced, user],
              c,
            )
            if (!prev.length) throw new Failure('原条目已失效')
          }
          await q("UPDATE memories SET status='active',version=version+1 WHERE id=$1", [m.id], c)
        } else {
          await q(
            "UPDATE memories SET status='revoked',version=version+1,body=null WHERE owner=$1 AND (id=$2 OR replaced=$2)",
            [user, m.id],
            c,
          )
          if (m.replaced && m.status === 'proposed')
            await q(
              "UPDATE memories SET status='active',version=version+1 WHERE id=$1 AND owner=$2 AND status='suspended'",
              [m.replaced, user],
              c,
            )
        }
        if (data.op === 'forget' || m.replaced)
          await invalidateLinks(c, user, data.op, undefined, m.replaced ?? m.id)
        else
          await q(
            "INSERT INTO consent_log(owner,kind,version) VALUES($1,'confirm',$2)",
            [user, a.epoch],
            c,
          )
        break
      }
      case 'cancel': {
        const [r] = await q(
          "UPDATE runs SET status='cancelled',ended=now(),checkpoint=null WHERE owner=$1 AND id=$2 AND status IN ('queued','running') RETURNING id",
          [user, data.id],
          c,
        )
        if (r) await q("INSERT INTO events(run,stage) VALUES($1,'cancelled')", [r.id], c)
        break
      }
      case 'clear': {
        await owned(c, user, data.id)
        await retire(c, user, data.id)
        await invalidate(c, user, 'clear')
        await q('DELETE FROM conversations WHERE id=$1 AND owner=$2', [data.id, user], c)
        break
      }
      case 'feedback': {
        const [m] = await q(
          `SELECT m.id,r.thread,r.task,r.scope FROM messages m JOIN runs r ON m.run=r.id
           WHERE m.id=$1 AND r.owner=$2 AND m.role='assistant' AND r.status='published'
             AND NOT r.excluded AND r.created>clock_timestamp()-interval '30 days'`,
          [data.id, user],
          c,
        )
        requireRow(m)
        // Retrying the same click must not reorder the four most recent ratings
        // or interrupt a new turn that already used the current feedback.
        const changed = await q(
          `INSERT INTO feedback(id,owner,msg,value,created) VALUES($1,$2,$3,$4,clock_timestamp())
           ON CONFLICT(msg) DO UPDATE SET value=excluded.value,created=clock_timestamp()
           WHERE feedback.owner=excluded.owner AND feedback.value IS DISTINCT FROM excluded.value
           RETURNING id`,
          [uid(), user, m.id, data.value],
          c,
        )
        if (!changed.length || !m.task || m.scope !== 'standard') break
        // act, loadInput and publish serialize on the owner. Lock the active
        // row before checking events, so any in-flight safety decision committed
        // under that row lock is visible to the next statement.
        const [active] = await q(
          `SELECT id FROM runs WHERE owner=$1 AND thread=$2 AND task=$3 AND scope='standard'
           AND status='running' AND NOT excluded FOR UPDATE`,
          [user, m.thread, m.task],
          c,
        )
        if (!active) break
        const stale = await q(
          `UPDATE runs r SET status='cancelled',checkpoint=null,ended=clock_timestamp()
           WHERE r.id=$1 AND r.status='running'
             AND EXISTS(SELECT FROM events WHERE run=r.id AND stage='context_loaded')
             AND NOT EXISTS(SELECT FROM events WHERE run=r.id
               AND stage IN ('support','safety_check','screen_unavailable'))
           RETURNING r.id`,
          [active.id],
          c,
        )
        if (stale.length) await event(c, active.id, 'feedback_invalidated')
        break
      }
      case 'preview': {
        const ref = uid()
        const recipient = data.recipient
          ? requireRow(
              (
                await q(
                  'SELECT a.id,o.grant_version FROM operators o JOIN accounts a ON o.account=a.id WHERE o.enabled AND a.handle=$1 AND a.id<>$2 FOR SHARE OF o',
                  [data.recipient, user],
                  c,
                )
              )[0],
              '接收账号未获本机授权',
            )
          : null
        await q(
          'INSERT INTO handoff(id,owner,body,recipient,desk,grant_version) VALUES($1,$2,$3,$4,$5,$6)',
          [
            ref,
            user,
            seal(mask(data.text), user + ref),
            recipient?.id ?? null,
            !!recipient,
            recipient?.grant_version ?? null,
          ],
          c,
        )
        return { id: ref }
      }
      case 'demo_ack':
      case 'demo_close': {
        // Self-service rehearsal and explicitly assigned local operators are distinct.
        const [h] = await q(
          "SELECT status,version FROM handoff WHERE ((NOT desk AND owner=$1) OR (desk AND recipient=$1 AND EXISTS (SELECT FROM operators WHERE account=$1 AND enabled AND grant_version=handoff.grant_version FOR SHARE))) AND id=$2 AND created>now()-interval '30 days' FOR UPDATE",
          [user, data.id],
          c,
        )
        requireRow(h)
        const ack = data.op === 'demo_ack'
        const target = ack ? 'demo_acknowledged' : 'demo_closed'
        if (h.status === target) return { id: data.id }
        if (h.version !== data.version || h.status !== (ack ? 'simulated' : 'demo_acknowledged')) {
          throw new Failure('模拟回执已变化，请刷新')
        }
        const evidence = await q(
          ack
            ? 'UPDATE receipts SET acknowledged=now(),actor=$2 WHERE ref=$1 AND acknowledged IS NULL RETURNING ref'
            : 'UPDATE receipts SET closed=now() WHERE ref=$1 AND acknowledged IS NOT NULL AND closed IS NULL RETURNING ref',
          ack ? [data.id, user] : [data.id],
          c,
        )
        if (!evidence.length) throw new Failure('缺少模拟回执')
        await q('UPDATE handoff SET status=$1,version=version+1 WHERE id=$2', [target, data.id], c)
        return { id: data.id }
      }
      case 'withdraw': {
        // A preview ID is immutable. Revocation must win even if delivery or an
        // acknowledgement just advanced its version. Lock before touching jobs,
        // in the same order as deliver(), without loading the private body.
        requireRow(
          (
            await q(
              'SELECT id FROM handoff WHERE id=$1 AND owner=$2 FOR UPDATE',
              [data.id, user],
              c,
            )
          )[0],
        )
        await q(
          `UPDATE handoff SET status='withdrawn',body=NULL,version=version+1
           WHERE id=$1 AND owner=$2 AND (status IS DISTINCT FROM 'withdrawn' OR body IS NOT NULL)`,
          [data.id, user],
          c,
        )
        await q(
          "UPDATE jobs SET status='cancelled' WHERE ref=$1 AND status='pending'",
          [data.id],
          c,
        )
        break
      }
      case 'submit': {
        const r = requireRow(
          (
            await q(
              `SELECT id,version,status,confirmed,created,desk,recipient,grant_version
               FROM handoff WHERE id=$1 AND owner=$2 FOR UPDATE`,
              [data.id, user],
              c,
            )
          )[0],
        )
        // Edits create a new preview ID. Only a retry of the original draft
        // confirmation can be acknowledged without another state transition.
        if (
          data.version === 1 &&
          r.confirmed &&
          ['queued', 'simulated', 'demo_acknowledged', 'demo_closed'].includes(r.status)
        )
          return { id: r.id }
        if (r.version !== data.version) throw new Failure('预览已变化')
        if (r.status !== 'draft' || Date.now() - Number(r.created) > 86400000)
          throw new Failure('预览已失效')
        if (
          r.desk &&
          !(
            await q(
              'SELECT FROM operators WHERE account=$1 AND enabled AND grant_version=$2 FOR SHARE',
              [r.recipient, r.grant_version],
              c,
            )
          ).length
        )
          throw new Failure('接收账号已失效')
        await q(
          "UPDATE handoff SET status='queued',confirmed=now(),version=version+1 WHERE id=$1",
          [r.id],
          c,
        )
        await q(
          'INSERT INTO jobs(id,ref) VALUES($1,$2) ON CONFLICT(ref) DO NOTHING',
          [uid(), r.id],
          c,
        )
        break
      }
    }
    return { ok: true }
  })
}
export async function deliver(fail = false) {
  return tx(async (c) => {
    const [r] = await q(
      `SELECT h.id,h.recipient,h.desk,h.grant_version FROM handoff h WHERE h.created>now()-interval '30 days' AND h.status='queued' AND h.confirmed IS NOT NULL AND EXISTS(SELECT FROM jobs j WHERE j.ref=h.id AND j.status='pending' AND j.available<=now()) FOR UPDATE SKIP LOCKED LIMIT 1`,
      [],
      c,
    )
    if (!r) return
    const [j] = await q(
      "SELECT * FROM jobs WHERE ref=$1 AND status='pending' FOR UPDATE",
      [r.id],
      c,
    )
    if (!j) return
    if (
      r.desk &&
      !(
        await q(
          'SELECT FROM operators WHERE account=$1 AND enabled AND grant_version=$2 FOR SHARE',
          [r.recipient, r.grant_version],
          c,
        )
      ).length
    ) {
      // Revocation, a missing account or a changed grant cannot be repaired
      // by retrying the same preview. A new grant needs a new confirmation.
      await q("UPDATE jobs SET status='dead',attempts=attempts+1 WHERE id=$1", [j.id], c)
      await q("UPDATE handoff SET status='failed',version=version+1 WHERE id=$1", [r.id], c)
      return
    }
    if (fail) {
      await q(
        "UPDATE jobs SET attempts=attempts+1,status=CASE WHEN attempts>=2 THEN 'dead' ELSE 'pending' END,available=now()+interval '5 seconds' WHERE id=$1",
        [j.id],
        c,
      )
      if (j.attempts >= 2)
        await q("UPDATE handoff SET status='failed',version=version+1 WHERE id=$1", [r.id], c)
    } else {
      // Local demonstration only. Receipt and the state transition share a transaction.
      await q('INSERT INTO receipts(ref) VALUES($1) ON CONFLICT DO NOTHING', [r.id], c)
      await q("UPDATE handoff SET status='simulated',version=version+1 WHERE id=$1", [r.id], c)
      await q("UPDATE jobs SET status='done',attempts=attempts+1 WHERE id=$1", [j.id], c)
    }
  })
}
export async function cleanup() {
  await q('DELETE FROM sessions WHERE expires<=now()')
  await q('DELETE FROM limits WHERE expires<=now()')
  await q(
    "DELETE FROM handoff WHERE created<now()-interval '30 days' OR (status='draft' AND created<now()-interval '1 day')",
  )
  const owners = await q(
    `SELECT owner FROM memories WHERE expires<=now() AND body IS NOT NULL UNION SELECT owner FROM runs WHERE created<now()-interval '30 days'`,
  )
  for (const { owner } of owners)
    await tx(async (c) => {
      await lock(c, owner)
      await retire(c, owner, null)
      await invalidate(c, owner, 'expiry')
      await q(
        "UPDATE memories SET body=null,status='expired' WHERE owner=$1 AND expires<=now()",
        [owner],
        c,
      )
      await q(
        "UPDATE conversations SET title=$2 WHERE owner=$1 AND id IN (SELECT thread FROM runs WHERE owner=$1 AND created<now()-interval '30 days')",
        [owner, ''],
        c,
      )
      await q("DELETE FROM runs WHERE owner=$1 AND created<now()-interval '30 days'", [owner], c)
    })
}
export async function demoInbox(user: string) {
  const rows = await q(
    `SELECT h.id,h.owner,h.desk,h.version,h.body,h.status,r.created AS delivered,r.acknowledged,r.closed
    FROM handoff h JOIN receipts r ON r.ref=h.id
    WHERE ((NOT h.desk AND h.owner=$1) OR (h.desk AND h.recipient=$1 AND EXISTS(SELECT FROM operators WHERE account=$1 AND enabled AND grant_version=h.grant_version))) AND h.status IN ('simulated','demo_acknowledged','demo_closed')
    AND h.created>now()-interval '30 days' ORDER BY r.created DESC LIMIT 15`,
    [user],
  )
  return rows.map(({ owner, ...r }) => ({ ...r, body: open<string>(r.body, owner + r.id) }))
}
export async function listHandoff(user: string, c?: Parameters<typeof q>[2]) {
  const rows = await q(
    // Filter withdrawn records in SQL. Every remaining share must stay reachable
    // for revocation, regardless of the number of newer drafts.
    `SELECT id,version,status,body,created,desk,
            (SELECT handle FROM accounts WHERE id=handoff.recipient) AS recipient
     FROM handoff WHERE owner=$1 AND created>now()-interval '30 days' AND status<>'withdrawn'
       AND (status<>'draft' OR created>now()-interval '1 day')
     ORDER BY created DESC,id DESC`,
    [user],
    c,
  )
  return rows.map((r) => ({ ...r, body: r.body ? open<string>(r.body, user + r.id) : '' }))
}
export async function snapshot(user: string, selected?: string) {
  // A reply may be committed while the browser reads the conversation. Observe
  // messages, active run, data retention and consent at the SAME PostgreSQL snapshot.
  return tx(async (c) => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const read = (sql: string, args: unknown[]) => q(sql, args, c)

    const [profile] = await read('SELECT handle,model,remember,epoch FROM accounts WHERE id=$1', [
      user,
    ])
    const conversations = (
      await read(
        `SELECT id,
         CASE WHEN EXISTS(SELECT 1 FROM runs r WHERE r.owner=t.owner AND r.thread=t.id
           AND r.created<=now()-interval '30 days') THEN '' ELSE title END AS title
         FROM conversations t WHERE owner=$1 ORDER BY updated DESC LIMIT 80`,
        [user],
      )
    ).map((v) => ({ id: v.id, title: v.title ? open<string>(v.title, user + v.id) : '历史对话' }))
    const thread = selected ?? conversations[0]?.id
    if (thread)
      requireRow(
        (await read('SELECT id FROM conversations WHERE id=$1 AND owner=$2', [thread, user]))[0],
      )
    const memory = (
      await read(
        `SELECT id,kind,status,version,body,expires,replaced,topic FROM memories m WHERE m.owner=$1 AND status IN ('active','suspended','proposed') AND expires>now()
      AND (m.status<>'proposed' OR m.replaced IS NULL OR EXISTS(SELECT FROM memories p WHERE p.id=m.replaced AND p.owner=m.owner AND p.status='suspended' AND p.expires>now()))
      ORDER BY created DESC`,
        [user],
      )
    ).map((m) => ({ ...m, text: open<string>(m.body, user + m.id), body: undefined }))
    const messages = !thread
      ? []
      : (
          await read(
            `SELECT m.id,m.body,m.meta,m.role,m.created,f.value as feedback,r.status,r.id as run,(r.scope<>'standard') as isolated FROM messages m JOIN runs r ON m.run=r.id LEFT JOIN feedback f ON f.msg=m.id WHERE r.thread=$1 AND r.owner=$2 AND r.created>now()-interval '30 days' AND m.created>now()-interval '30 days' ORDER BY m.created DESC LIMIT 160`,
            [thread, user],
          )
        )
          .reverse()
          .map((m) => ({
            ...m,
            text: open<string>(m.body, user + m.id),
            body: undefined,
            meta: m.meta ? open(m.meta, user + m.id + 'meta') : undefined,
          }))
    const active = (
      await read(
        "SELECT id FROM runs WHERE thread=$1 AND owner=$2 AND created>now()-interval '30 days' AND status IN ('queued','running')",
        [thread ?? null, user],
      )
    )[0]?.id
    return {
      profile,
      conversations,
      thread,
      messages,
      memory,
      active,
      handoff: await listHandoff(user, c),
    }
  })
}
