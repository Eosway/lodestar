import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/main.ts', 'src/dev/smoke.ts', 'src/governed.ts'],
  clean: true,
  dts: false,
  format: 'esm',
  platform: 'node',
  fixedExtension: false,
})
