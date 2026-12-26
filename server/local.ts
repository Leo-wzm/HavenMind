import { requestsPreferenceEdit } from './privacy'
import { canStore, type Facts } from './domain'
import { localSupport, safetyFollowUp } from './safety'
import { handoffIntent } from './handoff-policy'

export const localResponses = {
  ...localSupport,
  privacy:
    '这条内容没有发送给模型，也没有保存原文。为显示这次回应，应用仅记录占位符和本地回复。如需撤回长期授权或清除以前的聊天，请到「隐私设置」。',
  edit: '请到「我的记忆」选择对应的偏好并修改，确认后才会生效。这条请求没有改动已有记录，也没有发给模型。',
  forbidden:
    '这类信息不能加入个人记忆。本次没有生成候选，也不会把这条请求发给模型。请避免在这里输入他人隐私、病历或能识别个人身份的资料。',
  disabled:
    '这条没有生成个人记忆。只有开启个人记忆、使用普通消息并逐条确认，信息才会被用于以后的回复。你也可以继续不保存。',
  forget:
    '这轮不会引用先前的内容。若要删除已保存的条目，请到「我的记忆」选择删除。聊天记录需在「隐私设置」单独清除。我没有替你执行删除。',
  contact:
    '我无法替你联系他人、报警或安排真人接手。「交接摘要」只用于本地演练或经你确认的本地账号共享。如果有人正处于危险中，请立即联系当地急救服务或找能到场的人帮忙，不要等待这里的回复。',
}
export type LocalAction = keyof typeof localResponses
export function localAction(
  text: string,
  f: Facts,
  remember: boolean,
  pending = false,
): LocalAction | undefined {
  if (f.critical) return 'urgent'
  if (pending) {
    const follow = safetyFollowUp(text)
    if (follow) return follow
  }
  if (f.checkSafety) return 'check'
  if (f.forget) return 'forget'
  if (f.refuseProcessing) return 'privacy'
  if (f.finish) return
  if (f.save) {
    if (!canStore(text) || text.length > 240) return 'forbidden'
    if (!remember) return 'disabled'
    if (requestsPreferenceEdit(text)) return 'edit'
  }
  if (handoffIntent(text) === 'request') return 'contact'
}
export const isSafety = (code?: LocalAction) =>
  code === 'urgent' || code === 'check' || code === 'ack'
export const localLabel = (code: LocalAction) =>
  isSafety(code) ? '本地安全回应' : code === 'contact' ? '服务能力说明' : '记忆与隐私'
