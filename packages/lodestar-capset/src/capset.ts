import type { HttpMethod } from '@eosway/lodestar-spec'

/** resolver 可用的数据源白名单。 */
export interface CapsetSource {
  readonly method: HttpMethod
  readonly path: string
}

export interface DegradedCapability {
  readonly tool: string
  readonly reason: string
  readonly limit?: string
}

export interface MissingCapability {
  readonly tool: string
  readonly reason: string
  readonly resolution: 'not_exposed' | 'degraded' | 'planned'
  readonly blocker?: 'backend' | 'gateway' | 'frontend' | 'none'
}

export interface CapsetCapabilities {
  readonly supported: readonly string[]
  readonly degraded?: readonly DegradedCapability[]
  readonly missing?: readonly MissingCapability[]
}

/** 能力集清单。 */
export interface CapsetManifest {
  readonly name: string
  readonly version: string
  readonly instance?: string
  readonly requiresKernel: string
  readonly description?: string
  readonly sources?: Record<string, CapsetSource>
  readonly capabilities: CapsetCapabilities
}

/** 声明一个能力集清单；返回原对象，仅用于类型收窄。 */
export function defineCapset<T extends CapsetManifest>(capset: T): T {
  return capset
}
