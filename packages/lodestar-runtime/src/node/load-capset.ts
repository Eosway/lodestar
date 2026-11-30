import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { CapsetLoadError, compileCapset, type CompiledCapset, type CapsetFiles, type CapsetIssue, type SchemaSet } from '../boot/compile-capset.js'

export interface LoadCapsetOptions {
  /** 能力集目录，必须包含 `capset.json`；`tools/` 与 `bindings/` 可选。 */
  readonly dir: string
  readonly schemas: SchemaSet
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readJsonFile(path: string, display: string, issues: CapsetIssue[]): Promise<unknown | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    issues.push({ file: display, path: '/', message: `读取失败：${messageOf(error)}` })
    return undefined
  }

  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    issues.push({ file: display, path: '/', message: `JSON 解析失败：${messageOf(error)}` })
    return undefined
  }
}

async function readJsonDirectory(root: string, name: 'tools' | 'bindings', issues: CapsetIssue[]): Promise<Record<string, unknown>> {
  let entries: string[]
  try {
    entries = await readdir(join(root, name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}

    issues.push({ file: `${name}/`, path: '/', message: `目录读取失败：${messageOf(error)}` })
    return {}
  }

  const files: Record<string, unknown> = {}
  for (const entry of entries.filter((item) => item.endsWith('.json')).sort()) {
    const value = await readJsonFile(join(root, name, entry), `${name}/${entry}`, issues)
    if (value !== undefined) files[entry] = value
  }
  return files
}

/**
 * 从磁盘读取一个包，校验后编译为注册表。
 *
 * 这是 Node 适配层唯一读取包文件的位置；`compileCapset` 只处理已解析对象。
 */
export async function loadCapset(options: LoadCapsetOptions): Promise<CompiledCapset> {
  const root = resolve(options.dir)
  const issues: CapsetIssue[] = []

  const manifest = await readJsonFile(join(root, 'capset.json'), 'capset.json', issues)
  if (issues.length > 0) throw new CapsetLoadError(issues)

  const tools = await readJsonDirectory(root, 'tools', issues)
  const bindings = await readJsonDirectory(root, 'bindings', issues)
  if (issues.length > 0) throw new CapsetLoadError(issues)

  const files: CapsetFiles = { manifest, tools, bindings }
  return compileCapset(files, options.schemas)
}
