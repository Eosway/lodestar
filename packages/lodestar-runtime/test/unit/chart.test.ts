import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { CHART_MAX_BYTES, CHART_MAX_POINT_CHARS, CHART_MAX_POINTS, CHART_MAX_SERIES, chartHintOf, projectChart } from '../../src/index.js'

const line = { kind: 'line' as const, x: '$.x', series: [{ name: 'value', y: '$.y' }] }
const scatter = { kind: 'scatter' as const, x: '$.x', series: [{ name: 'value', y: '$.y' }] }
const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ t: `t-${index}`, v: index }))

describe('chart projection', () => {
  it('pins the point, series, label-length and byte limits', () => {
    expect(CHART_MAX_POINTS).toBe(200)
    expect(CHART_MAX_SERIES).toBe(8)
    expect(CHART_MAX_POINT_CHARS).toBe(64)
    expect(CHART_MAX_BYTES).toBe(32 * 1024)
  })

  it('projects a valid chart with optional labels and omits absent optional fields', () => {
    const withLabels = projectChart(
      { x: ['a', 'b'], y: [1, 2] },
      { kind: 'line', title: 'T', x: '$.x', series: [{ name: 'v', y: '$.y' }], xLabel: 'time', yLabel: 'value' }
    )
    expect(withLabels).toEqual({
      kind: 'line',
      title: 'T',
      x: ['a', 'b'],
      series: [{ name: 'v', y: [1, 2] }],
      xLabel: 'time',
      yLabel: 'value',
    })

    const minimal = projectChart({ x: ['a'], y: [1] }, line)
    expect(minimal).toEqual({ kind: 'line', x: ['a'], series: [{ name: 'value', y: [1] }] })
    expect('title' in (minimal ?? {})).toBe(false)
    expect('xLabel' in (minimal ?? {})).toBe(false)
    expect('yLabel' in (minimal ?? {})).toBe(false)
  })

  it('caps the default projection at 200 points and marks only over-limit output as truncated', () => {
    const chart = { kind: 'line' as const, x: '$.rows[*].t', series: [{ name: 'v', y: '$.rows[*].v' }] }
    const atBoundary = projectChart({ rows: rows(200) }, chart)
    expect(atBoundary?.x).toHaveLength(200)
    expect(atBoundary?.series[0]?.y).toHaveLength(200)
    expect(atBoundary?.truncated).toBeUndefined()

    const over = projectChart({ rows: rows(205) }, chart)
    expect(over?.x).toHaveLength(200)
    expect(over?.x[0]).toBe('t-0')
    expect(over?.x[199]).toBe('t-199')
    expect(over?.series[0]?.y).toHaveLength(200)
    expect(over?.series[0]?.y[0]).toBe(0)
    expect(over?.series[0]?.y[199]).toBe(199)
    expect(over?.truncated).toBe(true)
  })

  it('honors an explicit smaller point cap and rejects non-positive caps', () => {
    const chart = { kind: 'line' as const, x: '$.rows[*].t', series: [{ name: 'v', y: '$.rows[*].v' }] }
    const capped = projectChart({ rows: rows(10) }, chart, 5)
    expect(capped?.x).toEqual(['t-0', 't-1', 't-2', 't-3', 't-4'])
    expect(capped?.series[0]?.y).toEqual([0, 1, 2, 3, 4])
    expect(capped?.truncated).toBe(true)
    expect(projectChart({ rows: rows(10) }, chart, 0)).toBeUndefined()
    expect(projectChart({ rows: rows(10) }, chart, -1)).toBeUndefined()
  })

  it('caps series at 8 while keeping their order and rejects empty or missing-column series', () => {
    const columns = Array.from({ length: 10 }, (_, index) => [index + 1, index + 2, index + 3])
    const data = { x: ['a', 'b', 'c'], cols: Object.fromEntries(columns.map((values, index) => [`s${index}`, values])) }
    const chart = { kind: 'line' as const, x: '$.x', series: columns.map((_, index) => ({ name: `s${index}`, y: `$.cols.s${index}` })) }

    const capped = projectChart(data, chart)
    expect(capped?.series.map((entry) => entry.name)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'])
    expect(capped?.series).toHaveLength(8)
    expect(capped?.series[7]?.y).toEqual([8, 9, 10])

    expect(projectChart(data, { ...chart, series: [] })).toBeUndefined()
    expect(
      projectChart(data, {
        ...chart,
        series: [...chart.series.slice(0, 7), { name: 'missing', y: '$.cols.nope' }],
      })
    ).toBeUndefined()
  })

  it('trims axis labels by code point at 64 without splitting emoji and preserves numeric non-scatter axes', () => {
    const longAscii = 'a'.repeat(65)
    const longEmoji = '😀'.repeat(65)
    const payload = projectChart({ x: [longAscii, longEmoji, 'short'], y: [1, 2, 3] }, line)
    expect(payload?.x).toEqual(['a'.repeat(64), '😀'.repeat(64), 'short'])
    expect(Array.from(String(payload?.x[1])).length).toBe(64)

    const numeric = projectChart({ x: [1, 2, 3], y: [4, 5, 6] }, { kind: 'bar', x: '$.x', series: [{ name: 'v', y: '$.y' }] })
    expect(numeric?.x).toEqual([1, 2, 3])
  })

  it('accepts numeric and numeric-string scatter axes and converts them to numbers', () => {
    const payload = projectChart({ x: [1, '2.5', '  -3  '], y: [10, 20, 30] }, scatter)
    expect(payload?.kind).toBe('scatter')
    expect(payload?.x).toEqual([1, 2.5, -3])
    expect(payload?.series[0]?.y).toEqual([10, 20, 30])
  })

  it('rejects scatter axes that are not purely numeric without emitting a chart', () => {
    const invalidAxes: unknown[] = [
      ['2026-07-17', '2026-07-18'],
      [1, 'not-a-number'],
      [1, ''],
      [1, '   '],
      [1, null],
      [1, true],
      [1, {}],
      [1, Infinity],
      [1, -Infinity],
      [1, NaN],
    ]
    for (const x of invalidAxes) {
      expect(projectChart({ x, y: [1, 2] }, scatter)).toBeUndefined()
    }

    const labels = projectChart({ x: ['2026-07-17', '2026-07-18'], y: [1, 2] }, line)
    expect(labels?.x).toEqual(['2026-07-17', '2026-07-18'])
  })

  it('converts numeric strings on the value axis, keeps zero, and maps missing or non-numeric points to null', () => {
    const payload = projectChart(
      {
        x: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
        y: ['790.00', 0, '  -2.5  ', '', ' ', 'nope', null, true],
      },
      line
    )
    expect(payload?.series[0]?.y).toEqual([790, 0, -2.5, null, null, null, null, null])
    expect(payload?.x).toHaveLength(8)
  })

  it('aligns each series with the x axis by padding missing points with null and dropping extras', () => {
    const chart = {
      kind: 'line' as const,
      x: '$.x',
      series: [
        { name: 'short', y: '$.short' },
        { name: 'long', y: '$.long' },
        { name: 'zero', y: '$.zero' },
      ],
    }
    const payload = projectChart({ x: ['a', 'b', 'c'], short: [1], long: [1, 2, 3, 4, 5], zero: [0, 0, 0] }, chart)
    expect(payload?.series).toEqual([
      { name: 'short', y: [1, null, null] },
      { name: 'long', y: [1, 2, 3] },
      { name: 'zero', y: [0, 0, 0] },
    ])
  })

  it('rejects unprojectable charts without emitting partial payloads', () => {
    const valid = { x: ['a', 'b'], y: [1, 2] }
    expect(projectChart({}, { ...line, x: '$.missing' })).toBeUndefined()
    expect(projectChart({}, { ...line, x: '$foo' })).toBeUndefined()
    expect(projectChart(valid, { ...line, series: [{ name: 'v', y: '$.missing' }] })).toBeUndefined()
    expect(projectChart(valid, { ...line, series: [{ name: 'v', y: '$foo' }] })).toBeUndefined()
    expect(
      projectChart(valid, {
        ...line,
        series: [
          { name: 'v', y: '$.y' },
          { name: 'missing', y: '$.missing' },
        ],
      })
    ).toBeUndefined()

    for (const x of [
      [1, {}],
      [1, []],
      [1, null],
      [1, true],
      [1, NaN],
      [1, Infinity],
    ]) {
      expect(projectChart({ x, y: [1, 2] }, line)).toBeUndefined()
    }
  })

  it('drops trailing points to fit the 32 KiB byte budget, preserving prefixes and consistent series lengths', () => {
    const largeRows = Array.from({ length: 200 }, (_, index) => {
      const row: Record<string, string | number> = { t: `${'L'.repeat(60)}${String(index).padStart(4, '0')}` }
      for (let column = 0; column < 8; column += 1) row[`s${column}`] = 1_234_567_890_123 + index
      return row
    })
    const chart = {
      kind: 'line' as const,
      x: '$.rows[*].t',
      series: Array.from({ length: 8 }, (_, index) => ({ name: `s${index}`, y: `$.rows[*].s${index}` })),
    }
    const payload = projectChart({ rows: largeRows }, chart)
    expect(payload).toBeDefined()
    if (payload === undefined) return

    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(CHART_MAX_BYTES)
    expect(payload.x.length).toBeGreaterThan(0)
    expect(payload.x.length).toBeLessThan(200)
    expect(payload.truncated).toBe(true)
    expect(payload.series).toHaveLength(8)
    for (const entry of payload.series) expect(entry.y).toHaveLength(payload.x.length)
    expect(payload.x[0]).toBe(largeRows[0]?.t)
    expect(payload.x.at(-1)).toBe(largeRows[payload.x.length - 1]?.t)
    expect(payload.series[0]?.y[0]).toBe(1_234_567_890_123)
    expect(payload.series[0]?.y.at(-1)).toBe(1_234_567_890_123 + payload.x.length - 1)
  })

  it('returns no chart when even one point exceeds the byte budget', () => {
    const chart = { ...line, title: 'T'.repeat(CHART_MAX_BYTES + 1) }
    expect(projectChart({ x: ['a'], y: [1] }, chart)).toBeUndefined()
  })

  it('chartHintOf accepts well-formed chart hints and ignores malformed declarations', () => {
    const valid = { kind: 'line', x: '$.x', title: 'T', series: [{ name: 'v', y: '$.y' }], xLabel: 'x', yLabel: 'y' }
    expect(chartHintOf({ chart: valid })).toEqual(valid)
    expect(chartHintOf(undefined)).toBeUndefined()
    expect(chartHintOf({})).toBeUndefined()

    const malformed: unknown[] = [
      { chart: null },
      { chart: 'line' },
      { chart: [] },
      { chart: { kind: 'line', x: '$.x', series: 'not-an-array' } },
      { chart: { kind: 'line', x: 1, series: [] } },
      { chart: { kind: 'line', x: '$.x', series: [{ name: 'v' }] } },
      { chart: { kind: 'line', x: '$.x', series: [null] } },
      { chart: { kind: 'line', x: '$.x', series: [{ name: 1, y: '$.y' }] } },
    ]
    for (const ui of malformed) expect(chartHintOf(ui as Record<string, unknown>)).toBeUndefined()
  })
})
