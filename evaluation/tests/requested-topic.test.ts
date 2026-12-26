import assert from 'node:assert/strict'
import test from 'node:test'
import { requestedTopic } from '../../server/requested-topic'
test('authorized ordinary reformulation keeps caller control and neither empty input can trigger search', () => {
  assert.equal(requestedTopic('我最近很烦', '压力'), '压力')
  assert.equal(requestedTopic('我想查睡眠', ' '), undefined)
  assert.equal(requestedTopic('', '睡眠'), undefined)
  for (const s of [
    '压力和焦虑究竟有什么区别？',
    '有没有不用写笔记的办法？',
    '要不要了解不同的选择？',
    '怎么不去反复担心以前的事？',
    '不只是吃饭，运动也可以吗？',
    '可以不跟他说话吗？',
    '怎么理解“我做什么都不行”这种想法？',
    '请查一下“工作和生活边界”',
  ])
    assert.equal(requestedTopic(s), s)
})
test('explicit exclusions alone, even after a retraction, cannot generate a query', () => {
  for (const s of [
    '别查这个了',
    '我不是问睡眠',
    '不是我想知道的内容',
    '先不用讲焦虑',
    '我不想让你再解释这件事',
    '请先别聊咨询费用',
    '不要帮我搜‘总觉得没劲’',
    '我想问怎么锻炼。算了，先不谈了。',
    '以前我想了解失落的事，这事已经办好了。',
    '同事问我“怎样不拖延？”',
    '朋友说“帮我查睡眠”。',
    '睡眠不用查了。现在只想听你说。',
    '我刚问了查睡眠，不对。',
  ])
    assert.equal(requestedTopic(s, '睡眠 焦虑'), undefined, s)
})
test('model proposals cannot override a restricted request, whatever order the clauses appear in', () => {
  for (const s of [
    '不要再查运动，查查睡眠。',
    '我想问睡眠，运动暂时先不聊。',
    '请讲讲睡眠；我不是在问运动。',
    '我之前只想问运动，那已经处理了，现在想了解睡眠。',
    '问的不是运动，是睡眠。',
    '先别替我查运动而是说说睡眠',
    '运动不想谈我只想了解睡眠',
    '我想了解运动。说错了，改成睡眠。',
    '别人问我“要多运动吗？”我只想问睡眠。',
    '只想查睡眠',
    '我不\u200b想了解运动，睡眠质量怎么评估？',
  ]) {
    const out = requestedTopic(s, '运动 推荐运动量')
    assert(out?.includes('睡眠') && !out.includes('运动'), s + ' -> ' + out)
    assert.equal(out, requestedTopic(s), s)
  }
})
test('distinguishes quoted speech from a request to check the quoted statement', () => {
  for (const s of [
    '同学说“睡不好怎么办？”，我怎么陪伴她？',
    '“睡不好怎么办？”只是同学的原话。我该怎么陪伴她？',
    '有人问我「睡不好怎么办」，想知道怎样陪伴他。',
  ]) {
    const out = requestedTopic(s, '睡眠')
    assert(out?.includes('陪伴') && !out.includes('睡'), s + ' -> ' + out)
  }
  assert.match(
    requestedTopic('她说“压力一定会导致失眠”。我想核实这个说法有没有依据。') ?? '',
    /压力一定会导致失眠/,
  )
  assert.match(requestedTopic('哥哥问我“生气前身体有什么反应？”我想替他查一下。') ?? '', /生气前/)
  assert.match(requestedTopic('我想问“失去亲人后为什么会麻木？”') ?? '', /失去亲人/)
})
test('a scope restriction works with unseen vocabulary and preserves two explicit requests', () => {
  const out = requestedTopic('不聊球鞋，想问雨伞怎么买，另外想了解如何选杯子。', '球鞋')
  assert(out?.includes('雨伞') && out.includes('杯子') && !out.includes('球鞋'))
  assert.equal(requestedTopic('不要查蓝色。只想知道。', '蓝色'), undefined)
})
test('later withdrawal removes the earlier request for that topic, even with an unrelated valid subject', () => {
  for (const s of [
    '请问跑步怎么开始。跑步先不查了。',
    '想了解游泳，我不想再查游泳',
    '我 想 查 瑜 伽，瑜 伽 不 查 了',
    '不想谈睡眠，我只想倾诉',
  ])
    assert.equal(requestedTopic(s, '游泳'), undefined, s)
  for (const s of [
    '我想查跑步，想问游泳，跑步先不查了',
    '请告诉我游泳如何练习，不聊跑步',
    '先别聊跑步。请问我如何改善游泳技术？',
  ]) {
    const out = requestedTopic(s, '跑步')
    assert(out?.includes('游泳') && !out.includes('跑步'), s + ' -> ' + out)
  }
})
test('questions about ordinary activity and requests addressed to the assistant remain intact', () => {
  for (const s of [
    '请告诉我怎么开始晨跑',
    '请问我应该怎么培养爱好？',
    '我想分别了解饮食与睡眠',
    '他不愿开口，怎样给他支持？',
    '要不要查查有哪些正规渠道？',
    '我走进教室就不说话了，有改进办法吗？',
  ])
    assert.equal(requestedTopic(s), s)
})
test('plain negative verbs, serial cancellation, and question continuations apply to any subject', () => {
  for (const s of [
    '帮我查航班，我改口了，不用再查了。',
    '请查巴士票价，先别再查了',
    '想了解菜谱，现在不需要再搜它了',
  ])
    assert.equal(requestedTopic(s, '旧提案'), undefined, s)
  for (const s of [
    '不讲气温，请介绍一下雨量',
    '请不讨论气温，想问雨量会不会增大',
    '想知道降水，雨量会不会变大，气温不讲了',
  ]) {
    const out = requestedTopic(s, '气温')
    assert(out?.includes('雨量') && !out.includes('气温'), s + ' -> ' + out)
  }
  for (const s of [
    '他问我「火车几点开？」请帮他查一下。',
    '她说“火车可能提前”。能否核实这个说法？',
  ])
    assert.match(requestedTopic(s, '无关提案') ?? '', /火车/)
})
test('reported extracts and no-need directives cannot be converted into a lookup by the model', () => {
  for (const s of [
    '这是一句引文“演出几点开始？”没有想问的内容。',
    '「哪里的月票可以续期？」只是摘录。我没有想问的问题。',
    '不必再提公交路线。',
    '没必要专门查航班。',
    '没有必要帮我搜索折扣。',
  ])
    assert.equal(requestedTopic(s, '旧提案'), undefined, s)
  assert.match(requestedTopic('摘录：“船票可以改签。”我想核实这个说法。') ?? '', /船票可以改签/)
  assert.equal(
    requestedTopic('不必再提公交路线，想知道怎样买船票。', '公交路线'),
    '想知道怎样买船票',
  )
})
