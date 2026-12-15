import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

/** 工具来源：组合加载时记录它来自哪个成员，单包加载时不设置。 */
export interface ToolProvenance {
  readonly capset: string
  readonly version: string
  readonly dir: string
}

/**
 * 入参校验结果；`errors` 用于回填到错误详情。
 *
 * `missing` 只在「必填字段没给」时出现，且只从 Ajv 的结构化信息（`keyword === 'required'` 的
 * `params.missingProperty`）取——类型错的消息里也带字段名，从散文里抠会把「传错类型」说成「没填」。
 * 没有缺参时**不设这个键**（不是空数组）：读端据此区分「没缺」与「缺了但没记住」。
 */
export type InputCheck = { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[]; readonly missing?: readonly string[] }

/** 启动期按工具 inputSchema 编译出的校验器。 */
export type InputValidator = (value: unknown) => InputCheck

/** 输出校验结果：不通过时只带第一条可定位信息，不整段回填载荷。 */
export type OutputCheck = { readonly ok: true } | { readonly ok: false; readonly error: string }

/** 启动期按工具 outputSchema 编译出的校验器；校验的是上游原始响应体（信封），不是 `extract` 的投影值。 */
export type OutputValidator = (value: unknown) => OutputCheck

export interface RegisteredTool {
  readonly manifest: ToolManifest
  readonly binding: Binding
  readonly provenance?: ToolProvenance
  readonly validateInput?: InputValidator
  /**
   * 编译产物挂在注册项上，一次编译、每次调用复用。
   *
   * 缺省表示没编译过（例如测试里手工构造的注册项）：这时不校验，而不是运行期现编译。
   */
  readonly validateOutput?: OutputValidator
}

/** 工具注册表：启动期登记，运行期只读。 */
export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>()

  register(tool: RegisteredTool): this {
    if (this.#tools.has(tool.manifest.name)) {
      throw new Error(`duplicate tool: ${tool.manifest.name}`)
    }
    this.#tools.set(tool.manifest.name, tool)
    return this
  }

  get(name: string): RegisteredTool | undefined {
    return this.#tools.get(name)
  }

  has(name: string): boolean {
    return this.#tools.has(name)
  }

  names(): string[] {
    return [...this.#tools.keys()]
  }

  values(): RegisteredTool[] {
    return [...this.#tools.values()]
  }

  manifests(): ToolManifest[] {
    return this.values().map((tool) => tool.manifest)
  }
}
