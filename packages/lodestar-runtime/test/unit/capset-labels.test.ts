import { describe, expect, it } from 'vitest'

import { bindingLabel, endpointLabel } from '../../src/index.js'

/**
 * 两个标签函数是包根公开面：外部会传进来退化输入。
 *
 * 这里的用例只钉「退化输入不产出坏标签」——正常形状由装载错误与启动日志的用例钉住
 * （`compile-capset.test.ts` 与 server 的 `scope-policy.test.ts` 用的是同一条字面量）。
 */
describe('诊断标签', () => {
  it('endpointLabel 把空成员目录当成没有成员目录', () => {
    expect(endpointLabel({ name: 'dictTypes', method: 'GET', path: '/api/dict/types', member: 'alarm' })).toBe('alarm:dictTypes')
    expect(endpointLabel({ name: 'dictTypes', method: 'GET', path: '/api/dict/types', member: '' })).toBe('dictTypes')
    expect(endpointLabel({ name: 'dictTypes', method: 'GET', path: '/api/dict/types' })).toBe('dictTypes')
  })

  it('bindingLabel 没有工具时只输出端点，不留下前导箭头', () => {
    expect(bindingLabel({ tools: [], method: 'GET', path: '/api/alert/data/list' })).toBe('GET /api/alert/data/list')
    expect(bindingLabel({ tools: [], method: 'GET', path: '/api/alert/data/list', member: 'alarm' })).toBe('GET /api/alert/data/list')
  })

  it('bindingLabel 带工具时逐项加成员前缀，并用箭头接端点', () => {
    expect(bindingLabel({ tools: ['alarm.query', 'alarm.list'], method: 'GET', path: '/api/alert/data/list' })).toBe(
      'alarm.query、alarm.list → GET /api/alert/data/list'
    )
    expect(bindingLabel({ tools: ['query'], method: 'POST', path: '/api/alert/data/x', member: 'alarm' })).toBe('alarm:query → POST /api/alert/data/x')
    expect(bindingLabel({ tools: ['query'], method: 'POST', path: '/api/alert/data/x', member: '' })).toBe('query → POST /api/alert/data/x')
  })
})
