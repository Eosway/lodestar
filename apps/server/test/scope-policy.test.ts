import type { DataScopeEndpoint, DataScopeReport, UncoveredBinding } from '@eosway/lodestar-runtime'
import { describe, expect, it } from 'vitest'

import { parseScopePolicy, scopeLog } from '../src/scope-policy.js'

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

describe('parseScopePolicy', () => {
  it('缺省与空串都按 require 处理', () => {
    expect(parseScopePolicy(undefined)).toBe('require')
    expect(parseScopePolicy('')).toBe('require')
    expect(parseScopePolicy('   ')).toBe('require')
  })

  it('只接受 require 与 off，大小写与空白不影响', () => {
    expect(parseScopePolicy('require')).toBe('require')
    expect(parseScopePolicy(' REQUIRE ')).toBe('require')
    expect(parseScopePolicy('off')).toBe('off')
  })

  it('非法取值返回 undefined，由调用方退出', () => {
    // 旧的 enforce/ignore 不再合法：一个抛错的策略不可能真跑过。
    expect(parseScopePolicy('enforce')).toBeUndefined()
    expect(parseScopePolicy('ignore')).toBeUndefined()
    expect(parseScopePolicy('true')).toBeUndefined()
  })
})

describe('scopeLog', () => {
  it('有未声明端点时用 warn，并点出数量', () => {
    const entry = scopeLog(report([endpoint('pipeHistory'), endpoint('deviceTypes', 'global')]))

    expect(entry.level).toBe('warn')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 1, unsourcedCount: 0, unsourced: [], global: ['deviceTypes'] })
    expect(entry.message).toContain('1 个端点未声明 dataScope')
    expect(entry.message).toContain('业务后端')
  })

  it('出站端点没被任何 source 覆盖：单独计数、单独表述，不混进「未声明端点」', () => {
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

  it('两类缺陷同时存在时分开表述，各报各的数', () => {
    const entry = scopeLog(report([endpoint('pipeHistory')], [binding(['alarm.query'], '/api/alert/data/list', 'POST')]))

    expect(entry.fields.undeclared).toBe(1)
    expect(entry.fields.unsourcedCount).toBe(1)
    expect(entry.message).toContain('1 个端点未声明 dataScope')
    expect(entry.message).toContain('1 个出站端点没有被任何 source 覆盖')
    expect(entry.fields.unsourced).toEqual(['alarm.query → POST /api/alert/data/list'])
  })

  it('同一端点被多个工具引用时，日志里列出全部工具', () => {
    const entry = scopeLog(report([], [binding(['alarm.query', 'alarm.list'], '/api/alert/data/list')]))

    expect(entry.fields.unsourced).toEqual(['alarm.query、alarm.list → GET /api/alert/data/list'])
  })

  it('全部声明时降为 info，并列出所有 global 端点', () => {
    const entry = scopeLog(report([endpoint('accountAlarms', 'actor'), endpoint('dictTypes', 'global')]))

    expect(entry.level).toBe('info')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 0, unsourcedCount: 0, unsourced: [], global: ['dictTypes'] })
    expect(entry.message).toContain('已全部声明')
  })

  it('装配层的端点在日志里带成员目录，避免同名单互相盖住', () => {
    const entry = scopeLog(report([endpoint('dictTypes', 'global', 'alarm'), endpoint('dictTypes', 'global', 'pump')]))

    expect(entry.fields.global).toEqual(['alarm:dictTypes', 'pump:dictTypes'])
  })

  it('没有端点时不报未声明，仍是 info', () => {
    const entry = scopeLog(report([]))

    expect(entry.level).toBe('info')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 0, unsourcedCount: 0, unsourced: [], global: [] })
  })
})
