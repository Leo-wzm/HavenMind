// Run against the local persistent copy. Synthetic accounts never enable model processing.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium, type Page, type Request, type Route } from 'playwright'
import { db, q, uid } from '../../server/db'
import { localResponses } from '../../server/local'

const origin = 'http://127.0.0.1:18083'
assert.equal(resolve('.').toLowerCase(), resolve('E:/project_1_6.3_persistent').toLowerCase())
const target = new URL(process.env.DATABASE_URL ?? '')
assert.equal(target.hostname, '127.0.0.1')
assert.equal(target.port, '18464')
assert.equal(target.pathname, '/havenmind_v3')
const chrome = process.env.CHROME_BIN ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const accounts = new Map<string, string>()
const browser = await chromium.launch({
  executablePath: existsSync(chrome) ? chrome : undefined,
  headless: true,
  chromiumSandbox: true,
  args: ['--disable-background-networking'],
})
const context = await browser.newContext({ serviceWorkers: 'block' })
context.setDefaultTimeout(12000)
const errors: string[] = []
context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.name)))
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
const field = (p: Page) => p.locator('.composer textarea')
const drawer = (p: Page) => p.locator('.drawer textarea')
const stateURL = origin + '/api/state'
const query = (thread: string) => stateURL + '?thread=' + thread

async function state() {
  const response = await context.request.get(stateURL, { maxRedirects: 0 })
  assert.equal(response.status(), 200)
  const data = await response.json()
  assert(accounts.has(data.profile.handle))
  assert.equal(data.profile.model, false)
  return data
}

async function register(p: Page) {
  const handle = 'view_' + uid().replaceAll('-', '').slice(0, 22)
  await button(p, '创建空间').waitFor()
  await p.locator('[name=handle]').fill(handle)
  await p.locator('[name=password]').fill(uid())
  const [response] = await Promise.all([
    p.waitForResponse((r) => r.url() === origin + '/api/register'),
    button(p, '创建空间').click(),
  ])
  assert.equal(response.status(), 200)
  const rows = await q('SELECT id FROM accounts WHERE handle=$1', [handle])
  assert.equal(rows.length, 1)
  accounts.set(handle, rows[0].id)
  await p.locator('.person strong').filter({ hasText: handle }).waitFor()
  assert.equal((await state()).profile.handle, handle)
  return handle
}

async function local(p: Page, thread: string, text: string, expected: string) {
  await field(p).fill(text)
  const [r] = await Promise.all([
    p.waitForResponse((res) => res.url() === origin + '/api/runs'),
    button(p, '发送').click(),
  ])
  assert.equal(r.status(), 202)
  assert.equal(r.request().postDataJSON().thread, thread)
  await p.locator('.answer .body').filter({ hasText: expected }).waitFor()
  const data = await state()
  assert.equal(data.thread, thread)
  assert.equal(data.messages.at(-1).status, 'local')
}

// Drop the first state read *after* the real mutation committed. No retry may
// reissue the destructive action, expose the previous snapshot, or need a model.
async function loseRefresh(
  p: Page,
  op: string,
  label: string,
  checkOtherTab?: () => Promise<void>,
) {
  const actions = origin + '/api/actions'
  const stateReads = stateURL + '**'
  let submissions = 0
  let dropped = 0
  const track = (request: Request) => {
    if (request.url() === actions && request.method() === 'POST') submissions++
  }
  const drop = (route: Route) => {
    if (submissions === 1 && dropped === 0) {
      dropped++
      return route.abort()
    }
    return route.continue()
  }
  p.on('request', track)
  await p.route(stateReads, drop)
  try {
    const [response] = await Promise.all([
      p.waitForResponse((r) => r.url() === actions && r.request().method() === 'POST'),
      button(p, label).click(),
    ])
    assert.equal(response.request().postDataJSON().op, op)
    assert.equal(response.status(), 200)
    await button(p, '重新加载').waitFor()
    assert.equal(dropped, 1)
    assert.equal(await p.locator('.drawer,.user,.answer,.nav,textarea,input').count(), 0)
    await p.locator('.loading summary').click()
    await p.locator('.loading details p').filter({ hasText: '没有人工值守' }).waitFor()
    await checkOtherTab?.()
    await button(p, '重新加载').click()
    await p.locator('.person strong').waitFor()
    assert.equal(submissions, 1)
  } finally {
    p.off('request', track)
    await p.unroute(stateReads, drop)
  }
}

async function switchRace(p: Page, first: string, second: string) {
  // Hold only the delivery of the two real, fully parsed state snapshots.
  // The browser owns both HTTP requests. No route is held open or replayed.
  const gate = await p.evaluateHandle(
    (urls) => {
      const json = Response.prototype.json
      const waiting = new Map<number, () => void>()
      const received: { index: number; status: number; thread: string }[] = []
      const delivered: number[] = []
      Response.prototype.json = async function () {
        const body = await json.call(this)
        const index = urls.indexOf(this.url)
        if (index !== -1) {
          const firstRead = !received.some((r) => r.index === index)
          received.push({ index, status: this.status, thread: body.thread })
          if (firstRead) await new Promise<void>((resolve) => waiting.set(index, resolve))
          delivered.push(index)
        }
        return body
      }
      return {
        waiting,
        received,
        delivered,
        restore() {
          Response.prototype.json = json
          for (const release of waiting.values()) release()
          waiting.clear()
        },
      }
    },
    [query(first), query(second)],
  )
  try {
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await p.waitForFunction((g) => g.waiting.has(0), gate)
    await button(p, '新对话').click()
    await p.waitForFunction((g) => g.waiting.has(1), gate)
    await p.locator('.loading').waitFor()
    assert.deepEqual(await gate.evaluate((g) => g.received), [
      { index: 0, status: 200, thread: first },
      { index: 1, status: 200, thread: second },
    ])
    await gate.evaluate((g) => g.waiting.get(0)!())
    await p.waitForFunction((g) => g.delivered.length === 1, gate)
    await p.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    assert.deepEqual(await gate.evaluate((g) => g.delivered), [0])
    assert.equal(await p.locator('.composer,.answer,.user,.nav').count(), 0)
    await gate.evaluate((g) => g.waiting.get(1)!())
    await p.locator('.intro').waitFor()
    assert.deepEqual(await gate.evaluate((g) => g.delivered), [0, 1])
  } finally {
    await gate.evaluate((g) => g.restore())
    await gate.dispose()
  }
  await local(p, second, '请删除我的记忆。', localResponses.forget)
}

try {
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/api/actions') {
      const data = route.request().postDataJSON()
      if (data.model || data.recipient) {
        errors.push('nonlocal action')
        return route.abort()
      }
    }
    return route.continue()
  })
  const p = await context.newPage()
  await p.goto(origin)
  const owner = await register(p)
  const first = (await state()).thread
  await button(p, '隐私设置').click()
  await button(p, '开启个人记忆').click()
  await button(p, '关闭个人记忆').waitFor()
  await button(p, '关闭').click()
  await button(p, '我的记忆').click()
  const card = '我希望一次只问一个问题。'
  await drawer(p).fill(card)
  await button(p, '创建候选').click()
  await button(p, '确认保存').click()
  await button(p, '编辑').click()
  const peer = await context.newPage()
  await peer.goto(origin)
  await button(peer, '我的记忆').click()
  await button(peer, '编辑').click()
  assert.equal(await drawer(peer).inputValue(), card)
  await p.bringToFront()
  await loseRefresh(p, 'forget', '删除', async () => {
    await button(peer, '创建候选').waitFor()
    assert.equal(await drawer(peer).inputValue(), '')
    assert.equal(await peer.locator('.drawer .card').count(), 0)
  })
  assert.equal((await state()).memory.length, 0)
  assert.equal(await drawer(p).inputValue(), '')
  await button(p, '关闭').click()
  await peer.close()
  console.log('PASS both tabs discard a deleted card even when the deleting tab loses its refresh')

  await button(p, '交接摘要').click()
  await drawer(p).fill('合成摘要，不含真实信息')
  await button(p, '预览内容').click()
  await button(p, '确认模拟提交').waitFor()
  await drawer(p).fill('撤回前的预览草稿')
  await p.locator('.drawer input').fill('合成接收账号')
  await loseRefresh(p, 'withdraw', '撤回并清除')
  assert.equal((await state()).handoff.length, 0)
  assert.equal(await drawer(p).inputValue(), '')
  assert.equal(await p.locator('.drawer input').inputValue(), '')
  await button(p, '关闭').click()
  console.log('PASS withdrawn preview and editor stay cleared through an interrupted refresh')

  await local(p, first, '请勿保存这条消息。', localResponses.privacy)
  await button(p, '开启新对话').click()
  await p.locator('.intro').waitFor()
  const second = (await state()).thread
  assert.notEqual(first, second)
  await button(p, '独立消息').click()
  await p.locator('.answer').waitFor()
  await switchRace(p, first, second)
  console.log('PASS late old response cannot reopen a previous conversation or receive a new draft')

  await field(p).fill('清除前的聊天草稿')
  await button(p, '我的记忆').click()
  await drawer(p).fill('清除前的记忆草稿')
  await button(p, '关闭').click()
  await button(p, '交接摘要').click()
  await drawer(p).fill('清除前的摘要草稿')
  await button(p, '关闭').click()
  await button(p, '隐私设置').click()
  await button(p, '清除当前对话').click()
  await loseRefresh(p, 'clear', '再次点击确认清除')
  const fresh = await state()
  assert.equal(fresh.thread, first)
  assert.equal(fresh.conversations.length, 1)
  assert.equal(await field(p).inputValue(), '')
  assert.equal(await p.locator('.answer .body').innerText(), localResponses.privacy)
  for (const name of ['我的记忆', '交接摘要']) {
    await button(p, name).click()
    assert.equal(await drawer(p).inputValue(), '')
    await button(p, '关闭').click()
  }
  console.log('PASS clear retires text and drafts immediately and reloads only a surviving thread')

  const other = await context.newPage()
  await other.goto(origin)
  await field(other).fill('切换账号前的草稿')
  await field(p).fill('退出前的草稿')
  await p.route(origin + '/api/logout', (route) => route.abort(), { times: 1 })
  await button(p, '退出').click()
  await button(p, '重试退出').waitFor()
  assert.equal(await p.locator('textarea,.answer,.nav,.drawer').count(), 0)
  await button(p, '重试退出').click()
  await button(p, '创建空间').waitFor()
  await button(other, '创建空间').waitFor()
  const next = await register(other)
  assert.notEqual(owner, next)
  await p.locator('.person strong').filter({ hasText: next }).waitFor()
  assert.equal(await field(p).inputValue(), '')
  assert.equal(await p.locator('.answer,.user,.drawer').count(), 0)
  assert.equal((await state()).messages.length, 0)
  assert.equal(errors.length, 0, errors.join(','))
  console.log('PASS failed logout hides content, retry signs out both tabs, new space is clean')
} finally {
  try {
    await browser.close()
  } finally {
    try {
      for (const [handle, id] of accounts) {
        assert(/^view_[a-f0-9]{22}$/.test(handle))
        const rows = await q('DELETE FROM accounts WHERE id=$1 AND handle=$2 RETURNING id', [
          id,
          handle,
        ])
        assert.equal(rows.length, 1)
      }
      const remaining = await q(
        'SELECT count(*)::int AS n FROM accounts WHERE id=ANY($1::uuid[]) OR handle=ANY($2::text[])',
        [[...accounts.values()], [...accounts.keys()]],
      )
      assert.equal(remaining[0].n, 0)
      console.log('PASS cleanup verified for ' + accounts.size + ' isolated test accounts')
    } finally {
      await db.end()
    }
  }
}
