import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

/**
 * 将 workspace 依赖解析到源码，测试不依赖构建产物。
 *
 * 必须用数组形式且**子路径排在裸路径之前**：Vite 的 alias 是前缀替换，若先命中
 * `@eosway/lodestar-client`，`@eosway/lodestar-client/contract` 会被替换成
 * `<...>/index.ts/contract` 这种不存在的路径。
 */
const alias = [
  { find: '@eosway/lodestar-client/contract', replacement: src('../lodestar-client/src/contract.ts') },
  { find: '@eosway/lodestar-client', replacement: src('../lodestar-client/src/index.ts') },
  { find: '@eosway/lodestar-vue', replacement: src('./src/index.ts') },
  { find: '@eosway/lodestar-spec', replacement: src('../lodestar-spec/src/index.ts') },
]

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          environment: 'happy-dom',
          include: ['test/unit/**/*.test.ts'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'contract',
          environment: 'happy-dom',
          include: ['test/contract/**/*.test.ts'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'integration',
          environment: 'happy-dom',
          include: ['test/integration/**/*.test.ts'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'examples',
          environment: 'happy-dom',
          include: ['test/examples/**/*.test.ts'],
        },
      },
    ],
  },
})
