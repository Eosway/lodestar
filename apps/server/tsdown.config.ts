import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/main.ts', 'src/dev/smoke.ts'],
  clean: true,
  dts: false,
  format: 'esm',
  platform: 'node',
  fixedExtension: false,
})
