import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

const schemaDir = join(import.meta.dirname, '..', '..', 'src', 'schemas')

const load = (file: string): Record<string, unknown> => JSON.parse(readFileSync(join(schemaDir, file), 'utf8')) as Record<string, unknown>

const packSchema = load('capset.schema.json')

const ajv = new Ajv2020({ allErrors: true, strict: false })

describe('capset schema', () => {
  const validate = ajv.compile(packSchema)

  const asset = (patch: Record<string, unknown> = {}) => ({
    name: 'water-alarm',
    version: '1.0.0',
    requiresKernel: '>=0.0.0',
    capabilities: { supported: ['alarm.query'] },
    ...patch,
  })

  const index = (patch: Record<string, unknown> = {}) => ({
    name: 'water',
    version: '1.0.0',
    requiresKernel: '>=0.0.0',
    members: [{ dir: 'alarm' }],
    ...patch,
  })

  it('a minimal asset manifest passes', () => {
    expect(validate(asset())).toBe(true)
  })

  it('a source may declare dataScope, and still passes without one', () => {
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'actor' } } }))).toBe(true)
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'global' } } }))).toBe(true)
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list' } } }))).toBe(true)
  })

  it('source dataScope only accepts actor and global', () => {
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'tenant' } } }))).toBe(false)
  })

  it('an asset manifest without capabilities is rejected', () => {
    expect(validate({ name: 'water-alarm', version: '1.0.0', requiresKernel: '>=0.0.0' })).toBe(false)
  })

  it('an index manifest that only lists members passes', () => {
    expect(validate(index())).toBe(true)
    expect(validate(index({ members: [{ dir: 'alarm' }, { dir: 'pump', optional: true }] }))).toBe(true)
  })

  it('an index manifest cannot also declare capabilities or sources', () => {
    expect(validate(index({ capabilities: { supported: [] } }))).toBe(false)
    expect(validate(index({ sources: { list: { method: 'GET', path: '/api/list' } } }))).toBe(false)
  })

  it('an asset manifest cannot declare members', () => {
    expect(validate(asset({ members: [{ dir: 'alarm' }] }))).toBe(false)
  })

  it('an index manifest needs at least one member', () => {
    expect(validate(index({ members: [] }))).toBe(false)
  })

  it('a member dir must be a safe lowercase directory name', () => {
    expect(validate(index({ members: [{ dir: '../alarm' }] }))).toBe(false)
    expect(validate(index({ members: [{ dir: 'a/b' }] }))).toBe(false)
    expect(validate(index({ members: [{ dir: 'Alarm' }] }))).toBe(false)
  })

  it('an index manifest rejects unknown fields', () => {
    expect(validate(index({ tools: [] }))).toBe(false)
  })
})
