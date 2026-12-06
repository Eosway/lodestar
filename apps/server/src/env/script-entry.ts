import { describeError } from '@eosway/lodestar-spec'

import { readEnum, WRITE_TOOLS, type WriteToolsMode } from './enum.js'
import { exitWithMessage } from '../exit.js'
import { readOptionalBoundedInteger, readRequired } from './readers.js'

/**
 * 脚本**入口**的失败边界：读不到就直接退出进程。
 *
 * 与 `readers.ts` 的区别只在**失败之后**：装配期抛 `EnvError`（由启动边界决定码与文案），
 * 脚本没有调用方可以返回错误，只能打一行再退。判定逻辑仍然复用 `readers.ts`。
 */
export function required(name: string): string {
  try {
    return readRequired(process.env, name)
  } catch (error) {
    exitWithMessage(describeError(error))
  }
}

/** 可选正整数的脚本版：非法值直接退出（脚本没有「报错给人改」的通道）。 */
export function optionalPositiveInteger(name: string): number | undefined {
  try {
    return readOptionalBoundedInteger(process.env, name)
  } catch (error) {
    exitWithMessage(describeError(error))
  }
}

/** 写侧开关的脚本版：非法值直接退出（把非法值当 `on` 是最坏的一种宽容）。 */
export function writeToolsMode(): WriteToolsMode {
  const raw = process.env.LODESTAR_WRITE_TOOLS
  const value = readEnum(process.env, WRITE_TOOLS)
  if (value === undefined) exitWithMessage(WRITE_TOOLS.describe(raw))
  return value
}
