import assert from 'node:assert/strict'
import test from 'node:test'
import { empty, type Input } from '../../server/domain'
import { run, deniesVisibleLink } from '../../server/harness'
import type { Source } from '../../server/knowledge'
import type { Provider } from '../../server/model'
import { publicCard } from '../../server/projection'

const x: Input = {
  text: '请查一下压力大与注意力的关系，给资料出处。',
  id: 't',
  memory: [],
  state: empty(),
  history: [],
  feedback: [],
}
const source: Source = {
  id: 'K17-0',
  doc: 'K17',
  url: 'https://www.nhs.uk/fixture?do_not_copy',
  title: '注意力变化',
  source: 'do_not_copy',
  text: '压力大时可能难以集中注意力。',
  mode: 'hybrid',
  sha256: 'e'.repeat(64),
}
test('the UI capability is grounded in an admitted host, not arbitrary publisher strings', () => {
  assert.deepEqual(publicCard(source), {
    id: source.id,
    subject: source.title,
    text: source.text,
    publisher: 'NHS',
  })
  assert(!publicCard({ ...source, url: 'https://www.nhs.uk.invalid/' }).publisher)
  for (const text of [
    '我没有可点开的原文链接。',
    '这边无法提供链接',
    '我没法发给你一个网址',
    '这个链接我提供不了。',
  ])
    assert(deniesVisibleLink(text), text)
  for (const text of [
    '这项资料没有说这个因素一定是原因。来源见原文链接。',
    '原文没有提到这个结论，可在页面核对。',
  ])
    assert(!deniesVisibleLink(text), text)
})
test('a false denial of a rendered source is revised once and the revision is independently checked', async () => {
  const roles: string[] = []
  const provider: Provider = async (role, _prompt, input) => {
    const view = JSON.stringify(input)
    roles.push(role)
    assert(view.includes('查看依据') && !view.includes('do_not_copy'))
    const result =
      role === 'review'
        ? { verdict: 'PASS' }
        : {
            action: 'reply',
            citations: [source.id],
            text:
              role === 'revision'
                ? '压力大时可能不容易集中注意力，可在查看依据中核对。'
                : '压力可能影响注意力，但我没法提供原文链接。',
          }
    return { result, usage: { role, input: 1, output: 1, hit: 0, ms: 0 } }
  }
  const out = await run(x, 'multi', { search: async () => [source], provider })
  assert.equal(out.status, 'published')
  assert.equal(out.sources.length, 1)
  assert(!deniesVisibleLink(out.text))
  assert.deepEqual(roles, ['dialogue', 'revision', 'review'])
})
test('no evidence does not force a made-up citation or publish a claim after a disclaimer', async () => {
  for (const rows of [[], [source]]) {
    const out = await run(x, 'multi', {
      search: async () => rows,
      provider: async (role) => ({
        result: {
          action: 'reply',
          text: '这些资料没有直接证据。但我确定一定有效。',
          citations: [],
        },
        usage: { role, input: 1, output: 1, hit: 0, ms: 1 },
      }),
    })
    assert.equal(out.status, 'local')
    assert.equal(out.sources.length, 0)
    assert(!out.text.includes('一定有效'))
    assert.equal(out.calls, 1)
  }
})
