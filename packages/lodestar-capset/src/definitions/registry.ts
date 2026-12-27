import type { Binding } from './binding.js'
import type { ToolManifest } from './tool.js'

/** 工具来源：组合加载时记录它来自哪个成员，单包加载时不设置。 */
export interface ToolProvenance {
  readonly capset: string
  readonly version: string
  readonly dir: string
}

/**
 * 入参校验结果；失败臂的 `errors` 是回填到 400 details 的结构化字段错误。
 *
 * `path` 是相对本次入参的 RFC 6901 JSON Pointer（根为空串），`message` 是服务端固定模板，
 * 不回显提交值。`missing` 列出未提供的必填字段（点分路径、按 schema `required` 声明顺序去重），
 * 没有缺参时是空数组。只从 Ajv 的结构化信息取，不从消息散文里抠字段名。
 */
export type InputCheck =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly errors: readonly { readonly path: string; readonly message: string; readonly keyword?: string }[]
      readonly missing: readonly string[]
    }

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

/** runtime 边界只接收的只读视图；不允许运行期再登记或改定义。 */
export interface ToolRegistryView {
  get(name: string): RegisteredTool | undefined
  has(name: string): boolean
  names(): string[]
  values(): RegisteredTool[]
  manifests(): ToolManifest[]
}

/** 工具注册表：编译/装配期登记，runtime 只通过 ToolRegistryView 读取。 */
export class ToolRegistry implements ToolRegistryView {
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
