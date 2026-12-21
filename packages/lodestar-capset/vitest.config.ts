import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

/** 将 workspace 依赖解析到源码，测试不依赖构建产物。 */
export default defineConfig({
  test: {
    projects: [
      {
        resolve: {
          alias: {
            '@eosway/lodestar-spec': src('../lodestar-spec/src/index.ts'),
            '@eosway/lodestar-core': src('../lodestar-core/src/index.ts'),
          },
        },
        test: {
          name: 'unit',
          environment: 'node',
          include: ['test/unit/**/*.test.ts'],
        },
      },
    ],
  },
})
