import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, type CapsetFiles } from '../../../../src/index.js'

import { schemas } from '../../../support/unit/schemas.js'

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

const queryBinding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

const manifest = {
  name: 'water-alarm',
  version: '1.0.0',
  requiresKernel: '^1.0.0',
  capabilities: { supported: ['alarm.query'] },
}

const files = (patch: Partial<CapsetFiles> = {}): CapsetFiles => ({
  manifest,
  tools: { 'alarm.query.json': queryTool },
  bindings: { 'alarm.query.json': queryBinding },
  ...patch,
})

describe('ui.chart paths', () => {
  const withChart = (chart: unknown): Record<string, unknown> => ({ ...queryTool, ui: { chart } })

  it('loads a chart whose x and y paths parse, and keeps the hint on the compiled manifest', () => {
    const chart = { kind: 'line', x: '$.at', series: [{ name: '压力', y: '$.value' }] }
    const capset = compileCapset(files({ tools: { 'alarm.query.json': withChart(chart) } }), schemas)

    expect(capset.registry.get('alarm.query')?.manifest.ui).toEqual({ chart })
  })

  it('rejects an x path the renderer could never resolve, pointing at /ui/chart/x', () => {
    const attempt = () =>
      compileCapset(files({ tools: { 'alarm.query.json': withChart({ kind: 'line', x: 'at', series: [{ name: '压力', y: '$.value' }] }) } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({ file: 'tools/alarm.query.json', path: '/ui/chart/x' })
      expect(issues[0]?.message).toContain('ui.chart.x')
      expect(issues[0]?.message).toContain('必须以 $ 开头')
    }
  })

  it('rejects a series y path and names the index, so a chart with eight series is still locatable', () => {
    const attempt = () =>
      compileCapset(
        files({
          tools: {
            'alarm.query.json': withChart({
              kind: 'line',
              x: '$.at',
              series: [
                { name: '压力', y: '$.pressure' },
                { name: '流量', y: '$.flow[0].value' },
              ],
            }),
          },
        }),
        schemas
      )

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({ path: '/ui/chart/series/1/y' })
      expect(issues[0]?.message).toContain('ui.chart.series[1].y')
    }
  })

  it('rejects a kind that is not one of the four supported shapes, naming the allowed ones', () => {
    const attempt = () =>
      compileCapset(files({ tools: { 'alarm.query.json': withChart({ kind: 'radar', x: '$.at', series: [{ name: '压力', y: '$.value' }] }) } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      // 工具被 schema 判非法后不再进注册表，于是还会连带报「能力没有工具」「绑定找不到工具」。
      // 这里只钉那条内容性的：kind 的 enum 失败。
      const kindIssue = issues.find((item) => item.path === '/ui/chart/kind')
      expect(kindIssue).toMatchObject({ file: 'tools/alarm.query.json' })
      expect(kindIssue?.message).toContain('line')
      expect(kindIssue?.message).toContain('pie')
      expect(kindIssue?.message).toContain('scatter')
    }
  })

  it('loads a scatter whose x is a numeric column, one point per x', () => {
    const chart = {
      kind: 'scatter',
      x: '$.flow',
      series: [
        { name: '压力', y: '$.pressure' },
        { name: '功率', y: '$.power' },
      ],
    }
    const capset = compileCapset(files({ tools: { 'alarm.query.json': withChart(chart) } }), schemas)

    expect(capset.registry.get('alarm.query')?.manifest.ui).toEqual({ chart })
  })

  it('rejects a pie chart with more than one series, pointing at /ui/chart/series', () => {
    const attempt = () =>
      compileCapset(
        files({
          tools: {
            'alarm.query.json': withChart({
              kind: 'pie',
              x: '$.at',
              series: [
                { name: '压力', y: '$.pressure' },
                { name: '流量', y: '$.flow' },
              ],
            }),
          },
        }),
        schemas
      )

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({ file: 'tools/alarm.query.json', path: '/ui/chart/series' })
      expect(issues[0]?.message).toBe('ui.chart.series: a pie chart takes exactly one series, got 2')
    }
  })

  it('accepts a pie chart with exactly one series, where x is the label and y the value', () => {
    const chart = { kind: 'pie', x: '$.at', series: [{ name: '告警级别', y: '$.count' }] }
    const capset = compileCapset(files({ tools: { 'alarm.query.json': withChart(chart) } }), schemas)

    expect(capset.registry.get('alarm.query')?.manifest.ui).toEqual({ chart })
  })
})
