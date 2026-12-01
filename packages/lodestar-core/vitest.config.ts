import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url))

/** 将 workspace 依赖解析到源码，测试不依赖构建产物。 */
export default defineConfig({
  resolve: {
    alias: {
      '@eosway/lodestar-spec': src('../lodestar-spec/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
  },
})
