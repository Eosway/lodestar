import { bootstrap, reportStartupFailure } from './compose.js'
import { createLogger } from './logging.js'

/**
 * 进程入口只剩「起」与「报错」：装配在 `compose.ts`，停机与信号在 `bootstrap()` 里。
 *
 * 这个文件不直接 `new` 任何组件——它是唯一没有测试覆盖的一层，
 * 所以它必须尽量没有内容可改坏。
 */
const logger = createLogger({ level: process.env.LOG_LEVEL })

await bootstrap(process.env, { logger }).catch((error: unknown) => reportStartupFailure(logger, error))
