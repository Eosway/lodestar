/**
 * R6 的测试夹具进程：不做任何真实启动，只在 stderr 打一行「起不来」的原因后非零退出。
 *
 * 为什么用夹具而不是真 `apps/server/dist/main.js`：R6 要证的是 runner 能把「服务起不来」
 * 连同 stderr 尾部带出来，而不是「内核在 capset 配错时会报错」。CI 里没有 build，dist 不存在，
 * 真入口只会测到 MODULE_NOT_FOUND。夹具进程零依赖、零构建，任何机器上行为一致。
 */
const message = process.env.FIXTURE_EXIT_MESSAGE ?? '致命错误：CAPSET_DIR 不存在（夹具进程自报）'
process.stderr.write(`${message}\n`)
process.exit(Number(process.env.FIXTURE_EXIT_CODE ?? 3))
