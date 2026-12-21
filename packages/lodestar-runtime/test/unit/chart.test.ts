import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { CHART_MAX_BYTES, CHART_MAX_POINTS, CHART_MAX_SERIES, chartHintOf, projectChart } from '../../src/index.js'

const line = { kind: 'line' as const, x: '$.x', series: [{ name: 'v', y: '$.y' }] }
const scatter = { ...line, kind: 'scatter' as const }

describe('chart projection', () => {
  it('caps points at 200, supports a smaller cap, and rejects non-positive caps', () => {
    expect([CHART_MAX_POINTS, CHART_MAX_SERIES, CHART_MAX_BYTES]).toEqual([200, 8, 32 * 1024])
    const rows = Array.from({ length: 205 }, (_, index) => ({ t: `t-${index}`, v: index }))
    const chart = { kind: 'line' as const, x: '$.rows[*].t', series: [{ name: 'v', y: '$.rows[*].v' }] }
    const capped = projectChart({ rows }, chart)
    expect(capped).toMatchObject({ truncated: true })
    expect(capped?.x).toHaveLength(200)
    expect(capped?.x[199]).toBe('t-199')
    expect(capped?.series[0]?.y).toHaveLength(200)
    expect(projectChart({ rows: rows.slice(0, 200) }, chart)?.truncated).toBeUndefined()
    expect(projectChart({ rows }, chart, 5)?.x).toEqual(['t-0', 't-1', 't-2', 't-3', 't-4'])
    expect(projectChart({ rows }, chart, 0)).toBeUndefined()
  })

  it('caps series at 8 and rejects empty series or missing y columns without partial output', () => {
    const columns = Array.from({ length: 10 }, (_, index) => [index + 1, index + 2])
    const data = { x: ['a', 'b'], cols: Object.fromEntries(columns.map((values, index) => [`s${index}`, values])) }
    const chart = { kind: 'line' as const, x: '$.x', series: columns.map((_, index) => ({ name: `s${index}`, y: `$.cols.s${index}` })) }
    const projected = projectChart(data, chart)
    expect(projected?.series.map((entry) => entry.name)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'])
    expect(projectChart(data, { ...chart, series: [] })).toBeUndefined()
    expect(projectChart(data, { ...chart, series: [...chart.series.slice(0, 7), { name: 'missing', y: '$.cols.nope' }] })).toBeUndefined()
  })

  it('requires purely numeric scatter axes and maps value strings, zero and missing points safely', () => {
    const scattered = projectChart({ x: [1, '2.5', '  -3  '], y: [10, 20, 30] }, scatter)
    expect(scattered?.x).toEqual([1, 2.5, -3])
    for (const x of [['2026-07-17'], [1, 'bad'], [1, ''], [1, null], [1, true], [1, Infinity], [1, NaN]]) {
      expect(projectChart({ x, y: [1, 2] }, scatter)).toBeUndefined()
    }
    const values = projectChart({ x: ['a', 'b', 'c', 'd', 'e', 'f'], y: ['790.00', 0, '  -2.5 ', '', 'x', null] }, line)
    expect(values?.series[0]?.y).toEqual([790, 0, -2.5, null, null, null])
    expect(projectChart({ x: ['a', 'b'], y: [1, 2] }, { ...line, series: [{ name: 'v', y: '$.missing' }] })).toBeUndefined()
  })

  it('trims labels by code point and drops trailing points to fit the 32 KiB byte budget', () => {
    const labels = projectChart({ x: ['a'.repeat(65), '😀'.repeat(65)], y: [1, 2] }, line)
    expect(labels?.x).toEqual(['a'.repeat(64), '😀'.repeat(64)])
    expect(Array.from(String(labels?.x[1])).length).toBe(64)

    const rows = Array.from({ length: 200 }, (_, index) => {
      const row: Record<string, string | number> = { t: `${'L'.repeat(60)}${String(index).padStart(4, '0')}` }
      for (let column = 0; column < 8; column += 1) row[`s${column}`] = 1_234_567_890_123 + index
      return row
    })
    const chart = { kind: 'line' as const, x: '$.rows[*].t', series: Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, y: `$.rows[*].s${i}` })) }
    const payload = projectChart({ rows }, chart)
    expect(payload).toBeDefined()
    if (!payload) return
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(CHART_MAX_BYTES)
    expect(payload.truncated).toBe(true)
    expect(payload.x.length).toBeLessThan(200)
    expect(payload.series).toHaveLength(8)
    for (const entry of payload.series) expect(entry.y).toHaveLength(payload.x.length)
    expect(projectChart({ x: ['a'], y: [1] }, { ...line, title: 'T'.repeat(CHART_MAX_BYTES + 1) })).toBeUndefined()
  })

  it('accepts real chart hints and ignores malformed declarations', () => {
    const valid = { kind: 'line', x: '$.x', title: 'T', series: [{ name: 'v', y: '$.y' }] }
    expect(chartHintOf({ chart: valid })).toEqual(valid)
    expect(chartHintOf(undefined)).toBeUndefined()
    for (const ui of [{}, { chart: null }, { chart: 'line' }, { chart: { kind: 'line', x: '$.x', series: [{ name: 'v' }] } }]) {
      expect(chartHintOf(ui)).toBeUndefined()
    }
  })
})
