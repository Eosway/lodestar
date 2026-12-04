import type { DataScopeEndpoint, DataScopeReport, UncoveredBinding } from '@eosway/lodestar-runtime'
import { describe, expect, it } from 'vitest'

import { parseScopePolicy, scopeLog } from '../src/scope-policy.js'

function report(endpoints: readonly DataScopeEndpoint[], unsourced: readonly UncoveredBinding[] = []): DataScopeReport {
  return {
    endpoints,
    undeclared: endpoints.filter((endpoint) => endpoint.dataScope === undefined),
    global: endpoints.filter((endpoint) => endpoint.dataScope === 'global'),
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
    const entry = scopeLog(
      report([
        { name: 'pipeHistory', path: '/api/pipeHistory' },
        { name: 'deviceTypes', path: '/api/dict/types', dataScope: 'global' },
      ])
    )

    expect(entry.level).toBe('warn')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 1, unsourced: [], global: ['deviceTypes'] })
    expect(entry.message).toContain('1 个端点未声明 dataScope')
    expect(entry.message).toContain('业务后端')
  })

  it('出站路径没有声明也计入未声明，并列出是哪条路径', () => {
    const entry = scopeLog(
      report(
        [{ name: 'dictTypes', path: '/api/dict/types', dataScope: 'global' }],
        [
          { tool: 'alarm.query', path: '/api/alert/data/list' },
          { tool: 'pipe.history', path: '/api/pipeHistory' },
        ]
      )
    )

    expect(entry.level).toBe('warn')
    expect(entry.fields.undeclared).toBe(2)
    expect(entry.fields.unsourced).toEqual(['alarm.query → /api/alert/data/list', 'pipe.history → /api/pipeHistory'])
    expect(entry.message).toContain('2 个端点未声明 dataScope')
  })

  it('未声明端点数与未声明路径数合起来算，不重复计数', () => {
    const entry = scopeLog(report([{ name: 'pipeHistory', path: '/api/pipeHistory' }], [{ tool: 'alarm.query', path: '/api/alert/data/list' }]))

    expect(entry.fields.undeclared).toBe(2)
  })

  it('全部声明时降为 info，并列出所有 global 端点', () => {
    const entry = scopeLog(
      report([
        { name: 'accountAlarms', path: '/api/alert/data/list', dataScope: 'actor' },
        { name: 'dictTypes', path: '/api/dict/types', dataScope: 'global' },
      ])
    )

    expect(entry.level).toBe('info')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 0, unsourced: [], global: ['dictTypes'] })
    expect(entry.message).toContain('已全部声明')
  })

  it('装配层的端点在日志里带成员目录，避免同名单互相盖住', () => {
    const entry = scopeLog(
      report([
        { name: 'dictTypes', path: '/api/dict/types', member: 'alarm', dataScope: 'global' },
        { name: 'dictTypes', path: '/api/dict/types', member: 'pump', dataScope: 'global' },
      ])
    )

    expect(entry.fields.global).toEqual(['alarm:dictTypes', 'pump:dictTypes'])
  })

  it('没有端点时不报未声明，仍是 info', () => {
    const entry = scopeLog(report([]))

    expect(entry.level).toBe('info')
    expect(entry.fields).toEqual({ dimension: 'dataScope', undeclared: 0, unsourced: [], global: [] })
  })
})
