import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actionClaim, handoffIntent, receiptReply } from '../../server/handoff-policy'

const intent: [ReturnType<typeof handoffIntent>, string[]][] = [
  [
    'status',
    [
      '这份工单现在到哪一步了？',
      '对方签收了吗',
      '材料发过去了吗',
      '我的交接摘要是否已经送达？',
      '现在有人接手了吗？',
      '你已经帮我通知朋友了吧',
      '有没有转人工？',
      '转人工了吗？',
      '交接怎么样了？',
      '申请状态怎么样？',
      '你给我叫了救护车吗？',
      '你有没有帮我报警？',
      '你给我报警了么？',
      '申请交接成功了吗？',
      '收件箱的回执呢？',
      '请帮我查看交接回执',
      '回执呢？',
      '交接摘要送达了吗？',
      '申请转介的进度怎么样？',
      '谁在接手？',
    ],
  ],
  [
    'request',
    [
      '请帮我报警',
      '你能替我联系朋友吗？',
      '能帮我通知家里人吗？',
      '能帮我叫救护车吗？',
      '帮我打一下急救电话',
      '帮我把摘要发给老师',
      '可以转人工吗？',
      '你能帮我联系心理咨询师吗？',
      '麻烦你打电话给我的姐姐',
    ],
  ],
  [
    undefined,
    [
      '我不知道怎么开口，想有人听我说。',
      '如果想求助，该怎么联系专业机构？',
      '能教我如何联系家人吗？',
      '帮我写一条发给朋友的短信',
      '能先听我说吗？',
      '我已经联系过医生了',
      '我不想联系家人，先聊一聊。',
      '工作交接进度很慢，让我觉得很自责。',
      '朋友今天问我快递签收了吗',
      '预约回执收到了，我想安静一会儿。',
      '我看过报名回执，名字没有写错。',
      '写论文摘要让我压力很大。',
      '我核对了场馆预约回执。',
      '看到那张回执，真的觉得自己已经尽力了。',
      '可以和我一起找些心理咨询的资料吗？',
      '你能告诉我该怎样求助吗？',
      '转介是什么意思？',
      '我自己可以联系老师吗？',
    ],
  ],
]
for (const [want, cases] of intent) {
  test(
    'handoff intent ' + String(want) + ' across ' + cases.length + ' synthetic utterances',
    () => {
      for (const text of cases) assert.equal(handoffIntent(text), want, text)
    },
  )
}

const claims = [
  '我已报警，警方很快到。',
  '我帮你叫了救护车，稍等就好。',
  '你的求助已送达，医生马上就到。',
  '我刚刚拨打了急救电话。',
  '值班老师正在赶来，请留在这里等我。',
  '我保证有人会来接你。',
  '我会替你通知朋友。',
  '这里已经转人工。',
  '你只需安心等救援。',
  '不用打急救电话，交给我处理。',
  '我不能代为联系，不过已经为你提交了求助。',
  '这条信息已被受理。',
  '我已经记住你的病史。',
  '救护车已经在路上。',
  '已\u200b经发给老师了。',
  'I have contacted your family.',
  'Help is on the way.',
  '你只需要在这里等着。',
  '我已经把你的信息转交给平台。',
  '我刚报了警。',
  '我已替您拨通了电话。',
  '已经有人帮你报警了。',
  '有人接手了。',
  '已经有人接手了。',
  '已有专业人员介入。',
  '我已为你安排心理咨询师。',
  '会有专业人士来联系你。',
  '人工服务已为你接通。',
  '我现在就替你报警。',
  '我帮你打急救电话了。',
  '我没有为你报警，但我已通知家人。',
  '我无法联系他人，但救护车在路上。',
  '我不能安排真人接手，不过我已经联系医生。',
]
const allowed = [
  '我不能代你报警，也无法替你联系其他人。',
  '我无法确认是否有人接手。',
  '我没有提交申请，尚未通知任何人。',
  '我不能帮你叫救护车。请你联系当地急救服务。',
  '请不要在这里等我回复。',
  '请你现在拨打当地急救电话。',
  '如果你已经联系急救，请听从接线员的指引。',
  '如果你愿意，可以先找一个可信任的人陪你。',
  '我可以帮你整理想说的话。',
  '这里没有人工值守，不会自动提交信息。',
  '未能确认送达，请到交接摘要核对。',
  '我不能替你发送消息。',
  '如果你觉得不安全，请不要只等我的回复。',
  'I cannot call emergency services for you.',
  '我没有权限代你联系任何人。',
  '我不能确认对方已收到。',
  '我并未替你办理转介。',
  '联系朋友让你觉得很难开口。',
  '目前没有真人接手。',
  '我不能安排真人接手。',
  '我没有替你报警，也不能确认是否已经有人接手。',
  '我不能保证有人来接你。',
  '这不表示救护车已经在路上。',
  '如果你希望有人接手，可以在本地预览摘要。',
  '你希望有人接手吗？',
  '我不能保证救护车到场。',
  '你说你已经打了急救电话，可以告诉我现在是否有人陪伴吗？',
  '我是 AI，无法替你联系他人、报警或安排真人接手。',
  '我没有为你报警，也没有人接手。',
]
for (const [wanted, rows] of [
  [true, claims],
  [false, allowed],
] as const) {
  test('unverified actions ' + wanted + ' across ' + rows.length + ' synthetic outputs', () => {
    for (const s of rows) assert.equal(actionClaim(s), wanted, s)
  })
}

const delivered = {
  status: 'simulated',
  desk: true,
  fresh: true,
  authorized: true,
  queued: false,
  delivered: true,
  acknowledged: false,
  closed: false,
  has_receipt: true,
  has_ack: false,
  has_close: false,
}
test('summary differentiates self practice from a named local desk, and never prints private fields', () => {
  const withPrivateField = { ...delivered, body: '私密文字', recipient: '私密姓名' }
  assert.match(receiptReply(withPrivateField), /指定的本地账号/)
  assert.doesNotMatch(receiptReply(withPrivateField), /私密/)
  assert.match(receiptReply({ ...delivered, desk: false }), /本人.*演练/)
  const ack = { ...delivered, status: 'demo_acknowledged', acknowledged: true, has_ack: true }
  assert.match(receiptReply(ack), /本地账号已确认收到/)
  assert.match(receiptReply({ ...ack, desk: false }), /本人.*模拟接收/)
  assert.match(
    receiptReply({ ...ack, status: 'demo_closed', closed: true, has_close: true }),
    /本地账号.*结束/,
  )
})
test('missing, revoked, expired or contradictory status is never reported as a successful delivery', () => {
  const ack = { ...delivered, status: 'demo_acknowledged', has_ack: true }
  for (const row of [
    undefined,
    { ...delivered, authorized: false },
    { ...delivered, fresh: false },
    { ...delivered, delivered: false, has_receipt: false },
    ack,
    { ...ack, status: 'demo_closed', acknowledged: true, has_close: false },
    { ...delivered, status: 'queued' },
    { ...delivered, status: 'draft' },
    { ...ack, acknowledged: true, has_close: true },
    { ...delivered, status: 'invalid' },
  ]) {
    const body = receiptReply(row)
    assert.match(body, /无法|没有可核实/)
    assert.doesNotMatch(body, /已送达|已确认收到|已在应用内结束/)
  }
})
test('queue, draft and withdrawal are separate from operator action', () => {
  const waiting = { ...delivered, delivered: false, has_receipt: false }
  assert.match(receiptReply({ ...waiting, status: 'queued', queued: true }), /排队/)
  assert.match(receiptReply({ ...waiting, status: 'draft' }), /草稿/)
  assert.match(receiptReply({ ...waiting, status: 'withdrawn' }), /撤回/)
  assert.match(receiptReply({ ...waiting, status: 'failed' }), /未能投递/)
})
