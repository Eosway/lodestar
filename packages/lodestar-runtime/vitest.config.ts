import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

/** 将 workspace 依赖解析到源码，测试不依赖构建产物。 */
const alias = {
  '@eosway/lodestar-spec': src('../lodestar-spec/src/index.ts'),
  '@eosway/lodestar-core': src('../lodestar-core/src/index.ts'),
  '@eosway/lodestar-capset': src('../lodestar-capset/src/index.ts'),
  '@eosway/lodestar-runtime': src('./src/index.ts'),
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
        resolve: { alias },
        test: {
          name: 'integration',
          environment: 'node',
          include: ['test/integration/**/*.test.ts'],
        },
      },
    ],
  },
})
