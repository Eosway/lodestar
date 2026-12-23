import type { Assertion } from '@eosway/lodestar-core'
import type { HttpMethod } from '@eosway/lodestar-spec'

/** 绑定表达式：字面量，或 `$.path` / `$.items[*].x` / `{{ctx.x}}`。 */
export type MappingValue = unknown

/** 明确确定性业务失败证据的声明（契约 §5.2.2 / R-c）。 */
export interface BusinessFailureDeclaration {
  /** 仅允许 400–499 且排除 401、403、408、429；空数组/其他状态为非法声明。 */
  readonly httpStatuses?: readonly number[]
  /** 仅对 HTTP 2xx 且响应体为合法 JSON 求值；成立即明确确定性业务失败证据。 */
  readonly when?: Assertion
}

export interface HttpRequestSpec {
  readonly type: 'http'
  readonly method: HttpMethod
  readonly path: string
  /** 路径占位的取值：键必须是 `path` 里出现的占位名。 */
  readonly pathParams?: Record<string, MappingValue>
  readonly headers?: Record<string, string>
  readonly query?: Record<string, MappingValue>
  /** 端点级 query 缺省值：仅当映射值严格为 undefined 时填充；值为 JSON 标量。 */
  readonly queryDefaults?: Record<string, string | number | boolean>
  readonly body?: Record<string, MappingValue>
  readonly successWhen?: Assertion
  /** 缺省 = 没有声明证据：已出站写失败只能 `unknown(outbound:true)`。 */
  readonly businessFailure?: BusinessFailureDeclaration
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
