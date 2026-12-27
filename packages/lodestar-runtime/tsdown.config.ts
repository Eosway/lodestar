import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  clean: true,
  dts: true,
  format: 'esm',
  platform: 'neutral',
  // 运行时仍包含仅 Node 使用的加密/缓冲模块，neutral 平台显式声明内置模块为外部依赖
  deps: { neverBundle: [/^node:/] },
  fixedExtension: false,
})
