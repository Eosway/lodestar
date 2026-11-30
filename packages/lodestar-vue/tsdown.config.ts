import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  clean: true,
  dts: true,
  format: 'esm',
  platform: 'neutral',
  deps: { neverBundle: ['vue', '@eosway/lodestar-client'] },
  fixedExtension: false,
})
