/**
 * 环境配置的读取面：四个文件各有主语。
 *
 * - `errors.ts`：`EnvError`（抛出，不退出）；
 * - `readers.ts`：字符串与整数的读取规则；
 * - `enum.ts`：枚举型变量的唯一解析器与三个枚举的事实；
 * - `paths.ts`：数据库路径的解析与打印；
 * - `exit.ts`：进程退出的唯一落点；
 * - `script.ts`：脚本边界「读不到就退出」的那三个入口。
 */
export * from './enum.js'
export * from './errors.js'
export * from './exit.js'
export * from './paths.js'
export * from './readers.js'
export * from './script.js'
