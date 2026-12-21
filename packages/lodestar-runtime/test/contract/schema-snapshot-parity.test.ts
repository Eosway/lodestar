import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { schemas } from '../support/unit/schemas.js'

const schemaFile = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../lodestar-spec/src/schemas/${name}.schema.json`, import.meta.url)), 'utf8')) as unknown

describe('schema snapshot parity', () => {
  it('keeps the pure in-memory unit schema snapshot identical to the spec schema files', () => {
    expect(schemas).toEqual({ capset: schemaFile('capset'), tool: schemaFile('tool'), binding: schemaFile('binding') })
  })
})
