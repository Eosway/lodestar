import { describe, expect, it } from 'vitest'

import { createModelService } from '../../src/model.js'
import { readCost, readCostNumber } from '../../src/dev/smoke-cost.js'

const BASE = { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', modelId: 'm' }

describe('numeric parsing of the cost settings, used by smoke only', () => {
  it('a blank value means unset: undefined rather than 0', () => {
    // 这条是本卡的核心：`Number(' ')` 是 0，而 0 在这里会被读成「免费」。
    expect(readCostNumber({ MODEL_COST_INPUT: ' ' }, 'MODEL_COST_INPUT')).toBeUndefined()
    expect(readCostNumber({ MODEL_COST_INPUT: '\t\n' }, 'MODEL_COST_INPUT')).toBeUndefined()
    expect(readCostNumber({}, 'MODEL_COST_INPUT')).toBeUndefined()

    // 四项都是空白 → 整份 cost 不传（不是一份全 0 的成本表）。
    expect(readCost({ MODEL_COST_INPUT: ' ', MODEL_COST_OUTPUT: ' ' })).toBeUndefined()
  })

  it('the model service receives cost: undefined, and 0 is a default rather than a declaration of ours', () => {
    const cost = readCost({ MODEL_COST_INPUT: ' ', MODEL_COST_OUTPUT: '' })
    expect(cost).toBeUndefined()

    // 把「空白」这条路走完整：`createModelService` 收到 undefined，回落 pi 的 ZERO_COST。
    // 下游数值与显式写 0 相同（pi 的缺省定价就是 0），差别在于我们不替部署方声明「免费」。
    const service = createModelService({ ...BASE, cost })
    expect(service.model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  })

  it('decimals are allowed and an unset entry is filled with 0', () => {
    expect(readCost({ MODEL_COST_INPUT: '0.0005', MODEL_COST_OUTPUT: '1.25' })).toEqual({
      input: 0.0005,
      output: 1.25,
      cacheRead: 0,
      cacheWrite: 0,
    })
    // 只配 cache 两项时仍返回 undefined：主价缺失意味着「没配成本」，沿用原判据（不改语义）。
    expect(readCost({ MODEL_COST_CACHE_READ: '0.1' })).toBeUndefined()
  })

  it('an explicit 0 and an unset entry are both expressible: 0 is 0, blank is unset', () => {
    expect(readCost({ MODEL_COST_INPUT: '0' })).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
    expect(readCost({ MODEL_COST_INPUT: '' })).toBeUndefined()
  })

  it.each([
    ['1e3', '科学计数法不认'],
    ['0x10', '十六进制不认'],
    ['-1', '负成本无物理意义'],
    ['abc', '不是数字'],
    ['.5', '必须写 0.5'],
  ])('拒绝 %s（%s）', (raw) => {
    expect(() => readCostNumber({ MODEL_COST_INPUT: raw }, 'MODEL_COST_INPUT')).toThrowError(/MODEL_COST_INPUT/)
  })
})
