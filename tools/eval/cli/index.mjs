#!/usr/bin/env node
/**
 * @eosway/lodestar-eval 私有 CLI 入口：兼容现有 eval:* 命令/参数（legacy v1 与 v2 命令显式分流）。
 * 具体命令实现位于 cli/legacy/index.mjs；旧 scripts/eval.mjs 仅薄转发到本入口。
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { main } from './legacy/index.mjs'

export * from './legacy/index.mjs'

const modulePath = resolve(fileURLToPath(import.meta.url))
const shimPath = resolve(dirname(modulePath), '../../../scripts/eval.mjs')
const invokedDirectly = process.argv[1] !== undefined && [modulePath, shimPath].includes(resolve(process.argv[1]))
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code
  })
}
