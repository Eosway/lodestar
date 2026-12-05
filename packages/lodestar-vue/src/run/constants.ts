/** 终态校正的看门狗：一次即可，超时按「读不到权威记录」处理，不重试。 */
export const RECONCILE_TIMEOUT_MS = 5000

/** 竞态重试的退避间隔：只重试一次，200–400ms 区间取值，不做轮询。 */
export const RECONCILE_RETRY_DELAY_MS = 300

/** 确认倒计时的刷新间隔：界面显示到秒，1s 足够；不引入定时库。 */
export const CONFIRMATION_TICK_MS = 1000

/** 提交一次 run 的总预算：首发 + 至多一次重试合计，重试用剩下的量。 */
export const CREATE_RUN_BUDGET_MS = 20_000

/**
 * 重试门槛：剩余预算低于此值就不再发第二次。
 *
 * 一个注定超时的重试不会让它更可能成功，只会多留一条失败记录、多占一次连接。
 */
export const CREATE_RUN_RETRY_FLOOR_MS = 500

/**
 * 中止后那次「这条提交落地了吗」的探测预算。
 *
 * 它只发一次、必须快速失败：探测是收尾的附加动作，不许把 stop() 变成一次等待。
 */
export const ABORT_RECOVERY_BUDGET_MS = 5_000
