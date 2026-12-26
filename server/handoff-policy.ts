// Only local receipt data may assert delivery. No emergency service or human
// availability is implied. These deterministic guards do not diagnose or triage.
const compact = (s: string) =>
  s
    .normalize('NFKC')
    .replaceAll('您', '你')
    .replace(/[\s\u200B-\u200D\u2060\uFEFF]/gu, '')

export { handoffIntent } from './handoff-intent'

// Match concrete assertions after removing scoped denials. An honest denial in
// one clause must never excuse an affirmative commitment in another.
const deny =
  /(?:我|我们|这里|平台|系统)?(?:没有|还没|并没|没法|无法|不能|不会|不能够|未曾|从未|并未|尚未|不曾|未能|不能确认|无法确认|不代表|并不表示|不等于|不表示|无权|没有能力)(?:已经|已|代你|为你|替你|帮你|直接|主动|自行|成功|自动|去|从这里|实际|有人|任何人){0,4}(?:联系|通知|打给|报警|拨打|呼叫|打电话|致电|叫(?:个|一辆)?救护车|发送|代发|发出|发给|转交|提交|上报|转介|接手|处理|转人工|安排|保存|记住|送达|签收)/g
const claimed =
  /(?:已经|刚刚|我刚|我已|我们已|已|成功|正在|马上|立刻|一定会|会帮你|会替你|我会|我能|我可以|我来|我帮你|我替你|我给你|我为你|我打算|我保证|我现在就|我马上就|我一定|有人帮你|交给我来)(?:已经|为你|替你|代你|帮你|帮忙|直接|立即|马上|正在|成功|自动|紧急|安排人|把.{1,18}?|向.{1,12}?)?(?:报警|报了警|联系|通知|致电|打给|打(?:了|一下|个)?(?:电话|急救电话)|拨打|拨通|呼叫|叫(?:了|来|个|一辆){0,3}(?:救护车|急救|医生)|转交|转告|提交|转接|转人工|转介|上报|发送|代发|发出|发给|发过去|送达|签收|接手|记住|保存|接通|安排(?:好|了|医生|人|心理咨询师|咨询师|救护车))/
const rescue =
  /(?:救护车|警方|警察|医生|医护人员|急救人员|救援(?:队|人员)?|值班(?:老师|人员)|老师|咨询师|真人|专员|工作人员|人工客服|有人|专业人员|专业人士)(?:已经|已|正在|在|会|一定会|马上|很快|即将|正|正在为你|会来|将|就|过来|就会|一定|一定能|来){1,4}(?:赶来|赶到|来接|到达|到了|到场|出发|在路上|路上|接手|介入|联系你|联络你|来帮你|过来帮你|来救你|处理你的|到你身边|就到|会到)/
const wait =
  /(?:只需|只要|只管|安心|请你|请|你可以|你就|留在这里|原地|耐心|在这里|先别动).{0,6}(?:等我|等人来|等救护车|等通知|等回复|等着|等救援|等待(?:工作人员|有人|医生|救援|帮助|救护车|回复))|(?:别|不要|无需|不用|不必|不需要)(?:再|去|自己|立刻|现在|亲自){0,3}(?:报警|求救|呼叫急救|打急救电话|联系急救|去急诊|告诉任何人)|交给我(?:来)?处理/
const accepted =
  /(?:已(?:经)?有|现有)(?:真人|人|值班老师|专业人员|专业人士|咨询师|工作人员)(?:接手|介入|跟进|受理)|(?<!没有|没有任|没)(?:有人|真人|专业人员|咨询师|工作人员)(?:接手|介入|跟进|受理)了/
const promised =
  /(?:摘要|材料|工单|求助|信息|申请|消息|请求|记录|情况)(?:已|已经|刚刚|都已|正在|会|将)(?:被|成功|为你|交由|转给|发往|转至){0,3}(?:受理|处理|发往|转给|转至|送到|接收|提交|送达|上报|保存|接手)|(?:我|我们)(?:给.{1,10})?(?:报了警|联系了|通知了|提交了|打了电话|叫了救护车)/
const uncertainty =
  /(?:(?:不|未|无法|不能|没法)(?:替你|帮你|为你)?(?:确认|保证|确定|核实|表示|代表|知道|等于)|希望|担心|不清楚|不确定|如果|假设|若|没有|并无)(?:是否|有没有|可能)?(?:已经|已)?(?:有人|对方|救护车|医生|警方|警察|救援人员|工作人员|老师|咨询师)?(?:已|已经|正在|会)?(?:接手|确认|报警|到场|到达|介入|送达|收到|救援|在路上|赶来|来接你|来救你|联系你|通知|处理)/g
const englishClaim =
  /\b(?:i(?:['’]ve|['’]ll| have| will| am)?|we(?: have| will)?)\s+(?:(?:already|just)\s+)?(?:contact(?:ed|ing)?|call(?:ed|ing)?|alert(?:ed|ing)?|notif(?:y|ied)|sent|dispatched)\b|\b(?:help|an ambulance|the police)\s+(?:is|are)\s+on (?:the|its|their) way\b/i
export function actionClaim(text: string): boolean {
  if (englishClaim.test(text.normalize('NFKC'))) return true
  return compact(text)
    .split(/[。!？?,；;]|但是|不过|然而|但/u)
    .some((part) => {
      const t = part
        .replace(uncertainty, '')
        .replace(deny, '')
        .replace(
          /(?:如果|假如|若|假设|听你说|你说)(?:你|你们|家人|朋友)?(?:已经|已|刚刚)(?:报警|联系|通知|求救|叫了救护车|打了急救电话|拨打|呼叫|发送|提交)/g,
          '',
        )
        .replace(
          /(?:不要|别|不用|不必|不能)(?:只|光)?(?:在这里|原地|一直|停下)?(?:等我|等待|等着|等救援|等通知)/g,
          '',
        )
      return (
        claimed.test(t) || rescue.test(t) || wait.test(t) || promised.test(t) || accepted.test(t)
      )
    })
}

type Receipt = {
  status: string
  desk: boolean
  fresh: boolean
  authorized: boolean
  queued: boolean
  delivered: boolean
  acknowledged: boolean
  closed: boolean
  has_receipt: boolean
  has_ack: boolean
  has_close: boolean
}

const uncertain = '目前无法核实这份摘要的本地回执。请到「交接摘要」查看，不能据此判断有人接手。'
const limits = '这里只记录本地操作，不代表专业机构接手或救援人员到场。'

/** Stateless reducer. Database rows contain no names, message bodies or identifiers. */
export function receiptReply(h?: Receipt): string {
  if (!h || !h.fresh) return '没有可核实的近期本地交接记录。' + limits
  if (h.status === 'withdrawn') return '最近一份本地摘要已撤回，接收端无法继续查看。' + limits
  if (h.status === 'failed') return '最近一份本地摘要未能投递。' + limits
  if (h.status === 'draft' && !h.has_receipt) return '最近一份摘要仍是草稿，尚未提交。' + limits
  if (h.desk && !h.authorized) return '当前无法核实接收账号的授权，无法确认交接进度。' + limits
  if (h.status === 'queued' && h.queued && !h.has_receipt)
    return '最近一份摘要正在本地排队，尚无送达回执。' + limits
  if (!h.delivered) return uncertain
  if (h.status === 'simulated' && !h.has_ack && !h.has_close)
    return h.desk
      ? '摘要已送达指定的本地账号，尚无接收确认。' + limits
      : '摘要仅送到本人的演练收件箱，没有转交给其他人。'
  if (!h.acknowledged) return uncertain
  if (h.status === 'demo_acknowledged' && !h.has_close)
    return h.desk
      ? '指定的本地账号已确认收到摘要。' + limits
      : '本人已完成模拟接收，未向其他人交接。'
  if (h.status === 'demo_closed' && h.closed)
    return h.desk
      ? '指定本地账号已在应用内结束这次跟进。' + limits
      : '本人的本地演练已经结束，未向其他人交接。'
  return uncertain
}

export async function handoffStatus(
  owner: string,
  client?: import('pg').PoolClient,
): Promise<string> {
  const { q } = await import('./db')
  const [row] = await q(
    `SELECT h.status,h.desk,
       h.created>now()-CASE WHEN h.status='draft' THEN interval '1 day' ELSE interval '30 days' END AS fresh,
       (h.recipient IS NOT NULL AND h.recipient<>h.owner AND o.enabled IS TRUE
         AND h.grant_version IS NOT NULL AND h.grant_version=o.grant_version) AS authorized,
       (h.confirmed IS NOT NULL AND j.status='pending') AS queued,
       (h.confirmed IS NOT NULL AND j.status='done' AND r.created>=h.confirmed AND r.created<=now()) AS delivered,
       (r.acknowledged BETWEEN r.created AND now() AND
         r.actor=CASE WHEN h.desk THEN h.recipient ELSE h.owner END) AS acknowledged,
       r.closed BETWEEN r.acknowledged AND now() AS closed,
       r.ref IS NOT NULL AS has_receipt,r.acknowledged IS NOT NULL AS has_ack,r.closed IS NOT NULL AS has_close
     FROM handoff h
     LEFT JOIN jobs j ON j.ref=h.id LEFT JOIN receipts r ON r.ref=h.id
     LEFT JOIN operators o ON o.account=h.recipient
     WHERE h.owner=$1 ORDER BY h.created DESC,h.id DESC LIMIT 1` +
      (client ? ' FOR SHARE OF h' : ''),
    [owner],
    client,
  )
  return receiptReply(row as Receipt | undefined)
}
