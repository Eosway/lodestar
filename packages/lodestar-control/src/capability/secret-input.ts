export interface SecretInputBinding {
  readonly generation: string
  readonly paths: readonly string[]
}

export interface SecretInputIdentity extends SecretInputBinding {
  readonly scope: { readonly subjectId: string; readonly domainId: string }
  readonly runId: string
  readonly operationId: string
  readonly inputRevision: number
}

export interface SecretInputDigestBinding extends SecretInputIdentity {
  readonly capabilityRevision: string
  readonly bindingRevision: string
  readonly action: string
  readonly target: string
}

export interface SecretInputPort {
  stage(
    input: Omit<SecretInputIdentity, 'generation'> & {
      readonly waitId: string
      readonly commandId: string
      readonly actorId: string
      readonly deadline: number
      readonly values: Readonly<Record<string, string>>
      readonly ordinary: string
    }
  ): { readonly generation: string; publish(): boolean } | undefined
  has(input: SecretInputIdentity): boolean
  replay(
    input: SecretInputIdentity & {
      readonly waitId: string
      readonly commandId: string
      readonly actorId: string
      readonly ordinary: string
      readonly values: Readonly<Record<string, string>>
    }
  ): 'same' | 'different' | 'missing'
  pin(input: SecretInputIdentity, attemptId: string): { current(): boolean; release(): void } | undefined
  discard(input: Pick<SecretInputIdentity, 'scope' | 'runId' | 'operationId'>): void
}
