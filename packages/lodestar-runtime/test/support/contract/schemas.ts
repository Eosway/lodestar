import { readFileSync } from 'node:fs'

import type { SchemaSet } from '@eosway/lodestar-capset'

export const schemas: SchemaSet = {
  capset: JSON.parse(readFileSync(new URL('../../../../lodestar-spec/src/schemas/capset.schema.json', import.meta.url), 'utf8')) as object,
  tool: JSON.parse(readFileSync(new URL('../../../../lodestar-spec/src/schemas/tool.schema.json', import.meta.url), 'utf8')) as object,
  binding: JSON.parse(readFileSync(new URL('../../../../lodestar-spec/src/schemas/binding.schema.json', import.meta.url), 'utf8')) as object,
}
