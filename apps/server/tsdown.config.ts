import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/main.ts', 'src/smoke.ts', 'src/smoke-agent.ts'],
  clean: true,
  dts: false,
  format: 'esm',
  platform: 'node',
  fixedExtension: false,
})
