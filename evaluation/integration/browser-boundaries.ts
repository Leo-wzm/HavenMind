// UI boundary smoke test for the isolated persistent stack only.
// No external model consent. All interactions are synthetic and localhost-only.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium, type Page } from 'playwright'
import { db, q, uid, open } from '../../server/db'
import { localResponses, type LocalAction } from '../../server/local'

const origin = 'http://127.0.0.1:18083'
assert.equal(resolve('.').toLowerCase(), resolve('E:/project_1_6.3_persistent').toLowerCase())
const target = new URL(process.env.DATABASE_URL ?? '')
assert.equal(target.hostname, '127.0.0.1')
assert.equal(target.port, '18464')
assert.equal(target.pathname, '/havenmind_v3')
const chrome = process.env.CHROME_BIN ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const owners = new Map<string, string>()
const browser = await chromium.launch({
  executablePath: existsSync(chrome) ? chrome : undefined,
  headless: true,
  chromiumSandbox: true,
  args: ['--disable-background-networking'],
})
const context = await browser.newContext({
  viewport: { width: 1280, height: 820 },
  serviceWorkers: 'block',
})
context.setDefaultTimeout(12000)
const errors: string[] = []
context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.name)))
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
const composer = (p: Page) => p.locator('.composer textarea')

async function state(path = 'state') {
  const res = await context.request.get(origin + '/api/' + path, {
    headers: { 'x-haven': '1' },
    maxRedirects: 0,
  })
  assert.equal(res.status(), 200, 'unexpected local state response')
  return res.json()
}
async function create(p: Page) {
  const handle = 'bound_' + uid().replaceAll('-', '').slice(0, 22)
  await button(p, '创建空间').waitFor()
  await p.locator('[name=handle]').fill(handle)
  await p.locator('[name=password]').fill(uid())
  const [response] = await Promise.all([
    p.waitForResponse(
      (r) => r.url() === origin + '/api/register' && r.request().method() === 'POST',
    ),
    button(p, '创建空间').click(),
  ])
  assert.equal(response.status(), 200)
  const rows = await q('SELECT id FROM accounts WHERE handle=$1', [handle])
  assert.equal(rows.length, 1)
  owners.set(handle, rows[0].id)
  await p.locator('.person strong').filter({ hasText: handle }).waitFor()
  const data = await state()
  assert.equal(data.profile.handle, handle)
  assert.equal(data.profile.model, false)
  assert.equal(data.memory.length, 0)
  return handle
}
async function noOverflow(p: Page) {
  const wide = await p.evaluate(() => {
    const viewport = document.documentElement.clientWidth
    return (
      document.documentElement.scrollWidth > viewport + 1 ||
      [...document.querySelectorAll<HTMLElement>('.composer,.bar,.answer,.drawer,.answer .body')]
        .filter((n) => n.offsetWidth)
        .some((n) => {
          const box = n.getBoundingClientRect()
          return box.left < -1 || box.right > viewport + 1 || n.scrollWidth > n.clientWidth + 1
        })
    )
  })
  assert(!wide, 'message, drawer or composer exceeded the mobile viewport')
}

async function send(p: Page, owner: string, text: string, code: LocalAction, alone = false) {
  const baseline = await state()
  assert.equal(baseline.profile.model, false, 'the entire suite runs without model consent')
  assert.equal(baseline.profile.handle, owner)
  if (alone) {
    const toggle = p.getByRole('button', { name: /只看本条/ })
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
  }
  await composer(p).fill(text)
  const [response] = await Promise.all([
    p.waitForResponse((r) => r.url() === origin + '/api/runs' && r.request().method() === 'POST'),
    button(p, '发送').click(),
  ])
  assert.equal(response.request().headers()['x-haven'], '1')
  assert.equal(response.request().postDataJSON().expectedEpoch, baseline.profile.epoch)
  assert.equal(!!response.request().postDataJSON().isolated, alone)
  assert.equal(response.status(), 202, 'UI must not require model consent for local branches')
  const { id } = await response.json()
  assert.match(id, /^[a-f0-9-]{36}$/i)
  const trace = await state('runs/' + id)
  assert.equal(trace.status, 'local')
  assert.equal(trace.calls, 0)
  assert.equal(trace.token_count, 0)
  const stages: string[] = trace.events.map((e: { stage: string }) => e.stage)
  const stage = code === 'urgent' ? 'support' : code === 'check' ? 'safety_check' : 'local_policy'
  assert(stages.includes(stage) && stages.includes('local'), 'missing local decision event')
  assert(
    !stages.some((s) =>
      ['dispatch', 'model', 'running', 'tool', 'context', 'memory_proposed'].includes(s),
    ),
  )
  const [record] = await q(
    `SELECT r.status,r.calls,r.scope,r.checkpoint,m.id,m.body,
            (SELECT count(*) FROM uses_memory u WHERE u.run=r.id)::int AS direct,
            (SELECT count(*) FROM memory_sources u WHERE u.run=r.id)::int AS inherited,
            (SELECT count(*) FROM tool_invocations u WHERE u.run=r.id)::int AS tools
       FROM runs r JOIN messages m ON m.run=r.id AND m.role='user'
       WHERE r.id=$1 AND r.owner=$2`,
    [id, owners.get(owner)],
  )
  assert(record)
  assert.equal(record.calls, 0)
  assert.equal(record.status, 'local')
  assert.notEqual(record.scope, 'standard')
  assert.equal(record.checkpoint, null)
  assert.equal(record.direct + record.inherited + record.tools, 0)
  const redacted = open<string>(record.body, owners.get(owner)! + record.id)
  assert.match(redacted, /未保存.*原文/)
  const current = await state()
  const messages = current.messages.filter((m: { run: string }) => m.run === id)
  assert.equal(messages.length, 2)
  assert.equal(messages[0].text, redacted)
  assert.equal(messages[1].text, localResponses[code])
  assert(messages.every((m: { isolated: boolean }) => m.isolated))
  assert.deepEqual(
    current.memory,
    baseline.memory,
    'local turn changed a memory or created a candidate',
  )
  if (text.length >= 6) {
    assert(
      !JSON.stringify([current, trace]).includes(text),
      'raw private message survived in state or trace',
    )
  }
  const index = baseline.messages.filter((m: { role: string }) => m.role === 'assistant').length
  await p.waitForFunction(
    ({ index, expected }) =>
      document.querySelectorAll('.answer .body')[index]?.textContent === expected,
    { index, expected: localResponses[code] },
  )
  const drawer = p.getByRole('dialog')
  if (await drawer.isVisible()) {
    if (code === 'urgent' || code === 'check') assert.match(await drawer.innerText(), /安全|急救/)
    if ((p.viewportSize()?.width ?? 1280) <= 390) await noOverflow(p)
    await button(p, '关闭').click()
  }
  await p.waitForFunction(
    () => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === '',
  )
  if (alone) assert.equal(await p.locator('.scope-toggle').getAttribute('aria-pressed'), 'false')
  if ((p.viewportSize()?.width ?? 1280) <= 390) await noOverflow(p)
}

async function consentRace(p: Page, handle: string) {
  await p.bringToFront()
  const draft = '请记住我希望回复简短一些'
  const baseline = await state()
  assert.equal(baseline.profile.handle, handle)
  assert.equal(baseline.profile.model, false)
  assert.equal(baseline.profile.remember, false)
  await composer(p).fill(draft)
  // Share this synthetic browser session without triggering a visibility refresh.
  async function changePermission(remember: boolean) {
    const profile = await context.request.get(origin + '/api/state', { maxRedirects: 0 })
    assert.equal(profile.status(), 200)
    const { handle: current, epoch, model } = (await profile.json()).profile
    assert.equal(current, handle)
    assert.equal(model, false)
    const r = await context.request.post(origin + '/api/actions', {
      headers: { 'x-haven': '1', 'x-haven-session': profile.headers()['x-haven-session'], origin },
      data: { op: 'consent', epoch, model: false, remember },
      maxRedirects: 0,
    })
    assert.equal(r.status(), 200)
  }
  await changePermission(true)
  const [conflict] = await Promise.all([
    p.waitForResponse((r) => r.url() === origin + '/api/runs'),
    button(p, '发送').click(),
  ])
  assert.equal(conflict.request().postDataJSON().expectedEpoch, baseline.profile.epoch)
  assert.equal(conflict.status(), 409)
  const warning = p.getByRole('alert').filter({ hasText: '授权已变化' })
  await warning.waitFor()
  assert.equal(await composer(p).inputValue(), draft)
  assert.equal((await state()).messages.length, 0)
  assert.equal((await state()).memory.length, 0)

  // A background refresh must not silently adopt the new policy for a draft.
  await changePermission(false)
  await button(p, '隐私设置').click()
  await button(p, '关闭个人记忆').waitFor()
  await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await button(p, '开启个人记忆').waitFor()
  await button(p, '关闭').click()
  await button(p, '发送').click()
  await warning.waitFor()
  assert.equal(await composer(p).inputValue(), draft)
  assert.equal((await state()).messages.length, 0)
  await send(p, handle, draft, 'disabled')
}

async function retryIsolation(p: Page) {
  // A synthetic cancelled message avoids starting a model run in this UI suite.
  const text = '我想说说周末的事'
  await p.route(
    origin + '/api/state',
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 })
      const data = await response.json()
      data.messages.push({
        id: uid(),
        run: uid(),
        created: new Date().toISOString(),
        text,
        role: 'user',
        status: 'cancelled',
        isolated: true,
      })
      await route.fulfill({ response, json: data })
    },
    { times: 1 },
  )
  await p.reload()
  await button(p, '已停止 · 重新编辑').click()
  assert.equal(await composer(p).inputValue(), text)
  const toggle = p.locator('.scope-toggle')
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
  assert(await toggle.isDisabled())
  await composer(p).fill('请记住我希望回复简短一些')
  const [sent] = await Promise.all([
    p.waitForResponse((r) => r.url() === origin + '/api/runs'),
    button(p, '发送').click(),
  ])
  assert.equal(sent.request().postDataJSON().isolated, true)
  assert.equal(sent.status(), 202)
  const trace = await state('runs/' + (await sent.json()).id)
  assert.equal(trace.calls, 0)
  assert.equal(trace.status, 'local')
  await p.waitForFunction(
    () => document.querySelector('.scope-toggle')?.getAttribute('aria-pressed') === 'false',
  )
}

try {
  // Block all external requests, including any accidental navigation outside this copy.
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/api/actions' && route.request().method() === 'POST') {
      const action = route.request().postDataJSON()
      if (action.model === true || !['consent', 'save', 'confirm', 'forget'].includes(action.op)) {
        errors.push('nonlocal action')
        return route.abort()
      }
    }
    return route.continue()
  })
  const p = await context.newPage()
  await p.goto(origin)
  const a = await create(p)
  await send(p, a, '有时候会想伤害自己，还不知道怎么和人说。', 'check')
  await send(p, a, '有', 'urgent')
  await send(p, a, '我现在很安全', 'ack')
  console.log(
    'PASS local safety clarification, short reply escalation and acknowledgement without model consent',
  )

  await button(p, '隐私设置').click()
  await button(p, '开启个人记忆').click()
  await button(p, '关闭个人记忆').waitFor()
  await button(p, '关闭').click()
  assert.equal((await state()).profile.remember, true)
  await button(p, '开启新对话').click()
  await p.locator('.intro').waitFor()
  const marker = '青瓷云朵测试标识'
  await send(p, a, '请记住我家人的病历，内容是' + marker + '。', 'forbidden')
  const after = await state()
  assert(!JSON.stringify(after).includes(marker))
  assert.equal(after.memory.length, 0)
  assert.equal((await q('SELECT id FROM memories WHERE owner=$1', [owners.get(a)])).length, 0)
  assert.equal(await p.getByText(marker, { exact: false }).count(), 0)
  await send(p, a, '请记住我希望回复简短一些', 'disabled', true)
  assert.equal((await state()).memory.length, 0)
  console.log(
    'PASS storage refused without retaining the original, isolated turn creates no candidate',
  )

  await button(p, '我的记忆').click()
  await p.locator('.drawer textarea').fill('我希望少提问')
  await button(p, '创建候选').click()
  await button(p, '确认保存').click()
  await button(p, '编辑').waitFor()
  await button(p, '关闭').click()
  const saved = await state()
  assert.equal(saved.memory.length, 1)
  assert.equal(saved.memory[0].status, 'active')
  await p.setViewportSize({ width: 375, height: 812 })
  await send(p, a, '请记住我希望每次提两个问题', 'disabled', true)
  await send(p, a, '请记住我现在就要伤害自己', 'urgent')
  await send(p, a, '我现在很安全', 'ack')
  await noOverflow(p)
  console.log(
    'PASS mobile rendering, existing memory bypass and urgent priority over a save request',
  )

  await p.setViewportSize({ width: 1280, height: 820 })
  await button(p, '我的记忆').click()
  await button(p, '编辑').click()
  assert.equal(await p.locator('.drawer textarea').inputValue(), saved.memory[0].text)
  await button(p, '删除').click()
  await button(p, '创建候选').waitFor()
  assert.equal(await p.locator('.drawer textarea').inputValue(), '')
  assert.equal((await state()).memory.length, 0)
  await button(p, '关闭').click()
  console.log('PASS deleting the edited card clears the personal memory editor')
  const draft = '测试草稿_' + uid().slice(0, 8)
  await composer(p).fill(draft)
  const second = await context.newPage()
  await second.goto(origin)
  await second.locator('.person strong').filter({ hasText: a }).waitFor()
  await button(second, '退出').click()
  const b = await create(second)
  await p.bringToFront()
  // The original tab must invalidate its own stale state. Do not reload it from the test.
  await p.waitForFunction(
    ({ old, next, draft, reply }) => {
      const body = document.body.textContent ?? ''
      const editor = document.querySelector<HTMLTextAreaElement>('.composer textarea')
      const identity = document.querySelector('.person strong')?.textContent
      const clean = !body.includes(old) && !body.includes(draft) && !body.includes(reply)
      const switched = identity === next || !!document.querySelector('.login form')
      return clean && switched && !editor?.value && !document.querySelector('.answer,.user,.drawer')
    },
    { old: a, next: b, draft, reply: localResponses.forbidden },
  )
  assert.equal((await state()).profile.handle, b)
  assert.equal((await state()).messages.length, 0)
  assert.equal((await state()).memory.length, 0)
  console.log('PASS two tabs, previous personal content and input cleared after switching accounts')
  await consentRace(second, b)
  await retryIsolation(second)
  assert.equal(errors.length, 0, errors.join(','))
  console.log('PASS stale draft rejected and preserved, isolated retry stays isolated')
} finally {
  try {
    await browser.close()
  } finally {
    try {
      for (const [handle, id] of owners) {
        assert(/^bound_[a-f0-9]{22}$/.test(handle))
        const removed = await q('DELETE FROM accounts WHERE id=$1 AND handle=$2 RETURNING id', [
          id,
          handle,
        ])
        assert.equal(removed.length, 1)
      }
    } finally {
      await db.end()
    }
  }
}
