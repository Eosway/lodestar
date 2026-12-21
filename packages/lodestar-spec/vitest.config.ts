import { defineConfig } from 'vitest/config'

/** 测试层由目录与 project 显式收窄；external 目录不进入任何默认 project。 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['test/unit/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'contract',
          environment: 'node',
          include: ['test/contract/**/*.test.ts'],
        },
      },
    ],
  },
})
