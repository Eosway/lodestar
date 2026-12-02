import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

/** 工具来源：组合加载时记录它来自哪个成员，单包加载时不设置。 */
export interface ToolProvenance {
  readonly capset: string
  readonly version: string
  readonly dir: string
}

/** 入参校验结果；`errors` 用于回填到错误详情。 */
export type InputCheck = { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] }

/** 启动期按工具 inputSchema 编译出的校验器。 */
export type InputValidator = (value: unknown) => InputCheck

export interface RegisteredTool {
  readonly manifest: ToolManifest
  readonly binding: Binding
  readonly provenance?: ToolProvenance
  readonly validateInput?: InputValidator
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
