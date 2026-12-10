import type { ToolResultRecorder } from '@eosway/lodestar-runtime'

import type { RunStore, ToolResultProjectionView } from './types.js'

/**
 * 给一次 run 造一个 `ToolResultRecorder`：runId 在闭包里，runtime 只需要递 `toolCallId`。
 *
 * 接口本身由 `@eosway/lodestar-runtime` 的 `RuntimeContext` 定义，这里**不另声明一份**——
 * 两边各写一份迟早会各说各话（字段名一致、语义漂移）。
 *
 * 不抛错、不 await：这个回调在工具 settle 的路径上，它的失败不该影响这次调用。
 * 写入失败只留下「这三列为空」，回放侧据此退回只渲染结构投影。
 */
export function createToolResultRecorder(store: RunStore, runId: string): ToolResultRecorder {
  return {
    recordModelVisibleText(
      toolCallId: string,
      text: string,
      bytes: number,
      truncated: boolean,
      // 第 5 个参数是 runtime 在 adapter 那一刻从**结构**生成的投影：这里原样搬进库，
      // 不解析正文、不补算、不再裁剪（截断与上限都是生成方的职责，二次处理只会两边各说各话）。
      projection?: ToolResultProjectionView
    ): void {
      // runtime 侧没有 try/catch（回调就挂在工具 settle 的路径上），所以异常必须在这里吞干净：
      // 同步抛出会直接中断那次工具调用，异步拒绝会变成一条没人处理的 unhandled rejection。
      try {
        void store
          .recordToolResult({
            runId,
            providerCallId: toolCallId,
            text,
            bytes,
            truncated,
            ...(projection === undefined ? {} : { projection }),
          })
          .catch(() => {
            // 旁路数据：吞掉。存储层已经保证「找不到行不抛错」，这里兜的是写锁冲突这类偶发错误。
          })
      } catch {
        // 存储连方法都调不通（实现同步抛）时同样什么都不做：三列为空是可接受的降级。
      }
    },
  }
}
