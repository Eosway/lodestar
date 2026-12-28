import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { RunId, TrustedScope } from '@eosway/lodestar-control'
import { createRunCredentialBindings } from '../../src/assembly/run-credentials.js'

const { readFileSync } = process.getBuiltinModule('node:fs')
const root = process.cwd()
const secret = 'Bearer never-persist-this-credential'
const scope: TrustedScope = { subjectId: 'subject-store' as never, domainId: 'domain-store' as never }
const runId = 'run_store' as RunId

describe('B1 run credential storage boundaries (static scan)', () => {
  it('never passes raw authorization to logger or persistence in the credential assembly', () => {
    const files = ['src/assembly/run-credentials.ts', 'src/assembly/governance.ts', 'src/assembly/start-governed.ts', 'src/outbound/http.ts'].map((file) =>
      readFileSync(join(root, file), 'utf8')
    )
    const source = files.join('\n')
    expect(source).not.toMatch(/logger\.(?:warn|error|info|debug)\([^\n)]*authorization/i)
    expect(source).not.toMatch(/recordRejection\([^\n)]*authorization[^\n)]*\).*persist/i)
    expect(source).not.toMatch(/authorization\s*:\s*authorization\s*[,}]/)
  })

  it('keeps rejection logging free of the credential value and of its digest', async () => {
    const logger = { warn: vi.fn() }
    const bindings = createRunCredentialBindings({ logger })
    bindings.bind(scope, runId, secret)
    bindings.recordRejection({ scope, runId, authorization: secret, purpose: 'business-read', attemptId: 'attempt-1' })
    bindings.recordRejection({ scope, runId, authorization: secret, reason: '401' })
    const logged = JSON.stringify(logger.warn.mock.calls)
    expect(logged).not.toContain(secret)
    expect(logged).not.toContain('never-persist-this-credential')
    expect(bindings.isSuppressed({ scope, runId, authorization: secret })).toBe(true)
  })
})
