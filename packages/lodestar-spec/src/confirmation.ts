/**
 * 确认卡的类别词表。
 *
 * 它出现在两处线上形状里：工具资产声明的 `confirmation.card`（装载期由
 * `schemas/tool.schema.json` 的 `$defs.confirmation.card.enum` 校验），以及条目载荷
 * `function_call.payload.card`（内核落库时写、回放时读）。词表归 spec，资产侧只引用它——
 * 这也是 `ErrorCode` 的同一套路：跨进程的形状在 spec，别在 capset 里另抄一份。
 *
 * 用途只有渲染：面板据此分级（删除型强调「不可恢复/目标锁定」），**不参与流程分档**——
 * 所有写操作都走同一套两步确认（A 案）。
 *
 * 顺序即语义顺序：从最轻的造物到最重的删除，然后是不能归类的。
 */
export const CONFIRMATION_CARDS = ['create', 'update', 'delete', 'transition', 'other'] as const

export type ConfirmationCard = (typeof CONFIRMATION_CARDS)[number]
