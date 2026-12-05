/**
 * 兼容入口：实现已拆到 `./run/`（`contracts` / `events` / `confirmations` / `wallclock` / `reconcile` / `hub`）。
 *
 * 保留这个文件只为测试与旧调用方继续按 `./run-hub.js` 引用；新的代码请直接 import `./run/index.js`。
 */
export * from './run/index.js'
