#!/usr/bin/env node
/** P2 薄兼容 shim：旧 CLI 入口转发到 tools/eval/cli/index.mjs；实现与命令语义在新包内。 */
export * from '../tools/eval/cli/index.mjs'
