import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { UiChartHint } from '@eosway/lodestar-spec'

import {
  CHART_MAX_BYTES,
  CHART_MAX_POINTS,
  CHART_MAX_POINT_CHARS,
  CHART_MAX_SERIES,
  EventTranslator,
  MemoryAuditSink,
  ToolRegistry,
  chartHintOf,
  projectChart,
  runTool,
  toAgentTool,
  type RuntimeContext,
  type TransportRequest,
} from '../src/index.js'

const dailyChart: UiChartHint = {
  kind: 'line',
  title: '近三日告警数',
  x: '$.result.days[*].date',
  series: [{ name: '告警数', y: '$.result.days[*].count' }],
  xLabel: '日期',
  yLabel: '条',
}

describe('projectChart', () => {
  it('projects the declared paths into a bounded payload', () => {
    const data = {
      result: {
        days: [
          { date: '12-01', count: 3 },
          { date: '12-02', count: 5 },
        ],
      },
    }
    expect(projectChart(data, dailyChart)).toEqual({
      kind: 'line',
      title: '近三日告警数',
      x: ['12-01', '12-02'],
      series: [{ name: '告警数', y: [3, 5] }],
      xLabel: '日期',
      yLabel: '条',
    })
  })

  it('turns numeric strings into numbers, because the backend sends "790.00"', () => {
    const data = {
      result: {
        days: [
          { date: '12-01', count: '790.00' },
          { date: '12-02', count: ' 12 ' },
        ],
      },
    }
    expect(projectChart(data, dailyChart)?.series[0]?.y).toEqual([790, 12])
  })

  it('keeps a non-numeric cell as null instead of inventing a zero', () => {
    const data = {
      result: {
        days: [
          { date: '12-01', count: '-' },
          { date: '12-02', count: null },
          { date: '12-03', count: true },
        ],
      },
    }
    expect(projectChart(data, dailyChart)?.series[0]?.y).toEqual([null, null, null])
  })

  it('pads a short series with null and trims a long one, following the axis', () => {
    const chart: UiChartHint = {
      kind: 'bar',
      x: '$.result.days[*].date',
      series: [
        { name: 'short', y: '$.short[*]' },
        { name: 'long', y: '$.long[*]' },
      ],
    }
    const data = { result: { days: [{ date: 'a' }, { date: 'b' }, { date: 'c' }] }, short: [1], long: [1, 2, 3, 4, 5] }
    expect(projectChart(data, chart)?.series).toEqual([
      { name: 'short', y: [1, null, null] },
      { name: 'long', y: [1, 2, 3] },
    ])
  })

  it('takes an array field directly when the path points at the array itself', () => {
    const chart: UiChartHint = { kind: 'bar', x: '$.result.labels', series: [{ name: 'v', y: '$.result.values' }] }
    const data = { result: { labels: ['x', 'y'], values: [1, 2] } }
    expect(projectChart(data, chart)).toMatchObject({ x: ['x', 'y'], series: [{ name: 'v', y: [1, 2] }] })
  })

  it('truncates past the point limit and says so', () => {
    // 点数写死 205、期望写死 200：两边都用常量的话，改上限会连着用例一起动，等于没测。
    const xs = Array.from({ length: 205 }, (_, index) => `d${index}`)
    const data = { result: { labels: xs, values: xs.map((_, index) => index) } }
    const chart: UiChartHint = { kind: 'line', x: '$.result.labels', series: [{ name: 'v', y: '$.result.values' }] }

    const projected = projectChart(data, chart)
    expect(projected?.x).toHaveLength(200)
    expect(projected?.series[0]?.y).toHaveLength(200)
    expect(projected?.x.at(-1)).toBe('d199')
    expect(projected?.truncated).toBe(true)
  })

  it('does not mark a chart truncated when it fits exactly', () => {
    const xs = Array.from({ length: 200 }, (_, index) => index)
    const chart: UiChartHint = { kind: 'line', x: '$.labels', series: [{ name: 'v', y: '$.values' }] }
    expect(projectChart({ labels: xs, values: xs }, chart)?.truncated).toBeUndefined()
  })

  it('states its own bounds so a change to them cannot pass unnoticed', () => {
    expect(CHART_MAX_POINTS).toBe(200)
    expect(CHART_MAX_SERIES).toBe(8)
    expect(CHART_MAX_POINT_CHARS).toBe(64)
    expect(CHART_MAX_BYTES).toBe(32768)
  })

  it('keeps a chart with 10万-character labels under the byte budget by dropping points from the tail', () => {
    // 真机形状：横轴标签来自上游单元格，长度不受控。200 点 × 10 万汉字。
    const labels = Array.from({ length: 200 }, (_, index) => `${'中'.repeat(100_000)}${index}`)
    const chart: UiChartHint = { kind: 'line', x: '$.labels', series: [{ name: 'v', y: '$.values' }] }

    const projected = projectChart({ labels, values: labels.map((_, index) => index) }, chart)
    const bytes = Buffer.byteLength(JSON.stringify(projected), 'utf8')

    expect(projected).toBeDefined()
    expect(bytes).toBeLessThanOrEqual(32768)
    expect(projected?.truncated).toBe(true)
    // 保留的是**前**若干点：最后一个点是被丢掉的，不是第一个。
    expect(projected?.x.length).toBeGreaterThan(0)
    expect(projected?.x.length).toBeLessThan(200)
    expect(projected?.x[0]).toBe('中'.repeat(64))
    expect(projected?.series[0]?.y).toHaveLength(projected?.x.length ?? 0)
  })

  it('keeps the first eight series when the asset declares forty', () => {
    const xs = Array.from({ length: 3 }, (_, index) => `d${index}`)
    const data: Record<string, unknown> = { labels: xs }
    for (let index = 0; index < 40; index += 1) data[`v${index}`] = [index, index + 1, index + 2]
    const chart: UiChartHint = {
      kind: 'line',
      x: '$.labels',
      series: Array.from({ length: 40 }, (_, index) => ({ name: `s${index}`, y: `$.v${index}` })),
    }

    const projected = projectChart(data, chart)

    expect(projected?.series).toHaveLength(8)
    expect(projected?.series.map((entry) => entry.name)).toStrictEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'])
  })

  it('truncates an over-long axis label to 64 code points instead of splitting an emoji', () => {
    const label = `🔧${'中'.repeat(99)}`
    const chart: UiChartHint = { kind: 'line', x: '$.labels', series: [{ name: 'v', y: '$.values' }] }

    const projected = projectChart({ labels: [label], values: [1] }, chart)
    const kept = projected?.x[0] as string

    // 100 个码点截到 64：不是 64 个 UTF-16 单元（否则 emoji 会被拆成半个）。
    expect(Array.from(kept)).toHaveLength(64)
    expect(Array.from(kept)[0]).toBe('🔧')
    expect(kept).toBe(Array.from(label).slice(0, 64).join(''))
  })

  it('refuses a chart whose axis path misses, rather than drawing nothing', () => {
    expect(projectChart({ result: { days: [] } }, { ...dailyChart, x: '$.result.missing[*].date' })).toBeUndefined()
  })

  it('refuses a chart whose axis holds something unplottable', () => {
    const data = { result: { days: [{ date: { at: 1 }, count: 1 }] } }
    expect(projectChart(data, dailyChart)).toBeUndefined()
  })

  it('refuses a chart whose series path misses', () => {
    expect(projectChart({ result: { days: [{ date: 'a', count: 1 }] } }, { ...dailyChart, series: [{ name: 'x', y: '$.result.nope[*]' }] })).toBeUndefined()
  })

  it('refuses a declaration with no series at all', () => {
    expect(projectChart({ result: { days: [{ date: 'a' }] } }, { ...dailyChart, series: [] })).toBeUndefined()
  })

  it('refuses a malformed path without throwing', () => {
    expect(projectChart({ a: 1 }, { ...dailyChart, x: 'not-a-path' })).toBeUndefined()
  })

  it('plots a scatter whose x column is all numeric, including numeric strings', () => {
    const chart: UiChartHint = { kind: 'scatter', x: '$.result[*].flow', series: [{ name: '压力', y: '$.result[*].pressure' }] }
    const data = {
      result: [
        { flow: '13.59', pressure: 0.42 },
        { flow: 20, pressure: 0.5 },
      ],
    }

    const projected = projectChart(data, chart)

    // 字符串数字在这里就转成 number：散点的 x 参与坐标，不是标签。
    expect(projected?.x).toEqual([13.59, 20])
    expect(projected?.series).toEqual([{ name: '压力', y: [0.42, 0.5] }])
  })

  it('refuses a scatter whose x column mixes in a label: a category axis would space the points evenly', () => {
    const chart: UiChartHint = { kind: 'scatter', x: '$.result[*].at', series: [{ name: '压力', y: '$.result[*].pressure' }] }
    const data = {
      result: [
        // 数值在前、标签在后：这样「只看第一个」的实现会放过它，用例才有判别力。
        { at: 20, pressure: 0.42 },
        { at: '2026-07-17 00:00:00', pressure: 0.5 },
      ],
    }

    expect(projectChart(data, chart)).toBeUndefined()
  })

  it('refuses a scatter whose x column holds a null, instead of dropping the point', () => {
    const chart: UiChartHint = { kind: 'scatter', x: '$.result[*].flow', series: [{ name: '压力', y: '$.result[*].pressure' }] }
    const data = {
      result: [
        { flow: 13.59, pressure: 0.42 },
        { flow: null, pressure: 0.5 },
      ],
    }

    expect(projectChart(data, chart)).toBeUndefined()
  })

  it('keeps the same data drawable as a line: the numeric rule applies to scatter only', () => {
    const chart: UiChartHint = { kind: 'line', x: '$.result[*].at', series: [{ name: '压力', y: '$.result[*].pressure' }] }
    const data = {
      result: [
        { at: '2026-07-17 00:00:00', pressure: 0.42 },
        { at: 20, pressure: 0.5 },
      ],
    }

    // 标签轴照常出图：line/bar 的 x 是「第几个」，不需要数值。
    expect(projectChart(data, chart)?.x).toEqual(['2026-07-17 00:00:00', 20])
  })
})

describe('chartHintOf', () => {
  it('reads a well-formed hint out of the open ui object', () => {
    expect(chartHintOf({ card: 'table', chart: dailyChart })).toEqual(dailyChart)
  })

  it('ignores ui without a chart, and a chart of the wrong shape', () => {
    expect(chartHintOf(undefined)).toBeUndefined()
    expect(chartHintOf({ card: 'table' })).toBeUndefined()
    expect(chartHintOf({ chart: { kind: 'line' } })).toBeUndefined()
    expect(chartHintOf({ chart: { kind: 'line', x: '$.a', series: [{ name: 'v' }] } })).toBeUndefined()
  })
})

describe('runTool carries the chart on tool.end', () => {
  const chartManifest = {
    name: 'alarm.trend',
    version: '1.0.0',
    title: '告警趋势',
    description: '按天统计告警条数。',
    domain: 'alarm',
    kind: 'business.query',
    granularity: 'C1',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: false },
    ui: { card: 'chart', chart: dailyChart },
  } as unknown as ToolManifest

  const binding = {
    tool: 'alarm.trend',
    request: {
      type: 'http',
      method: 'GET',
      path: '/api/alert/trend',
      extract: { rows: '$.result.days[*]' },
      successWhen: { path: '$.code', equals: 0 },
    },
  } as unknown as Binding

  function harness(manifest: ToolManifest): { readonly ctx: RuntimeContext; readonly requests: TransportRequest[] } {
    const requests: TransportRequest[] = []
    const ctx: RuntimeContext = {
      registry: new ToolRegistry().register({ manifest, binding }),
      transport: {
        async request(request) {
          requests.push(request)
          // 数值故意是字符串：真实后端就这么发。
          return {
            status: 200,
            data: {
              code: 0,
              result: {
                days: [
                  { date: '12-01', count: '790.00' },
                  { date: '12-02', count: '12' },
                ],
              },
            },
          }
        },
      },
      audit: new MemoryAuditSink(),
      actor: { id: 'u1', name: '张三', permissions: ['alarm:read'] },
      task: { id: 'task-1', status: 'Running', granularity: 'C3' },
      now: () => 1_000,
    }
    return { ctx, requests }
  }

  it('projects the declared chart from the raw response and keeps it off the audit row', async () => {
    const { ctx, requests } = harness(chartManifest)
    const result = await runTool(ctx, { tool: 'alarm.trend', args: {} })

    expect(result.ok).toBe(true)
    expect(requests).toHaveLength(1)
    if (!result.ok) return
    expect(result.chart).toEqual({
      kind: 'line',
      title: '近三日告警数',
      x: ['12-01', '12-02'],
      series: [{ name: '告警数', y: [790, 12] }],
      xLabel: '日期',
      yLabel: '条',
    })

    // 图表是给界面画的，不是审计载荷：审计行里没有它。
    const rows = (ctx.audit as MemoryAuditSink).all()
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0]!)).not.toContain('chart')
  })

  it('leaves the field out entirely when the asset declares no chart', async () => {
    const withoutChart = { ...(chartManifest as unknown as Record<string, unknown>), ui: { card: 'table' } }
    const { ctx } = harness(withoutChart as unknown as ToolManifest)
    const result = await runTool(ctx, { tool: 'alarm.trend', args: {} })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect('chart' in result).toBe(false)
  })

  it('reaches tool.end through the adapter and the translator', async () => {
    const { ctx } = harness(chartManifest)
    const translator = new EventTranslator({ runId: 'run-1', registry: ctx.registry })
    const agentTool = toAgentTool(ctx.registry.get('alarm.trend')!, ctx)

    const executed = await agentTool.execute('call-1', {})
    const events = translator.translate({
      type: 'tool_execution_end',
      toolName: 'alarm.trend',
      toolCallId: 'call-1',
      result: executed,
      isError: false,
      durationMs: 3,
    } as never)

    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({ ok: true, chart: { kind: 'line', x: ['12-01', '12-02'] } })
  })

  it('hands the same chart object to the recorder that tool.end carries', async () => {
    // 条目是历史重建的唯一来源：图不交给 recorder，重放就永远画不出来。
    // `toBe` 而不是 `toEqual`：两者必须同源，各算一份就会出现「实时有图、重放没有」。
    const recorded: unknown[] = []
    const { ctx } = harness(chartManifest)
    const withRecorder: RuntimeContext = {
      ...ctx,
      toolResultRecorder: {
        recordModelVisibleText(_id, _text, _bytes, _truncated, _projection, _timing, chart) {
          recorded.push(chart)
        },
      },
    }
    const agentTool = toAgentTool(ctx.registry.get('alarm.trend')!, withRecorder)

    const executed = await agentTool.execute('call-1', {})

    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toEqual({
      kind: 'line',
      title: '近三日告警数',
      x: ['12-01', '12-02'],
      series: [{ name: '告警数', y: [790, 12] }],
      xLabel: '日期',
      yLabel: '条',
    })
    expect(recorded[0]).toBe((executed.details as Record<string, unknown>).chart)
  })

  it('passes no chart for a failed call: there is no result to draw', async () => {
    const { ctx } = harness(chartManifest)
    const translator = new EventTranslator({ runId: 'run-1', registry: ctx.registry })
    const events = translator.translate({
      type: 'tool_execution_end',
      toolName: 'alarm.trend',
      toolCallId: 'call-1',
      result: { content: [{ type: 'text', text: 'INTERNAL: boom' }], details: { waitMs: 0, chart: dailyChart }, isError: true },
      isError: true,
      durationMs: 3,
    } as never)

    expect(events[0]?.payload).toMatchObject({ ok: false })
    expect('chart' in (events[0]?.payload as object)).toBe(false)
  })
})
