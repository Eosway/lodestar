import { randomBytes } from 'node:crypto'

import type { SecretInputIdentity } from '@eosway/lodestar-control'

type SecretValues = Readonly<Record<string, string>>
type RunKey = Pick<SecretInputIdentity, 'scope' | 'runId'>
type StagedInput = SecretInputIdentity & {
  readonly waitId: string
  readonly commandId: string
  readonly actorId: string
  readonly deadline: number
  readonly values: SecretValues
  readonly ordinary: string
}

function runKey(input: RunKey): string {
  return JSON.stringify([input.scope.subjectId, input.scope.domainId, input.runId])
}

function operationKey(input: RunKey & { readonly operationId: string }): string {
  return JSON.stringify([runKey(input), input.operationId])
}

export function createWaitInputSecrets(now: () => number) {
  const committed = new Map<string, StagedInput>()
  const pinned = new Map<string, StagedInput>()
  let closed = false

  function current(input: SecretInputIdentity): StagedInput | undefined {
    const value = committed.get(operationKey(input))
    if (
      closed ||
      value === undefined ||
      value.generation !== input.generation ||
      value.inputRevision !== input.inputRevision ||
      value.paths.join('\0') !== input.paths.join('\0') ||
      now() >= value.deadline
    )
      return undefined
    return value
  }

  function entriesFor(input: RunKey): StagedInput[] {
    const key = runKey(input)
    return [...committed.values()].filter((entry) => runKey(entry) === key)
  }

  function literalsOf(entries: readonly StagedInput[]): string[] {
    return [...new Set(entries.flatMap((entry) => Object.values(entry.values)))].sort((left, right) => right.length - left.length)
  }

  function maskLiterals(needles: readonly string[], text: string): string {
    if (needles.length === 0) return text
    const literal = needles.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    return text.replace(new RegExp(literal, 'g'), '[REDACTED]')
  }

  return {
    stage(input: Omit<StagedInput, 'generation'>) {
      if (closed || now() >= input.deadline || (!committed.has(operationKey(input)) && committed.size >= 1024)) return undefined
      const staged: StagedInput = { ...input, generation: randomBytes(16).toString('hex') }
      return {
        generation: staged.generation,
        publish(): boolean {
          if (closed || now() >= staged.deadline) return false
          const key = operationKey(staged)
          const previous = committed.get(key)
          if (previous !== undefined && previous.inputRevision >= staged.inputRevision) return false
          if (previous === undefined && committed.size >= 1024) return false
          committed.set(key, staged)
          return true
        },
      }
    },
    has: (input: SecretInputIdentity): boolean => current(input) !== undefined,
    replay(
      input: SecretInputIdentity & {
        readonly waitId: string
        readonly commandId: string
        readonly actorId: string
        readonly ordinary: string
        readonly values: SecretValues
      }
    ): 'same' | 'different' | 'missing' {
      const value = current(input)
      if (value === undefined || value.waitId !== input.waitId || value.commandId !== input.commandId || value.actorId !== input.actorId) return 'missing'
      return value.ordinary === input.ordinary &&
        value.paths.every((path) => value.values[path] === input.values[path]) &&
        Object.keys(value.values).length === Object.keys(input.values).length
        ? 'same'
        : 'different'
    },
    pin(input: SecretInputIdentity, attemptId: string) {
      const value = current(input)
      if (value === undefined) return undefined
      const key = JSON.stringify([operationKey(input), attemptId])
      if (pinned.has(key)) return undefined
      pinned.set(key, value)
      return {
        current: () => pinned.get(key) === value && current(input) === value,
        release: () => {
          if (pinned.get(key) === value) pinned.delete(key)
        },
      }
    },
    pinnedValues(input: SecretInputIdentity, attemptId: string): SecretValues | undefined {
      const value = current(input)
      if (value !== undefined && pinned.get(JSON.stringify([operationKey(input), attemptId])) === value) return value.values
      return undefined
    },
    redact(input: RunKey, text: string): string {
      return maskLiterals(literalsOf(entriesFor(input)), text)
    },
    preview(input: RunKey) {
      const entries = entriesFor(input)
      const needles = literalsOf(entries).filter((value) => value.length > 0)
      const current = (): boolean => {
        if (closed) return false
        const present = entriesFor(input)
        return present.length === entries.length && present.every((entry, index) => entry === entries[index])
      }
      return {
        current,
        isSafe: (text: string): boolean => current() && needles.every((needle) => !text.includes(needle)),
        redactPrefix(raw: string, cut: number): string | undefined {
          if (!current()) return undefined
          for (const needle of needles) {
            if (needle.length < 2) continue
            // A match starting before the cut can finish in the withheld or still unreceived text.
            const first = Math.max(0, cut - needle.length + 1)
            for (let start = first; start < cut; start += 1) {
              if (raw.startsWith(needle, start) || needle.startsWith(raw.slice(start))) return undefined
            }
          }
          return maskLiterals(needles, raw.slice(0, cut))
        },
      }
    },
    discard(input: RunKey & { readonly operationId: string }): void {
      const key = operationKey(input)
      committed.delete(key)
      for (const [id, entry] of pinned) if (operationKey(entry) === key) pinned.delete(id)
    },
    clear(input: RunKey): void {
      const key = runKey(input)
      for (const [id, entry] of committed) if (runKey(entry) === key) committed.delete(id)
      for (const [id, entry] of pinned) if (runKey(entry) === key) pinned.delete(id)
    },
    invalidate(scope: RunKey['scope'], runId?: string, beforeClear?: (input: RunKey) => void): void {
      const matches = (entry: StagedInput) =>
        entry.scope.subjectId === scope.subjectId && entry.scope.domainId === scope.domainId && (runId === undefined || entry.runId === runId)
      for (const [id, entry] of committed) {
        if (!matches(entry)) continue
        beforeClear?.({ scope: entry.scope, runId: entry.runId })
        committed.delete(id)
      }
      for (const [id, entry] of pinned) if (matches(entry)) pinned.delete(id)
    },
    close(): void {
      closed = true
      committed.clear()
      pinned.clear()
    },
  }
}
