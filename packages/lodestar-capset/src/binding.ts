import type { Assertion } from '@eosway/lodestar-core'
import type { HttpMethod } from '@eosway/lodestar-spec'

/** 绑定表达式：字面量，或 `$.path` / `$.items[*].x` / `{{ctx.x}}`。 */
export type MappingValue = unknown

export interface HttpRequestSpec {
  readonly type: 'http'
  readonly method: HttpMethod
  readonly path: string
  /** 路径占位的取值：键必须是 `path` 里出现的占位名。 */
  readonly pathParams?: Record<string, MappingValue>
  readonly headers?: Record<string, string>
  readonly query?: Record<string, MappingValue>
  readonly body?: Record<string, MappingValue>
  readonly successWhen?: Assertion
  readonly extract?: Record<string, string>
}

export interface VerifySpec {
  readonly tool: string
  readonly args: Record<string, MappingValue>
  readonly expect: Assertion
}

/** 工具到接口的映射；不允许条件分支。 */
export interface Binding {
  readonly tool: string
  readonly request: HttpRequestSpec
  readonly verify?: VerifySpec
}

/** 声明一份绑定；返回原对象，仅用于类型收窄。 */
export function defineBinding<T extends Binding>(binding: T): T {
  return binding
}
