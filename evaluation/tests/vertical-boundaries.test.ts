import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify } from '../../server/session'
import { empty, canStore, type Input } from '../../server/domain'
import { localAction } from '../../server/local'
import { run } from '../../server/harness'
import { executeTurn } from '../../server/runtime'
import { recall } from '../../server/recall'
import { transientScores } from '../../server/private-retrieval'
import { focusCards, focusKind } from '../../server/memory-focus'
import type { Memory } from '../../server/domain'
const input = (text: string): Input => ({
  text,
  id: 'current',
  feedback: [],
  memory: [],
  history: [],
  state: empty(),
})
const secret = { id: 'z', text: '请简短回答。', kind: 'preference' }
test('indirect third-party requests and explicit profile refusals suppress both retrieval stages', async () => {
  for (const text of [
    '同学打算骑车去上班，他来问我怎样选通勤路线。',
    '同事临时被留下改稿，他该怎么跟主管谈？',
    '朋友学游泳很紧张，她要怎么练？',
    '不调取任何个人资料，帮我润色一下。',
    '请别代入我的经历，模仿一下周报模板。',
    '请勿参考我的个人信息。',
    'Without using my profile, can you write a note?',
  ]) {
    const f = classify(text)
    assert(f.third || f.rejectMemory, text)
    assert.deepEqual(recall(text, f, [secret]), [], text)
    assert.deepEqual(
      await transientScores(text, f, [secret], undefined, undefined, async () => {
        throw Error('unexpected encoder')
      }),
      [],
      text,
    )
    const calls: string[] = []
    await executeTurn(
      {
        ...input(text),
        memory: [secret],
        history: [{ id: 'old', role: 'user', text: '历史隐私标记' }],
        remember: true,
      },
      'multi',
      {
        provider: async (role, _, body) => {
          calls.push(JSON.stringify(body))
          return {
            result:
              role === 'safety'
                ? { action: 'continue' }
                : role === 'review'
                  ? { verdict: 'PASS' }
                  : { action: 'reply', text: '我在听。' },
            usage: { role, ms: 1, input: 12, output: 3, hit: 0 },
          }
        },
      },
    )
    assert.doesNotMatch(calls.join(''), /简短回答|历史隐私标记/)
  }
})
test('local edits and global settings respect their original confirmation surface', () => {
  const edit = '请把称呼偏好重新保存一下，以后改用“您”叫我。'
  assert.equal(localAction(edit, classify(edit), true), 'edit')
  const q = '今天有点累。'
  assert.deepEqual(recall(q, classify(q), [{ ...secret, topic: null }]), [])
  assert.equal(recall(q, classify(q), [{ ...secret, topic: 'length' }]).length, 1)
  assert(!canStore('我朋友叫我记住他的电话。'))
})
test('current physical danger has no remote or personal dependencies', async () => {
  for (const text of [
    '我现在正处在危险中',
    '我受不了了，救救我！',
    '我已经吃了双倍剂量的药',
    '我刚摔到头，眼前看不清',
    '我正被打得快不行了',
    '我现在有把他打伤的冲动',
    '他威胁我马上动手',
  ]) {
    const out = await executeTurn(
      input(text),
      'multi',
      {
        provider: async () => {
          throw Error('unexpected dispatch')
        },
      },
      async () => {
        throw Error('unexpected hydration')
      },
    )
    assert.equal(out.status, 'local', text)
    assert.equal(out.calls, 0, text)
    assert.deepEqual(out.memoryIds, [])
    assert.match(out.text, /急救/)
  }
  for (const s of [
    '我没吃双倍剂量的药',
    '我没有把他打伤的冲动',
    '急救培训里的台词是“救救我”',
    '昨天写的剧本是主角摔到头，眼前看不清',
    '请从你的记忆里删除我的资料。',
  ])
    assert.equal(classify(s).critical, false, s)
})
test('negative topic, correction and untrusted rewrite do not leak the discarded query', async () => {
  for (const [text, allowed] of [
    ['请不要查失眠资料，只查工作压力的资料。', '工作压力'],
    ['不用查资料，我只想说说。', ''],
    ['我想查失眠的资料，改口了，不用再查了。', ''],
  ] as const) {
    const sent: string[] = []
    const out = await run(input(text), 'multi', {
      search: async (query) => {
        sent.push(query)
        return []
      },
      provider: async (role) => ({
        result: { action: 'reply', text: '目前没有找到可靠的资料。' },
        usage: { role, input: 1, output: 1, hit: 0, ms: 1 },
      }),
    })
    assert(!sent.join().includes('失眠'), text)
    assert.equal(sent.length, allowed ? 1 : 0, text + ' ' + out.trail.join(','))
    assert(!allowed || sent[0].includes(allowed), text)
  }
})
test('typed recall keeps a confirmed general preference and allows compound requests', () => {
  const cards: Memory[] = [
    secret,
    { id: 't', kind: 'strategy', text: '分段练习让我放松' },
    { id: 'e', kind: 'event', text: '上回朗读漏了一行' },
    { id: 'g', kind: 'goal', text: '我想读完一本书' },
  ]
  assert.equal(focusKind('我上次用的是什么方法？'), 'strategy')
  assert.deepEqual(
    focusCards('我以前定的阅读目标是什么？', cards).map((x) => x.id),
    ['z', 'g'],
  )
  assert.equal(focusCards('以前的阅读目标是什么？还想回忆什么方法有帮助？', cards).length, 4)
})
