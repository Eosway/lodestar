/**
 * 进程退出的**唯一**落点。
 *
 * 退出码与文案是对外契约：`apps/server/README.md` 写着启动失败的码、`prune-runs.mjs` 用
 * 1（参数错）/ 2（未确认非终态）/ 3（库被占用）。散在各处的 `process.exit` 让「总共有几条
 * 退出路径、各自什么码」只能靠 grep 拼——grep 不出「哪条路径忘了打文案」。
 */
export function exitProcess(code: number): never {
  process.exit(code)
}

/** 打一行文案再退出。脚本没有「报错给人改」的通道，退出码固定 1。 */
export function exitWithMessage(message: string): never {
  console.error(message)
  return exitProcess(1)
}
