import { isWriteKind, type ToolKind } from '@eosway/lodestar-spec'

import type { RuntimeContext } from './contracts.js'

/**
 * 一笔在飞的写调用。
 *
 * 它记的是「谁占了写槽」这个事实，不是「大概开始了多久」——所以只有工具名与步号，
 * 没有时间戳：判据要看确定的事实，不能靠猜。
 */
interface WriteSlot {
  readonly tool: string
  readonly stepIndex: number
}

/**
 * 每个 run 的写槽：同一时刻最多一笔写调用。
 *
 * 为什么不用 `RuntimeContext` 上的字段：ctx 是**公开契约**（嵌入方自己构造），往里塞可变记账状态，
 * 任何一个 `{ ...ctx }` 的浅拷贝都会得到一个新对象，而拷贝出来的 ctx 与原来那个会各记一份，
 * 锁形同不存在。用 `WeakMap` 以 ctx 对象本身为键，状态跟着真实的那个 ctx 走，也不出现在公开类型上。
 */
const inFlight = new WeakMap<RuntimeContext, WriteSlot>()

export type WriteAdmission = { readonly ok: true; release(): void } | { readonly ok: false; readonly holder: WriteSlot }

const alwaysAdmitted: WriteAdmission = { ok: true, release() {} }

/**
 * 进入写路径前占位；调用方必须在 `finally` 里 `release()`。
 *
 * 覆盖范围必须包含**确认等待期间**：写调用今天会停在闸门里等外部决定，那段时间是 `await`，
 * 槽位没抱住它就等于没有写锁。所以登记发生在这里、注销交给调用方的 `finally`——
 * 取消、超时、异常三条退出路径都会走到它。
 *
 * 读类不进槽：决策 52 允许并行读（一次 run 里 8 个查询并发是正常用法）。
 */
export function admitWrite(ctx: RuntimeContext, tool: { readonly name: string; readonly kind: ToolKind }, stepIndex: number): WriteAdmission {
  if (!isWriteKind(tool.kind)) return alwaysAdmitted

  const holder = inFlight.get(ctx)
  if (holder !== undefined) return { ok: false, holder }

  const slot: WriteSlot = { tool: tool.name, stepIndex }
  inFlight.set(ctx, slot)

  return {
    ok: true,
    release() {
      // 只注销自己那一笔：若将来出现「释放晚了」的调用，它不该顺手放掉别人的槽。
      if (inFlight.get(ctx) === slot) inFlight.delete(ctx)
    },
  }
}
