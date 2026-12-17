import { bootstrap, reportStartupFailure } from './assembly/index.js'

/**
 * 进程入口只剩「起」与「报错」：装配在 `assembly/compose.ts`，停机与信号在 `assembly/bootstrap.ts` 里。
 *
 * 这个文件不直接 `new` 任何组件、也不自己造 logger：
 * `bootstrap` 用「尽力解析」的 `LOG_LEVEL` 造日志（非法值不影响报错能力），
 * 启动失败的输出由 `reportStartupFailure` 打到 fd 2。
 *
 * W5c 起只使用 runtime_* 表：旧库文件原样保留，启动不再校验旧模型、不重建、不认领旧 pending。
 */
await bootstrap(process.env).catch((error: unknown) => reportStartupFailure(error))
