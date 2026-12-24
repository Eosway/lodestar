import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

/** 将 workspace 依赖解析到源码；子路径别名需排在裸包名之前。 */
const alias = {
  '@eosway/lodestar-runtime/node': src('../../packages/lodestar-runtime/src/node/index.ts'),
  '@eosway/lodestar-runtime': src('../../packages/lodestar-runtime/src/index.ts'),
  '@eosway/lodestar-spec': src('../../packages/lodestar-spec/src/index.ts'),
  '@eosway/lodestar-core': src('../../packages/lodestar-core/src/index.ts'),
  '@eosway/lodestar-capset': src('../../packages/lodestar-capset/src/index.ts'),
  '@eosway/lodestar-client': src('../../packages/lodestar-client/src/index.ts'),
  '@eosway/lodestar-persistence/sqlite': src('../../packages/lodestar-persistence/src/sqlite/index.ts'),
}

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          environment: 'node',
          include: ['test/unit/**/*.test.ts'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'contract-source',
          environment: 'node',
          include: ['test/contract/**/*.test.ts'],
          exclude: ['test/contract/artifact/**'],
          testTimeout: 20_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'contract-artifact',
          environment: 'node',
          include: ['test/contract/artifact/**/*.test.ts'],
        },
      },
      {
        resolve: {
          alias: {
            ...alias,
            '@eosway/lodestar-control': src('../../packages/lodestar-control/src/index.ts'),
          },
        },
        test: {
          name: 'integration',
          environment: 'node',
          include: ['test/integration/**/*.test.ts'],
          exclude: ['test/integration/external/**'],
          // integration 是真实 SQLite/HTTP/SSE/子进程/等待流程的层预算（按实测校准，非掩盖挂起）；超时仍失败并保留完整 diagnostics，如需更长须基于新实测评审。
          testTimeout: 30_000,
        },
      },
    ],
  },
})
