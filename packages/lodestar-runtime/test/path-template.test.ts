import { describe, expect, it } from 'vitest'

import { fillPath, PathParamMissError, placeholdersOf } from '../src/index.js'

describe('placeholdersOf', () => {
  it('按出现顺序返回占位名', () => {
    expect(placeholdersOf('/api/device/{deviceId}')).toEqual(['deviceId'])
    expect(placeholdersOf('/api/{kind}/{id}/detail/{zone}')).toEqual(['kind', 'id', 'zone'])
  })

  it('重复占位只算一次', () => {
    expect(placeholdersOf('/api/{id}/history/{id}')).toEqual(['id'])
  })

  it('没有占位时返回空数组', () => {
    expect(placeholdersOf('/api/alert/data/list')).toEqual([])
  })

  it('忽略不合法的写法', () => {
    expect(placeholdersOf('/api/{}')).toEqual([])
    expect(placeholdersOf('/api/{1}')).toEqual([])
    expect(placeholdersOf('/api/{a-b}')).toEqual([])
    expect(placeholdersOf('/api/{ }')).toEqual([])
  })
})

describe('fillPath', () => {
  it('逐占位替换，并对值做 URL 编码', () => {
    expect(fillPath('/api/device/{deviceId}', { deviceId: 'a/b' })).toBe('/api/device/a%2Fb')
    expect(fillPath('/api/{zone}/{id}', { zone: '水厂', id: 'A001' })).toBe(`/api/${encodeURIComponent('水厂')}/A001`)
  })

  it('数字与 boolean 都允许', () => {
    expect(fillPath('/api/{page}/{flag}', { page: 3, flag: true })).toBe('/api/3/true')
    expect(fillPath('/api/{flag}', { flag: false })).toBe('/api/false')
  })

  it('多给的键不影响拼接', () => {
    expect(fillPath('/api/{id}', { id: 'A001', other: 'x' })).toBe('/api/A001')
  })

  it('没有占位时原样返回', () => {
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

  it('缺键等同于缺值', () => {
    expect(() => fillPath('/api/{a}/{b}', { a: 'A001' })).toThrow(PathParamMissError)
  })
})
