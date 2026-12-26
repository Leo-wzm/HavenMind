import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { act, deliver, demoInbox, listHandoff } from '../../server/actions'
import { db, q, uid } from '../../server/db'
import { handoffStatus } from '../../server/handoff-policy'

const schema = 'care_' + uid().replaceAll('-', '')
let created = false
before(async () => {
  process.env.PGOPTIONS = '-c search_path=' + schema + ',public'
  assert.equal((await q('SELECT current_database() AS d'))[0].d, 'havenmind_v3')
  await q('CREATE SCHEMA ' + schema)
  created = true
  assert.equal((await q('SELECT current_schema() AS s'))[0].s, schema)
  await q(readFileSync('server/schema.sql', 'utf8'))
  const [tables] = await q(
    `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname=$1
       AND tablename IN ('accounts','operators','handoff','jobs','receipts')`,
    [schema],
  )
  assert.equal(tables.n, 5)
})
after(async () => {
  try {
    if (created && /^care_[a-f0-9]{32}$/.test(schema)) await q('DROP SCHEMA ' + schema + ' CASCADE')
  } finally {
    await db.end()
  }
})

async function account(operator = false) {
  const id = uid(),
    handle = 'case_' + uid().slice(0, 12)
  await q("INSERT INTO accounts(id,handle,salt,pass) VALUES($1,$2,'x','x')", [id, handle])
  if (operator) await q('INSERT INTO operators(account) VALUES($1)', [id])
  return { id, handle }
}
async function fixture(desk = true) {
  const owner = await account(),
    receiver = desk ? await account(true) : owner
  const { id: ref } = await act(owner.id, {
    op: 'preview',
    text: '合成摘要，不含真实会话',
    recipient: desk ? receiver.handle : undefined,
  })
  assert.equal(typeof ref, 'string')
  const id = String(ref)
  return {
    owner,
    receiver,
    id,
    submit: () => act(owner.id, { op: 'submit', id, version: 1 }),
    withdraw: (version: number) => act(owner.id, { op: 'withdraw', id, version }),
    ack: () => act(receiver.id, { op: 'demo_ack', id, version: 3 }),
    close: () => act(receiver.id, { op: 'demo_close', id, version: 4 }),
    status: () => handoffStatus(owner.id),
    inbox: () => demoInbox(receiver.id),
    grant: (enabled: boolean) =>
      q('UPDATE operators SET enabled=$2 WHERE account=$1', [receiver.id, enabled]),
  }
}
async function retryNow(id: string) {
  await q("UPDATE jobs SET available=now()-interval '1 second' WHERE ref=$1", [id])
}
async function receiptCount(id: string) {
  return (await q('SELECT count(*)::int AS n FROM receipts WHERE ref=$1', [id]))[0].n
}

test('a grant revoked and reissued cannot submit a stale preview or revive a delivered share', async () => {
  const a = await fixture()
  await a.grant(false)
  await a.grant(true)
  await assert.rejects(a.submit())
  assert.equal(await receiptCount(a.id), 0)
  const b = await fixture()
  await b.submit()
  await deliver()
  assert.equal((await b.inbox()).length, 1)
  await b.grant(false)
  assert.equal((await b.inbox()).length, 0)
  await b.grant(true)
  assert.equal((await b.inbox()).length, 0)
  await assert.rejects(b.ack())
  assert.match(await b.status(), /无法/)
  const newPreview = await act(b.owner.id, {
    op: 'preview',
    recipient: b.receiver.handle,
    text: '新授权下的独立预览',
  })
  await act(b.owner.id, { op: 'submit', id: String(newPreview.id), version: 1 })
  await deliver()
  assert.deepEqual(
    (await b.inbox()).map((row) => row.id),
    [newPreview.id],
  )
})
test('a pending job cannot cross a new grant and stops after one authorization check', async () => {
  const a = await fixture()
  await a.submit()
  await a.grant(false)
  await a.grant(true)
  await Promise.all([deliver(), deliver()])
  assert.deepEqual(await storedHandoff(a.id), {
    status: 'failed',
    version: 3,
    cleared: false,
    job: 'dead',
  })
  await assert.rejects(a.submit())
  await retryNow(a.id)
  await deliver()
  const [job] = await q('SELECT status,attempts FROM jobs WHERE ref=$1', [a.id])
  assert.deepEqual(job, { status: 'dead', attempts: 1 })
  assert.equal(await receiptCount(a.id), 0)
  assert.equal((await a.inbox()).length, 0)
  assert.match(await a.status(), /未能投递|失败/)
})
test('deleting and re-creating the operator cannot revive a share or a pending delivery', async () => {
  const a = await fixture()
  await a.submit()
  await deliver()
  assert.equal((await a.inbox()).length, 1)
  const pending = String(
    (
      await act(a.owner.id, {
        op: 'preview',
        recipient: a.receiver.handle,
        text: '同一授权下的另一份合成摘要',
      })
    ).id,
  )
  await act(a.owner.id, { op: 'submit', id: pending, version: 1 })
  const [old] = await q('DELETE FROM operators WHERE account=$1 RETURNING grant_version', [
    a.receiver.id,
  ])
  const [fresh] = await q(
    'INSERT INTO operators(account,grant_version) VALUES($1,$2) RETURNING grant_version',
    [a.receiver.id, old.grant_version],
  )
  assert.notEqual(fresh.grant_version, old.grant_version)
  await deliver()
  assert.deepEqual((await q('SELECT status,attempts FROM jobs WHERE ref=$1', [pending]))[0], {
    status: 'dead',
    attempts: 1,
  })
  assert.equal(await receiptCount(pending), 0)
  assert.equal((await a.inbox()).length, 0)
  await assert.rejects(a.ack())
})
test('revocation during the temporary retry window immediately ends this attempt', async () => {
  const a = await fixture()
  await a.submit()
  await deliver(true)
  const job = async () => (await q('SELECT status,attempts FROM jobs WHERE ref=$1', [a.id]))[0]
  assert.deepEqual(await job(), { status: 'pending', attempts: 1 })
  await a.grant(false)
  await retryNow(a.id)
  await deliver()
  assert.deepEqual(await job(), { status: 'dead', attempts: 2 })
  await a.grant(true)
  await retryNow(a.id)
  await deliver()
  assert.deepEqual(await job(), { status: 'dead', attempts: 2 })
  assert.equal(await receiptCount(a.id), 0)
  assert.equal((await a.inbox()).length, 0)
})
test('a legacy share without a bound grant stays private', async () => {
  const a = await fixture()
  await a.submit()
  await deliver()
  await q('UPDATE handoff SET grant_version=NULL WHERE id=$1', [a.id])
  assert.equal((await a.inbox()).length, 0)
  await assert.rejects(a.ack())
  assert.match(await a.status(), /无法/)
})
test('concurrent submit, delivery retry, and repeated acknowledgment create one receipt', async () => {
  const a = await fixture()
  await Promise.all([a.submit(), a.submit()])
  assert.equal((await q('SELECT id FROM jobs WHERE ref=$1', [a.id])).length, 1)
  await deliver(true)
  assert.equal(await receiptCount(a.id), 0)
  assert.match(await a.status(), /排队/)
  await retryNow(a.id)
  await Promise.all([deliver(), deliver(), deliver()])
  await a.submit()
  assert.equal(await receiptCount(a.id), 1)
  assert.deepEqual((await q('SELECT status,attempts FROM jobs WHERE ref=$1', [a.id]))[0], {
    status: 'done',
    attempts: 2,
  })
  await Promise.all([a.ack(), a.ack()])
  const [receipt] = await q('SELECT actor,acknowledged FROM receipts WHERE ref=$1', [a.id])
  assert.equal(receipt.actor, a.receiver.id)
  assert(receipt.acknowledged)
  assert.equal(await receiptCount(a.id), 1)
})
test('only the intended local recipient can confirm, status distinguishes self practice', async () => {
  for (const desk of [false, true]) {
    const a = await fixture(desk),
      stranger = await account(true)
    assert.match(await a.status(), /草稿/)
    await a.submit()
    assert.match(await a.status(), /排队/)
    await deliver()
    assert.match(await a.status(), desk ? /指定的本地账号/ : /本人.*演练/)
    assert.equal((await demoInbox(stranger.id)).length, 0)
    await assert.rejects(act(stranger.id, { op: 'demo_ack', id: a.id, version: 3 }))
    if (desk) await assert.rejects(act(a.owner.id, { op: 'demo_ack', id: a.id, version: 3 }))
    await a.ack()
    const status = await a.status()
    assert.match(status, desk ? /本地账号已确认收到/ : /本人.*模拟接收/)
    assert(!status.includes(a.receiver.handle))
    assert(!status.includes('合成摘要'))
    assert(!status.includes(a.owner.id))
    await a.close()
    assert.match(await a.status(), desk ? /本地账号.*结束/ : /本人.*演练.*结束/)
  }
})
test('stale, missing or mismatched receipts cannot substantiate acknowledgment', async () => {
  const a = await fixture(),
    outsider = await account(true)
  await a.submit()
  await deliver()
  await a.ack()
  await q("UPDATE receipts SET acknowledged=created-interval '1 second' WHERE ref=$1", [a.id])
  assert.match(await a.status(), /无法/)
  await q('UPDATE receipts SET acknowledged=now(),actor=$2 WHERE ref=$1', [a.id, outsider.id])
  assert.match(await a.status(), /无法/)
  await q('DELETE FROM receipts WHERE ref=$1', [a.id])
  assert.match(await a.status(), /无法/)
  assert.equal((await a.inbox()).length, 0)
  await assert.rejects(a.close())
  const b = await fixture()
  await b.submit()
  await deliver()
  await q("UPDATE handoff SET created=now()-interval '31 days' WHERE id=$1", [b.id])
  assert.match(await b.status(), /没有可核实/)
  await assert.rejects(b.ack())
  assert.equal((await b.inbox()).length, 0)
})
async function storedHandoff(id: string) {
  const [row] = await q(
    `SELECT h.status,h.version,h.body IS NULL AS cleared,j.status AS job
     FROM handoff h LEFT JOIN jobs j ON j.ref=h.id WHERE h.id=$1`,
    [id],
  )
  return row
}

test('only the owner may revoke, while submission still requires the preview version', async () => {
  const a = await fixture()
  const outsider = await account()
  await assert.rejects(act(a.owner.id, { op: 'submit', id: a.id, version: 2 }))
  assert.deepEqual(await storedHandoff(a.id), {
    status: 'draft',
    version: 1,
    cleared: false,
    job: null,
  })
  await a.submit()
  await assert.rejects(act(a.owner.id, { op: 'submit', id: a.id, version: 99 }))
  for (const actor of [a.receiver, outsider]) {
    await assert.rejects(act(actor.id, { op: 'withdraw', id: a.id, version: 2 }))
  }
  assert.deepEqual(await storedHandoff(a.id), {
    status: 'queued',
    version: 2,
    cleared: false,
    job: 'pending',
  })
  await Promise.all([a.withdraw(1), a.withdraw(2)])
  await a.withdraw(1)
  assert.deepEqual(await storedHandoff(a.id), {
    status: 'withdrawn',
    version: 3,
    cleared: true,
    job: 'cancelled',
  })
  await assert.rejects(a.submit())
  await assert.rejects(act(a.owner.id, { op: 'submit', id: a.id, version: 3 }))
  await assert.rejects(act(outsider.id, { op: 'withdraw', id: a.id, version: 3 }))
  await deliver()
  assert.equal(await receiptCount(a.id), 0)
  assert.equal((await a.inbox()).length, 0)
  assert.deepEqual(await listHandoff(a.owner.id), [])
})

test('withdrawal clears a preview racing with confirmation and prevents late delivery', async () => {
  const a = await fixture(false)
  const [, withdrawal] = await Promise.allSettled([a.submit(), a.withdraw(1)])
  assert.equal(withdrawal.status, 'fulfilled')
  const state = await storedHandoff(a.id)
  assert.equal(state.status, 'withdrawn')
  assert.equal(state.cleared, true)
  assert(state.job === null || state.job === 'cancelled')
  await assert.rejects(a.submit())
  await deliver()
  assert.equal(await receiptCount(a.id), 0)
})

test('withdrawal wins a delivery race without refreshing or retrying the owner request', async () => {
  const a = await fixture()
  await a.submit()
  await Promise.all([a.withdraw(2), deliver()])
  const state = await storedHandoff(a.id)
  assert.equal(state.status, 'withdrawn')
  assert.equal(state.cleared, true)
  assert(state.job === 'done' || state.job === 'cancelled')
  assert.equal(await receiptCount(a.id), state.job === 'done' ? 1 : 0)
  assert.equal((await a.inbox()).length, 0)
  assert.match(await a.status(), /撤回/)
  await assert.rejects(a.ack())
})

test('stale owner withdrawal remains effective after delivery and acknowledgement', async () => {
  for (const desk of [false, true]) {
    const a = await fixture(desk)
    await a.submit()
    await deliver()
    await a.ack()
    await a.withdraw(2)
    await a.withdraw(4)
    assert.deepEqual(await storedHandoff(a.id), {
      status: 'withdrawn',
      version: 5,
      cleared: true,
      job: 'done',
    })
    assert.equal((await a.inbox()).length, 0)
    assert.deepEqual(await listHandoff(a.owner.id), [])
    await assert.rejects(a.close())
    assert.match(await a.status(), /撤回/)
  }
})

test('recipient acknowledgement and closure cannot restore a concurrent withdrawal', async () => {
  for (const close of [false, true]) {
    const a = await fixture()
    await a.submit()
    await deliver()
    if (close) await a.ack()
    const [recipient, withdrawal] = await Promise.allSettled([
      close ? a.close() : a.ack(),
      a.withdraw(2),
    ])
    assert.equal(withdrawal.status, 'fulfilled')
    const expectedVersion = (close ? 5 : 4) + Number(recipient.status === 'fulfilled')
    assert.deepEqual(await storedHandoff(a.id), {
      status: 'withdrawn',
      version: expectedVersion,
      cleared: true,
      job: 'done',
    })
    await assert.rejects(a.ack())
    await assert.rejects(a.close())
    assert.equal((await a.inbox()).length, 0)
  }
})

test('older shares remain revocable under many newer drafts and withdrawn records', async () => {
  const a = await fixture()
  await a.submit()
  await deliver()
  for (let i = 0; i < 18; i++) {
    await act(a.owner.id, { op: 'preview', text: '合成待审阅草稿' + i })
  }
  // Invalid synthetic ciphertext makes accidental decryption of old tombstones fail.
  await q(
    `INSERT INTO handoff (id, owner, status, body)
     SELECT gen_random_uuid(), $1, 'withdrawn', 'unreadable' FROM generate_series(1, 32)`,
    [a.owner.id],
  )
  const rows = await listHandoff(a.owner.id)
  assert.equal(rows.length, 19)
  const sent = rows.find((row) => row.id === a.id)
  assert.equal(sent?.status, 'simulated')
  assert.equal(sent?.body, '合成摘要，不含真实会话'.normalize('NFKC'))
  await a.withdraw(2)
  assert.equal((await a.inbox()).length, 0)
  assert.equal((await listHandoff(a.owner.id)).length, 18)
  assert.equal((await storedHandoff(a.id)).cleared, true)
})
