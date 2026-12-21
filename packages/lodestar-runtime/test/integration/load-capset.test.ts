import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { CapsetLoadError, type CapsetIssue } from '../../src/index.js'
import { loadCapset } from '../../src/node/index.js'
import { schemas } from '../support/contract/schemas.js'

const queryTool = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按条件查询报警。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
}

const binding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }
const manifest = { name: 'water-alarm', version: '1.0.0', requiresKernel: '^1.0.0', capabilities: { supported: ['alarm.query'] } }
const validFiles = { 'capset.json': manifest, 'tools/alarm.query.json': queryTool, 'bindings/alarm.query.json': binding }
const dirs: string[] = []

async function packDir(files: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'lodestar-capset-'))
  dirs.push(root)
  for (const [name, value] of Object.entries(files)) {
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  }
  return root
}

async function issuesOf(dir: string): Promise<readonly CapsetIssue[]> {
  try {
    await loadCapset({ dir, schemas })
  } catch (error) {
    if (error instanceof CapsetLoadError) return error.issues
    throw error
  }
  throw new Error('expected loadCapset to fail')
}

async function failureOf(dir: string): Promise<CapsetLoadError> {
  try {
    await loadCapset({ dir, schemas, dataScopePolicy: 'require' })
  } catch (error) {
    if (error instanceof CapsetLoadError) return error
    throw error
  }
  throw new Error('expected loadCapset to fail')
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

describe('loadCapset from disk', () => {
  it('loads a valid directory and reports malformed JSON as a structured issue without echo', async () => {
    const valid = await packDir(validFiles)
    const capset = await loadCapset({ dir: valid, schemas })
    expect(capset.manifest.name).toBe('water-alarm')
    expect(capset.registry.names()).toEqual(['alarm.query'])

    const broken = await packDir({ ...validFiles, 'tools/alarm.query.json': '{oops' })
    const issues = await issuesOf(broken)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ file: 'tools/alarm.query.json', path: '/' })
    expect(issues[0]?.message.trim().length).toBeGreaterThan(0)
  })

  it('keeps member origin and the dataScope inventory when require blocks an index load', async () => {
    const dir = await packDir({
      'capset.json': { name: 'water', version: '1.0.0', requiresKernel: '>=0.0.0', members: [{ dir: 'alarm' }] },
      'alarm/capset.json': { ...manifest, sources: { pipeHistory: { method: 'GET', path: '/api/pipeHistory' } } },
      'alarm/tools/alarm.query.json': queryTool,
      'alarm/bindings/alarm.query.json': binding,
    })
    const failure = await failureOf(dir)
    expect(failure.issues.length).toBeGreaterThan(0)
    expect(failure.issues.every((issue) => issue.source === 'alarm' && issue.file.length > 0 && issue.path.length > 0 && issue.message.trim().length > 0)).toBe(
      true
    )
    expect(failure.issues.some((issue) => issue.path === '/sources/pipeHistory/dataScope')).toBe(true)
    expect(failure.dataScopes?.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])
    expect(failure.message.trim().length).toBeGreaterThan(0)
  })
})
