import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { isIndexManifest, type IndexManifest } from '@eosway/lodestar-capset'

import {
  CapsetLoadError,
  compileCapset,
  compileIndex,
  validateManifest,
  type CompiledCapset,
  type CompiledLeaf,
  type CapsetFiles,
  type CapsetIssue,
  type MemberCompileInput,
  type MissingMember,
  type SchemaSet,
} from '../boot/compile-capset.js'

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

/** 读取一个成员目录并编译；失败信息统一标记成员来源。 */
async function loadMember(root: string, dir: string, schemas: SchemaSet): Promise<CompiledLeaf> {
  const issues: CapsetIssue[] = []
  const memberRoot = join(root, dir)

  const manifest = await readJsonFile(join(memberRoot, 'capset.json'), `${dir}/capset.json`, issues)
  if (issues.length > 0) throw new CapsetLoadError(issues.map((issue) => ({ ...issue, source: dir })))

  const tools = await readJsonDirectory(memberRoot, 'tools', issues)
  const bindings = await readJsonDirectory(memberRoot, 'bindings', issues)
  if (issues.length > 0) throw new CapsetLoadError(issues.map((issue) => ({ ...issue, source: dir })))

  const files: CapsetFiles = { manifest, tools, bindings }

  try {
    return compileCapset(files, schemas)
  } catch (error) {
    if (!(error instanceof CapsetLoadError)) throw error
    throw new CapsetLoadError(error.issues.map((issue) => ({ ...issue, source: dir })))
  }
}

/**
 * 展开装配清单的成员。
 *
 * 成员失败分两种：`optional` 成员降级为诊断，其余成员的问题累积后一次性抛出，
 * 这样一次启动就能看到所有成员的错误。
 */
async function loadIndex(root: string, manifest: IndexManifest, schemas: SchemaSet): Promise<CompiledCapset> {
  const issues: CapsetIssue[] = []
  const files: CapsetFiles = {
    manifest,
    tools: await readJsonDirectory(root, 'tools', issues),
    bindings: await readJsonDirectory(root, 'bindings', issues),
  }
  if (issues.length > 0) throw new CapsetLoadError(issues)

  const loaded: MemberCompileInput[] = []
  const missing: MissingMember[] = []

  for (const ref of manifest.members) {
    try {
      loaded.push({ dir: ref.dir, compiled: await loadMember(root, ref.dir, schemas) })
    } catch (error) {
      if (!(error instanceof CapsetLoadError)) throw error

      if (ref.optional === true) {
        missing.push({ dir: ref.dir, reason: error.message })
        continue
      }
      issues.push(...error.issues)
    }
  }

  if (issues.length > 0) throw new CapsetLoadError(issues)

  return compileIndex(files, loaded, schemas, missing)
}

/**
 * 从磁盘读取一个包，校验后编译为注册表。
 *
 * 清单带 `members` 时按装配清单展开成员，产物仍是扁平注册表；
 * 否则按单包编译，行为与组合加载上线前一致。
 *
 * 这是 Node 适配层唯一读取包文件的位置；`compileCapset` / `compileIndex` 只处理已解析对象。
 */
export async function loadCapset(options: LoadCapsetOptions): Promise<CompiledCapset> {
  const root = resolve(options.dir)
  const issues: CapsetIssue[] = []

  const raw = await readJsonFile(join(root, 'capset.json'), 'capset.json', issues)
  if (issues.length > 0) throw new CapsetLoadError(issues)

  const manifest = validateManifest(raw, options.schemas)
  if (isIndexManifest(manifest)) return loadIndex(root, manifest, options.schemas)

  const tools = await readJsonDirectory(root, 'tools', issues)
  const bindings = await readJsonDirectory(root, 'bindings', issues)
  if (issues.length > 0) throw new CapsetLoadError(issues)

  return compileCapset({ manifest, tools, bindings }, options.schemas)
}
