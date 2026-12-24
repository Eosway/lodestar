import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: 'src/sqlite/index.ts' },
  clean: true,
  dts: true,
  format: 'esm',
  platform: 'node',
  fixedExtension: false,
})
