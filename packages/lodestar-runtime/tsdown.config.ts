import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/node/index.ts'],
  clean: true,
  dts: true,
  format: 'esm',
  platform: 'neutral',
  // node 子路径的包加载只在 Node 运行，显式声明避免 neutral 平台把内置模块当成未解析依赖
  deps: { neverBundle: [/^node:/] },
  fixedExtension: false,
})
