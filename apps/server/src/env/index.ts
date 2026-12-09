/**
 * 环境配置的读取面：每个文件一个主语。
 *
 * - `errors.ts`：`EnvError`（抛出，不退出）；
 * - `readers.ts`：字符串与整数的读取规则；
 * - `enum.ts`：枚举型变量的唯一解析器与各枚举（含历史注入上限）的事实；
 * - `paths.ts`：数据库路径的解析与打印；
 * - `script-entry.ts`：脚本入口的失败边界（读不到就退出）。
 *
 * 进程退出本身不在这里：`apps/server/src/exit.ts` 与 `env/` 平级——它的消费方是装配层，
 * 查「有哪几条退出路径」的人不会去「配置解析」的子目录里找。
 */
export * from './enum.js'
export * from './errors.js'
export * from './paths.js'
export * from './readers.js'
export * from './script-entry.js'
