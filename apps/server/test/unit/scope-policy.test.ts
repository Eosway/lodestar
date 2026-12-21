import type { DataScopeEndpoint, DataScopeReport, UncoveredBinding } from '@eosway/lodestar-runtime'
import { describe, expect, it } from 'vitest'

import { readEnum, SCOPE_POLICY } from '../../src/env/index.js'
import { scopeLog } from '../../src/scope-policy.js'

function endpoint(name: string, dataScope?: 'actor' | 'global', member?: string): DataScopeEndpoint {
  return { name, method: 'GET', path: `/api/${name}`, ...(member === undefined ? {} : { member }), ...(dataScope === undefined ? {} : { dataScope }) }
}

function binding(tools: readonly string[], path: string, method = 'GET'): UncoveredBinding {
  return { tools, method, path }
}

function report(endpoints: readonly DataScopeEndpoint[], unsourced: readonly UncoveredBinding[] = []): DataScopeReport {
  return {
    endpoints,
    undeclared: endpoints.filter((item) => item.dataScope === undefined),
    global: endpoints.filter((item) => item.dataScope === 'global'),
    unsourced,
  }
}

describe('reading LODESTAR_SCOPE_POLICY', () => {
  const read = (raw: string | undefined) => readEnum({ LODESTAR_SCOPE_POLICY: raw }, SCOPE_POLICY)

  it('an unset value and an empty string both mean require', () => {
    expect(read(undefined)).toBe('require')
    expect(read('')).toBe('require')
    expect(read('   ')).toBe('require')
  })

  it('only require and off are accepted, ignoring case and whitespace', () => {
    expect(read('require')).toBe('require')
    expect(read(' REQUIRE ')).toBe('require')
    expect(read('off')).toBe('off')
  })

  it('an illegal value returns undefined for the caller to exit on', () => {
    // 旧的 enforce/ignore 不再合法：一个抛错的策略不可能真跑过。
    expect(read('enforce')).toBeUndefined()
    expect(read('ignore')).toBeUndefined()
    expect(read('true')).toBeUndefined()
  })
})

describe('scopeLog', () => {
  it('an undeclared endpoint logs a warning that names the count', () => {
    const entry = scopeLog(report([endpoint('pipeHistory'), endpoint('deviceTypes', 'global')]))

    expect(entry.level).toBe('warn')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 1, unsourcedCount: 0, unsourced: [], global: ['deviceTypes'] })
    expect(entry.message).toContain('1 个端点未声明 dataScope')
    expect(entry.message).toContain('业务后端')
  })

  it('a binding path covered by no source is counted and worded separately, never folded into undeclared endpoints', () => {
    const entry = scopeLog(
      report([endpoint('dictTypes', 'global')], [binding(['alarm.query'], '/api/alert/data/list'), binding(['pipe.history'], '/api/pipeHistory')])
    )

    expect(entry.level).toBe('warn')
    expect(entry.fields.undeclared).toBe(0)
    expect(entry.fields.unsourcedCount).toBe(2)
    expect(entry.fields.unsourced).toEqual(['alarm.query → GET /api/alert/data/list', 'pipe.history → GET /api/pipeHistory'])
    expect(entry.message).toContain('2 个出站端点没有被任何 source 覆盖')
    // 混成一类会让人去给端点补 dataScope，而真正缺的是 sources 里的一行。
    expect(entry.message).not.toContain('个端点未声明 dataScope')
  })

  it('both defects are reported and counted separately when they coexist', () => {
    const entry = scopeLog(report([endpoint('pipeHistory')], [binding(['alarm.query'], '/api/alert/data/list', 'POST')]))

    expect(entry.fields.undeclared).toBe(1)
    expect(entry.fields.unsourcedCount).toBe(1)
    expect(entry.message).toContain('1 个端点未声明 dataScope')
    expect(entry.message).toContain('1 个出站端点没有被任何 source 覆盖')
    expect(entry.fields.unsourced).toEqual(['alarm.query → POST /api/alert/data/list'])
  })

  it('one endpoint used by several tools lists all of them in the log', () => {
    const entry = scopeLog(report([], [binding(['alarm.query', 'alarm.list'], '/api/alert/data/list')]))

    expect(entry.fields.unsourced).toEqual(['alarm.query、alarm.list → GET /api/alert/data/list'])
  })

  it('with everything declared the level drops to info and all global endpoints are listed', () => {
    const entry = scopeLog(report([endpoint('accountAlarms', 'actor'), endpoint('dictTypes', 'global')]))

    expect(entry.level).toBe('info')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 0, unsourcedCount: 0, unsourced: [], global: ['dictTypes'] })
    expect(entry.message).toContain('已全部声明')
  })

  it('index-layer endpoints carry the member directory so identically named entries do not hide each other', () => {
    const entry = scopeLog(report([endpoint('dictTypes', 'global', 'alarm'), endpoint('dictTypes', 'global', 'pump')]))

    expect(entry.fields.global).toEqual(['alarm:dictTypes', 'pump:dictTypes'])
  })

  it('with no endpoints nothing is reported as undeclared and the level stays info', () => {
    const entry = scopeLog(report([]))

    expect(entry.level).toBe('info')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 0, unsourcedCount: 0, unsourced: [], global: [] })
  })
})
