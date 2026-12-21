import { describe, expect, it } from 'vitest'

import { fillPath, PathParamMissError, placeholdersOf } from '../../src/index.js'

describe('placeholdersOf', () => {
  it('returns placeholder names in order of appearance', () => {
    expect(placeholdersOf('/api/device/{deviceId}')).toEqual(['deviceId'])
    expect(placeholdersOf('/api/{kind}/{id}/detail/{zone}')).toEqual(['kind', 'id', 'zone'])
  })

  it('a repeated placeholder counts once', () => {
    expect(placeholdersOf('/api/{id}/history/{id}')).toEqual(['id'])
  })

  it('returns an empty array when there is no placeholder', () => {
    expect(placeholdersOf('/api/alert/data/list')).toEqual([])
  })

  it('ignores malformed placeholders', () => {
    expect(placeholdersOf('/api/{}')).toEqual([])
    expect(placeholdersOf('/api/{1}')).toEqual([])
    expect(placeholdersOf('/api/{a-b}')).toEqual([])
    expect(placeholdersOf('/api/{ }')).toEqual([])
  })
})

describe('fillPath', () => {
  it('replaces each placeholder and URL-encodes the value', () => {
    expect(fillPath('/api/device/{deviceId}', { deviceId: 'a/b' })).toBe('/api/device/a%2Fb')
    expect(fillPath('/api/{zone}/{id}', { zone: '水厂', id: 'A001' })).toBe(`/api/${encodeURIComponent('水厂')}/A001`)
  })

  it('accepts both numbers and booleans', () => {
    expect(fillPath('/api/{page}/{flag}', { page: 3, flag: true })).toBe('/api/3/true')
    expect(fillPath('/api/{flag}', { flag: false })).toBe('/api/false')
  })

  it('extra keys do not affect the result', () => {
    expect(fillPath('/api/{id}', { id: 'A001', other: 'x' })).toBe('/api/A001')
  })

  it('returns the path unchanged when there is no placeholder', () => {
    expect(fillPath('/api/alert/data/list', {})).toBe('/api/alert/data/list')
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['空串', ''],
    ['对象', { id: 'A001' }],
    ['数组', ['A001']],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('值为 %s 时抛 PathParamMissError', (_label, value) => {
    const attempt = () => fillPath('/api/device/{deviceId}', { deviceId: value })

    expect(attempt).toThrow(PathParamMissError)
    try {
      attempt()
    } catch (error) {
      expect((error as PathParamMissError).param).toBe('deviceId')
      expect((error as PathParamMissError).message).toContain('deviceId')
    }
  })

  it('a missing key counts as a missing value', () => {
    expect(() => fillPath('/api/{a}/{b}', { a: 'A001' })).toThrow(PathParamMissError)
  })
})
