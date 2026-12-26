import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { q, uid, hash, password, matches, Failure, requireRow, tx } from '../../../server/db'
import { newThread, accept, limit } from '../../../server/store'
import { act, mutation, snapshot, demoInbox } from '../../../server/actions'
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
const id = z.string().uuid()
const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
const auth = z.object({
  handle: z
    .string()
    .trim()
    .regex(/^[\p{L}\d_.-]{2,32}$/u),
  password: z.string().min(8).max(128),
})
const cookie = 'hm63_persistent'
async function stream(req: NextRequest, user: string, run: string) {
  const after = Math.max(0, Number(req.headers.get('last-event-id')) || 0)
  const owner = await q('SELECT id FROM runs WHERE id=$1 AND owner=$2', [run, user])
  requireRow(owner[0])
  let cancel = false
  return new Response(
    new ReadableStream({
      async start(controller) {
        let seq = after
        const encode = new TextEncoder()
        try {
          for (let i = 0; !cancel && !req.signal.aborted && i < 140; i++) {
            const [current] = await q(
              'SELECT r.status FROM runs r JOIN sessions s ON r.owner=s.owner WHERE r.id=$1 AND r.owner=$2 AND s.digest=$3 AND s.expires>now()',
              [run, user, hash(req.cookies.get(cookie)?.value ?? '')],
            )
            if (!current) break
            const rows = await q(
              'SELECT seq,stage FROM events WHERE run=$1 AND seq>$2 ORDER BY seq',
              [run, seq],
            )
            for (const r of rows) {
              seq = +r.seq
              controller.enqueue(
                encode.encode(`id: ${seq}\ndata: ${JSON.stringify({ run, stage: r.stage })}\n\n`),
              )
            }
            if (!['running', 'queued'].includes(current.status)) {
              controller.enqueue(encode.encode('event: done\ndata: {}\n\n'))
              break
            }
            if (i % 20 === 0) controller.enqueue(encode.encode(': ping\n\n'))
            await new Promise((res) => setTimeout(res, 350))
          }
        } catch {
        } finally {
          if (!cancel) controller.close()
        }
      },
      cancel() {
        cancel = true
      },
    }),
    {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      },
    },
  )
}
async function handle(req: NextRequest) {
  try {
    const path = req.nextUrl.pathname.slice(5)
    const post = req.method === 'POST'
    if (!post && path === 'health') {
      const [health] =
        await q(`SELECT EXISTS(SELECT FROM worker_health WHERE last_seen>now()-interval '30 seconds') AS worker,
  (SELECT configured FROM worker_health LIMIT 1) AS configured,(SELECT count(*)::int FROM knowledge WHERE active AND embedding IS NOT NULL) AS chunks`)
      return json(health, health.worker && health.chunks ? 200 : 503)
    }
    if (post) {
      const origin = req.headers.get('origin')
      if (
        !req.headers.get('content-type')?.startsWith('application/json') ||
        req.headers.get('x-haven') !== '1' ||
        (origin && new URL(origin).host !== req.headers.get('host'))
      )
        throw new Failure('请求来源不匹配', 403)
      if (+(req.headers.get('content-length') || 0) > 20000) throw new Failure('请求过长', 413)
    }
    const data = post ? await req.json() : {}
    const token = hash(req.cookies.get(cookie)?.value ?? '')
    if (post && (path === 'register' || path === 'login')) {
      const { handle, password: pw } = auth.parse(data)
      await tx((c) => limit(c, 'auth:' + handle, 10))
      let [a] = await q('SELECT * FROM accounts WHERE handle=$1', [handle])
      if (path === 'register') {
        const salt = uid(),
          key = uid()
        const rows = await q(
          'INSERT INTO accounts(id,handle,salt,pass) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
          [key, handle, salt, (await password(pw, salt)).toString('hex')],
        )
        if (!rows.length) throw new Failure('名称已使用')
        await newThread(key)
        a = rows[0]
      } else if (!a || !(await matches(pw, a.salt, a.pass)))
        throw new Failure('名称或密码有误', 401)
      const key = uid() + uid()
      await q("INSERT INTO sessions(digest,owner,expires) VALUES($1,$2,now()+interval '7 days')", [
        hash(key),
        a.id,
      ])
      const response = json({ ok: true })
      response.headers.set('x-haven-session', hash('ui:' + hash(key)))
      response.cookies.set(cookie, key, {
        httpOnly: true,
        sameSite: 'strict',
        secure: req.nextUrl.protocol === 'https:',
        path: '/',
        maxAge: 604800,
      })
      return response
    }
    const [s] = await q('SELECT owner FROM sessions WHERE digest=$1 AND expires>now()', [token])
    if (!s) return json({ error: '请先登录' }, 401)
    const binding = hash('ui:' + token)
    const supplied = req.headers.get('x-haven-session')
    if ((post || supplied !== null) && supplied !== binding) {
      const stale = json({ error: '登录状态已变化，请刷新页面' }, 409)
      stale.headers.set('x-haven-stale', '1')
      return stale
    }
    const bound = (data: unknown) => {
      const response = json(data)
      response.headers.set('x-haven-session', binding)
      return response
    }
    if (post && path === 'logout') {
      await q('DELETE FROM sessions WHERE digest=$1', [token])
      const response = json({ ok: true })
      response.cookies.delete(cookie)
      return response
    }
    if (!post && path === 'inbox') return bound(await demoInbox(s.owner))
    if (!post && path === 'state')
      return bound(
        await snapshot(
          s.owner,
          id.optional().parse(req.nextUrl.searchParams.get('thread') ?? undefined),
        ),
      )
    if (post && path === 'threads') return json({ id: await newThread(s.owner) })
    if (post && path === 'actions') return json(await act(s.owner, mutation.parse(data)))
    if (post && path === 'runs') {
      const r = z
        .object({
          thread: id,
          request: id,
          text: z.string().max(2400),
          expectedEpoch: z.number().int().positive().optional(),
          supplementTo: id.optional(),
          replace: id.optional(),
          isolated: z.boolean().optional(),
          expectIdle: z.boolean().optional(),
        })
        .strict()
        .parse(data)
      return json(
        {
          id: await accept(s.owner, r.thread, r.request, r.text, {
            expectedEpoch: r.expectedEpoch ?? null,
            supplementTo: r.supplementTo,
            replace: r.replace,
            isolated: r.isolated,
            expectIdle: r.expectIdle,
          }),
        },
        202,
      )
    }
    if (!post && path.startsWith('runs/')) {
      const [, run, suffix] = path.split('/')
      if (suffix === 'events') return await stream(req, s.owner, id.parse(run))
      const r = requireRow(
        (
          await q(
            'SELECT id,status,calls,token_count,steps,started,ended FROM runs WHERE owner=$1 AND id=$2',
            [s.owner, id.parse(run)],
          )
        )[0],
      )
      return json({
        ...r,
        events: await q('SELECT seq,stage,data,created FROM events WHERE run=$1 ORDER BY seq', [
          r.id,
        ]),
      })
    }
    return json({ error: '接口不存在' }, 404)
  } catch (e) {
    if (e instanceof Failure) return json({ error: e.message }, e.status)
    if (e instanceof z.ZodError || e instanceof SyntaxError)
      return json({ error: '输入不符合要求，请检查长度或版本' }, 422)
    return json({ error: '服务暂时不可用，请重试' }, 503)
  }
}
export { handle as GET, handle as POST }
