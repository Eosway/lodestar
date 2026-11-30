import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import type { SchemaSet } from '@eosway/lodestar-runtime'

const require = createRequire(import.meta.url)

function schemaDir(): string {
  const root = dirname(require.resolve('@eosway/lodestar-spec/package.json'))
  const built = join(root, 'dist', 'schemas')
  return existsSync(built) ? built : join(root, 'src', 'schemas')
}

function read(name: string): object {
  return JSON.parse(readFileSync(join(schemaDir(), name), 'utf8')) as object
}

/** 读取 \`lodestar-spec\` 自带的契约 Schema；优先构建产物，开发态回退到源码目录。 */
export function loadSchemas(): SchemaSet {
  return {
    capset: read('capset.schema.json'),
    tool: read('tool.schema.json'),
    binding: read('binding.schema.json'),
  }
}
