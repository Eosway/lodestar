import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

export interface RegisteredTool {
  readonly manifest: ToolManifest
  readonly binding: Binding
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
