import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * Process-level fault-injection child entrypoint: loads the TypeScript runner through Vite SSR without writing dist.
 * 崩溃点由 runner 内 process.kill(process.pid, 'SIGKILL') 真实触发。
 */
const require = createRequire(import.meta.resolve('vitest'))
const viteEntry = require.resolve('vite')
const { createServer } = await import(pathToFileURL(viteEntry).href)

const here = dirname(fileURLToPath(import.meta.url))
const serverDir = resolve(here, '../../..')
const repoRoot = resolve(serverDir, '../..')
const packages = resolve(repoRoot, 'packages')
const alias = {
  '@eosway/lodestar-runtime/node': resolve(packages, 'lodestar-runtime/src/node/index.ts'),
  '@eosway/lodestar-runtime': resolve(packages, 'lodestar-runtime/src/index.ts'),
  '@eosway/lodestar-spec': resolve(packages, 'lodestar-spec/src/index.ts'),
  '@eosway/lodestar-core': resolve(packages, 'lodestar-core/src/index.ts'),
  '@eosway/lodestar-capset': resolve(packages, 'lodestar-capset/src/index.ts'),
  '@eosway/lodestar-client': resolve(packages, 'lodestar-client/src/index.ts'),
  '@eosway/lodestar-persistence/sqlite': resolve(packages, 'lodestar-persistence/src/sqlite/index.ts'),
}
const vite = await createServer({
  configFile: false,
  root: repoRoot,
  logLevel: 'silent',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false },
  resolve: { alias },
  optimizeDeps: { noDiscovery: true },
})
try {
  const scenario = JSON.parse(process.argv[2] ?? '{}')
  const runner = await vite.ssrLoadModule(resolve(serverDir, 'test/support/integration/crash-runner.ts').replace(/\\/g, '/'))
  await runner.runCrashScenario(scenario)
} catch (error) {
  process.stderr.write(`CRASH_CHILD_ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(3)
} finally {
  await vite.close()
}
