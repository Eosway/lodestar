/**
 * 确认裁决词表：人怎么收掉一张确认卡。
 *
 * 这里是**唯一**的真相源：服务端写库、client 的下行结论、vue 的状态推导都从这里取，
 * 不许再在各自包里各抄一份——2026-12-09 那次「加 reject」三处一起改，靠的是人记，漏一处就是两种解释。
 *
 * **记录词表 ≠ 上行两键**：能上行的只有 `confirm` / `reject`，那两个值属于 `lodestar-client` 的入参类型；
 * 落库记录比它宽（多一个服务端自己写的超时词、多两个旧行词），本文件描述的是记录。
 */

/**
 * 今天会写进 `confirmations.decision` 的词，按语义顺序（也是界面展示顺序，不是字母序）。
 *
 * 服务端只在这三处写它：人在卡上批准、人驳回、等待超时。run 被停掉时**不写裁决**
 * （卡片随 run 一起收口，记录留在「在等」）——所以这里没有「随 run 取消」的词。
 *
 * - `confirm`：人批准了这次调用。
 * - `reject`：人驳回了这次调用——拒绝即结束本轮。理由不在记录里，由用户下一轮普通消息表达。
 * - `expired`：卡片等待超时；run 随之以 `cancelled` + `reason: 'confirmation_expired'` 收口。
 */
export const CONFIRMATION_DECISIONS = ['confirm', 'reject', 'expired'] as const

/**
 * 只出现在 0.2.x 旧行里的词，只读不写。
 *
 * - `comment`：那时「拒绝」还能附一句理由（提意见退回，让人改完再来）。0.3.0 把理由整个删掉
 *   （用户裁定：多轮下直接在下一条消息里说）。
 * - `cancel`：那时 run 被取消会顺手给卡片落一个裁决；现在取消路径不再写，记录留在「在等」。
 *
 * 已经落库的行读不出来就会在界面上变成「未知结论」，所以列出来只读，不参与写入。
 */
export const LEGACY_CONFIRMATION_DECISIONS = ['comment', 'cancel'] as const

/**
 * 记录全集：写词表 + 只读旧词（顺序：今天的写词表在前，旧词在后）。
 *
 * 读 `confirmations.decision`（含 409 `confirmation_already_decided` 带回来的旧结论）用它；
 * 判断「能写什么」用 {@link CONFIRMATION_DECISIONS}——两者混用会让旧词重新变成可写值。
 */
export const CONFIRMATION_RECORD_KINDS = [...CONFIRMATION_DECISIONS, ...LEGACY_CONFIRMATION_DECISIONS] as const

export type ConfirmationRecordKind = (typeof CONFIRMATION_RECORD_KINDS)[number]
