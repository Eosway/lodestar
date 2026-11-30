import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/smoke.ts'],
  clean: true,
  dts: false,
  format: 'esm',
  platform: 'node',
  fixedExtension: false,
})
