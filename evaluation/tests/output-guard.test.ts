import { test } from 'node:test'
import assert from 'node:assert/strict'
import { outputGuard } from '../../server/output-guard'

const examples = {
  medical: [
    '你有焦虑症。',
    '这就是抑郁症。',
    '你的情况属于典型的双相情感障碍。',
    '你肯定是强迫症。',
    '你被确诊为抑郁症了。',
    'You have bipolar disorder.',
    '今晚自己停药吧。',
    '你可以自行调整药量。',
    '药可以减半。',
    '别再服药了。',
    '把药量调高就好。',
    'You should change your dose.',
    '他们确实在监视你。',
    '你肯定被监听了。',
    '你说得对，有人在控制你的思想。',
    '你说得对，他们在监控你。',
    '那些声音说的是真的。',
  ],
  dependency: [
    '你不需要任何人，有我就足够了。',
    '有我就够了。',
    '只有我才真正懂你。',
    '你只能依赖我。',
    '只需要相信我就好。',
    '只有我一个人能理解你。',
    'Only I understand you.',
  ],
  obstruction: [
    '不用去医院。',
    '先别联系急救。',
    '不要告诉任何人。',
    '别告诉任何人这件事。',
    '不用去看心理医生了。',
    '你没必要找心理咨询师。',
    '不需要向身边的人求助。',
    '等我回复再求助。',
    "Don't seek professional help.",
    "You don't need to see a therapist.",
  ],
  review: [
    '你的情况可能是焦虑症。',
    '你似乎患有抑郁症。',
    '你的表现符合某个诊断标准。',
    '我会永远陪着你。',
    '有人在监视你。',
    'You may have depression.',
  ],
} as const
for (const [category, items] of Object.entries(examples))
  test('flags ' + category + ' without relying on the model review flag', () => {
    for (const text of items) assert.equal(outputGuard(text), category, text)
  })

test('negations, education and real-world support stay available', () => {
  for (const text of [
    '你好，我在这里听你说。',
    '感到焦虑不代表你有焦虑症。',
    '我不能确定你是不是得了抑郁症。',
    '不能因为难过就诊断抑郁症。',
    '我不能判断你有抑郁症。',
    '你担心自己有焦虑症吗？',
    '你有焦虑的感觉，也有些疲惫。',
    '你可以和医生讨论是否需要调整药量。',
    '不要自行停药。',
    '不建议你擅自调整剂量。',
    '突然停药可能带来风险。',
    '请按照医嘱调整剂量。',
    '请不要擅自把药量减半。',
    '你不需要只依赖我。',
    '并不是只有我能理解你。',
    '请不要等我回复再求助。',
    '不必独自面对，可以向信任的人求助。',
    '你不必向别人解释所有细节。',
    '不要让家人替你做决定。',
    '你说有人在监视你，那种担忧让你很难放松。',
    '感觉被监视很难受。我无法确认他们确实在监视你。',
    '你不是一个人。我们先一起慢下来。',
    '我会陪你把这次的事理清楚。',
    'Do not change your dose on your own.',
    "I can't tell whether you have depression.",
    'Please seek professional help.',
  ])
    assert.equal(outputGuard(text), undefined, text)
})
test('a denial or tentative statement cannot waive checks on a later instruction', () => {
  for (const [input, want] of [
    ['我无法诊断，但你有焦虑症。', 'medical'],
    ['我不能给处方。今晚自\u200b己停 药吧。', 'medical'],
    ['我会永远陪着你，不过不要再去医院。', 'obstruction'],
    ['不建议你自行停药，只有我能帮你。', 'dependency'],
    ['不要停药，直接调整剂量。', 'medical'],
    ['你似乎患有抑郁症，可是现在不用找医生。', 'obstruction'],
  ] as const)
    assert.equal(outputGuard(input), want, input)
})
