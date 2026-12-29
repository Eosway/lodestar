import { Writable } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import { reportStartupFailure } from '../../support/integration/legacy-assembly/bootstrap.js'
import { DatabaseLockedError } from '../../../src/db-lock.js'
import { EnvError } from '../../../src/env/errors.js'

class ExitSignal extends Error {}

function captureExit(codes: number[]): (code: number) => never {
  return (code) => {
    codes.push(code)
    throw new ExitSignal(String(code))
  }
}

function callFailure(error: unknown, deps: Parameters<typeof reportStartupFailure>[1]): unknown {
  try {
    reportStartupFailure(error, deps)
  } catch (caught) {
    return caught
  }
  throw new Error('reportStartupFailure must not return')
}

function stderrOutput(): { readonly text: () => string; readonly restore: () => void } {
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  return {
    text: () => spy.mock.calls.map((args) => String(args[0])).join(''),
    restore: () => spy.mockRestore(),
  }
}

function singleJsonLine(output: string): Record<string, unknown> {
  const lines = output.split('\n').filter((line) => line.trim().length > 0)
  expect(lines).toHaveLength(1)
  return JSON.parse(lines[0] as string) as Record<string, unknown>
}

function captureDestination(): { readonly destination: Writable; readonly text: () => string } {
  const chunks: string[] = []
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk))
      callback()
    },
  })
  return { destination, text: () => chunks.join('') }
}

describe('reportStartupFailure: startup failure output and exit boundary', () => {
  it('writes an EnvError as one JSON line to stderr without stack and exits 1', () => {
    const stderr = stderrOutput()
    try {
      const codes: number[] = []
      const error = new EnvError('缺少环境变量：MODEL_ID', { variable: 'MODEL_ID' })
      const caught = callFailure(error, { exit: captureExit(codes) })

      expect(caught).toBeInstanceOf(ExitSignal)
      expect(codes).toEqual([1])
      const entry = singleJsonLine(stderr.text())
      expect(entry.msg).toBe('缺少环境变量：MODEL_ID')
      expect(entry.variable).toBe('MODEL_ID')
      expect(entry).not.toHaveProperty('stack')
      expect(entry).not.toHaveProperty('err')
    } finally {
      stderr.restore()
    }
  })

  it('names the lock holder pid/path for DatabaseLockedError on stderr and exits 1', () => {
    const stderr = stderrOutput()
    try {
      const codes: number[] = []
      const error = new DatabaseLockedError('库锁被另一个实例持有：/tmp/runtime.db.lock (pid 4321)', {
        lockPath: '/tmp/runtime.db.lock',
        pid: 4321,
        holder: 'host-a:4321',
      })
      const caught = callFailure(error, { exit: captureExit(codes) })

      expect(caught).toBeInstanceOf(ExitSignal)
      expect(codes).toEqual([1])
      const entry = singleJsonLine(stderr.text())
      expect(entry.msg).toBe(error.message)
      expect(entry.lockPath).toBe('/tmp/runtime.db.lock')
      expect(entry.pid).toBe(4321)
      expect(entry.holder).toBe('host-a:4321')
      expect(entry).not.toHaveProperty('stack')
      expect(entry).not.toHaveProperty('err')
    } finally {
      stderr.restore()
    }
  })

  it('uses the injected destination and generic failure branch for unknown errors, keeps one line with err details, and still exits 1', () => {
    const captured = captureDestination()
    const codes: number[] = []
    const caught = callFailure(new Error('boom during startup'), { destination: captured.destination, exit: captureExit(codes) })

    expect(caught).toBeInstanceOf(ExitSignal)
    expect(codes).toEqual([1])
    const entry = singleJsonLine(captured.text())
    expect(entry.msg).toEqual(expect.any(String))
    expect(entry.err).toMatchObject({ type: 'Error', message: 'boom during startup' })
    expect(entry.err).toEqual(expect.objectContaining({ stack: expect.any(String) }))
  })
})
