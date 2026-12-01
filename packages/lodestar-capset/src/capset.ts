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

/**
 * 装配清单的成员条目。
 *
 * 只写目录名：包名与版本以成员自己的清单为准，避免两处名字漂移。
 * `version` 当前只记录、不做 range 校验。
 */
export interface CapsetMemberRef {
  readonly dir: string
  readonly version?: string
  readonly optional?: boolean
}

interface CapsetManifestBase {
  readonly name: string
  readonly version: string
  readonly instance?: string
  readonly requiresKernel: string
  readonly description?: string
}

/** 资产清单：一个域的完整能力定义，可携带工具、绑定与数据源。 */
export interface AssetManifest extends CapsetManifestBase {
  readonly sources?: Record<string, CapsetSource>
  readonly capabilities: CapsetCapabilities
}

/** 装配清单：只列成员，自身不含工具、绑定、数据源与能力声明。 */
export interface IndexManifest extends CapsetManifestBase {
  readonly members: readonly CapsetMemberRef[]
}

export type CapsetManifest = AssetManifest | IndexManifest

/** 运行时判别：只有装配清单带 members。入参允许未校验的原始对象。 */
export function isIndexManifest(value: unknown): value is IndexManifest {
  return typeof value === 'object' && value !== null && Array.isArray((value as { members?: unknown }).members)
}

/** 声明一个能力集清单；返回原对象，仅用于类型收窄。 */
export function defineCapset<T extends CapsetManifest>(capset: T): T {
  return capset
}
