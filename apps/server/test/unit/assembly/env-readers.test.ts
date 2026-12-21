import { describe, expect, it } from 'vitest'

import { EnvError } from '../../../src/env/errors.js'
import { readBoundedInteger, readNonBlank, readOptionalBoundedInteger, readRequired } from '../../../src/env/readers.js'

function envErrorOf(run: () => unknown): EnvError {
  try {
    run()
  } catch (error) {
    if (error instanceof EnvError) return error
    throw error
  }
  throw new Error('expected EnvError')
}

describe('env readers: required and non-blank strings', () => {
  it('readRequired rejects missing and empty values naming the variable and returns present values unchanged', () => {
    for (const raw of [undefined, '']) {
      const error = envErrorOf(() => readRequired({ MODEL_ID: raw }, 'MODEL_ID'))
      expect(error.fields).toEqual({ variable: 'MODEL_ID' })
      expect(error.message).toContain('MODEL_ID')
    }
    expect(readRequired({ MODEL_ID: 'model-a' }, 'MODEL_ID')).toBe('model-a')
  })

  it('readNonBlank uses the fallback only when absent, rejects blank as EnvError and trims real values', () => {
    expect(readNonBlank({}, 'HOST', '127.0.0.1')).toBe('127.0.0.1')
    for (const raw of ['', '   ', '\t\n']) {
      const error = envErrorOf(() => readNonBlank({ HOST: raw }, 'HOST', '127.0.0.1'))
      expect(error.fields).toEqual({ variable: 'HOST', value: raw })
      expect(error.message).toContain('HOST')
    }
    expect(readNonBlank({ HOST: '  0.0.0.0  ' }, 'HOST', '127.0.0.1')).toBe('0.0.0.0')
    expect(() => readNonBlank({ HOST: '   ' }, 'HOST', '')).toThrowError(EnvError)
  })
})

describe('env readers: bounded integers', () => {
  it('readBoundedInteger treats absent as silent fallback and blank as fallback with one warning', () => {
    const absentWarnings: string[] = []
    expect(readBoundedInteger({}, 'PORT', 8080, { min: 1, max: 65535 }, absentWarnings)).toBe(8080)
    expect(absentWarnings).toEqual([])

    for (const raw of ['', '   ', '\t']) {
      const warnings: string[] = []
      expect(readBoundedInteger({ PORT: raw }, 'PORT', 8080, { min: 1, max: 65535 }, warnings)).toBe(8080)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('PORT')
      expect(warnings[0]).toContain('8080')
      expect(warnings[0]).toContain('为空')
    }
  })

  it('readBoundedInteger accepts inclusive bounds, trims surrounding whitespace and rejects non-digit forms', () => {
    const warnings: string[] = []
    expect(readBoundedInteger({ PORT: '1' }, 'PORT', 8080, { min: 1, max: 65535 }, warnings)).toBe(1)
    expect(readBoundedInteger({ PORT: '65535' }, 'PORT', 8080, { min: 1, max: 65535 }, warnings)).toBe(65535)
    expect(readBoundedInteger({ PORT: ' 8080 ' }, 'PORT', 9000, { min: 1, max: 65535 }, warnings)).toBe(8080)
    expect(warnings).toEqual([])

    for (const raw of ['abc', '1.5', '-1', '0', '65536', '1e3', '0x10', '1_000', '+80', '80x', '1 2']) {
      const error = envErrorOf(() => readBoundedInteger({ PORT: raw }, 'PORT', 8080, { min: 1, max: 65535 }, []))
      expect(error.fields).toMatchObject({ variable: 'PORT', value: raw })
      expect(error.message).toContain('PORT')
    }
    for (const raw of ['0', '-1', '11']) {
      const error = envErrorOf(() => readBoundedInteger({ N: raw }, 'N', 5, { min: 1, max: 10 }, []))
      expect(error.fields).toMatchObject({ variable: 'N', value: raw })
    }
    expect(readBoundedInteger({ N: '1' }, 'N', 5, { min: 1 }, [])).toBe(1)
    expect(envErrorOf(() => readBoundedInteger({ N: '0' }, 'N', 5, { min: 1 }, [])).fields).toMatchObject({ variable: 'N', value: '0' })
  })

  it('readOptionalBoundedInteger maps absent and blank to undefined and rejects invalid or out-of-range values', () => {
    expect(readOptionalBoundedInteger({}, 'N')).toBeUndefined()
    expect(readOptionalBoundedInteger({ N: '' }, 'N')).toBeUndefined()
    expect(readOptionalBoundedInteger({ N: '   ' }, 'N')).toBeUndefined()
    expect(readOptionalBoundedInteger({ N: '1' }, 'N')).toBe(1)
    expect(readOptionalBoundedInteger({ N: ' 7 ' }, 'N', { min: 2, max: 7 })).toBe(7)
    expect(readOptionalBoundedInteger({ N: '2' }, 'N', { min: 2, max: 7 })).toBe(2)

    for (const raw of ['abc', '0', '-5', '1e3', '0x10', '1_000', '+3']) {
      const error = envErrorOf(() => readOptionalBoundedInteger({ N: raw }, 'N'))
      expect(error.fields).toMatchObject({ variable: 'N', value: raw })
      expect(error.message).toContain('N')
    }
    for (const raw of ['1', '8']) {
      const error = envErrorOf(() => readOptionalBoundedInteger({ N: raw }, 'N', { min: 2, max: 7 }))
      expect(error.fields).toMatchObject({ variable: 'N', value: raw })
    }
  })
})
