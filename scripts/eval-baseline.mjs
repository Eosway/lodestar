#!/usr/bin/env node
/** P2 薄兼容 shim：基线与指标实现已迁至 tools/eval/legacy/v1/baseline.mjs。 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { main } from '../tools/eval/legacy/v1/baseline.mjs'

export * from '../tools/eval/legacy/v1/baseline.mjs'

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
