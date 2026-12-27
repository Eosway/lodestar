import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

/**
 * 将 workspace 依赖解析到源码，测试不依赖构建产物。
 *
 * `@eosway/lodestar-client/contract` 已退役，不再提供源码 alias；测试若再导入旧子路径应按
 * 无法解析失败，而不是被前缀 alias 静默改写。
 */
const alias = [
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
