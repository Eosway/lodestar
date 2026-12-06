/**
 * `run/` 目录对外的唯一出口。
 *
 * 只服务目录外的消费者（`use-lodestar-run.ts` 与包入口）：目录内部的文件之间仍然直接相对 import，
 * 不走这里——否则任一模块的增删都会在这张清单上留下无意义的改动。
 *
 * 只列真的有调用点的符号：三个工厂、`uiError`、`ConfirmationDeps`（`run.end` 分支拿它做类型标注），
 * 以及 `terminalStatusOf`（主文件把它再导出给包公开面，渲染层靠它读终态）。
 * `RunState`/`TerminalDeps` 这类只靠推断用到的类型不在这里——没有调用点的导出没人验证，
 * 真出现第二个消费者时再加。
 */
export { createConfirmationOps, type ConfirmationDeps } from './confirmation.js'
export { uiError } from './errors.js'
export { createRunState } from './state.js'
export { createTerminalCorrection, terminalStatusOf } from './terminal.js'
