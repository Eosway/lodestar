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
  type DataScopePolicy,
  type DataScopeReport,
  type MemberCompileInput,
  type MissingMember,
  type PendingVerify,
  type SchemaSet,
} from '../boot/compile-capset.js'

export interface LoadCapsetOptions {
  /** 能力集目录，必须包含 `capset.json`；`tools/` 与 `bindings/` 可选。 */
  readonly dir: string
  readonly schemas: SchemaSet
  /** 数据范围表决策略；缺省 off，只统计不拦。 */
  readonly dataScopePolicy?: DataScopePolicy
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
async function loadMember(root: string, dir: string, schemas: SchemaSet, policy: DataScopePolicy): Promise<CompiledLeaf> {
  const issues: CapsetIssue[] = []
  const memberRoot = join(root, dir)

  const manifest = await readJsonFile(join(memberRoot, 'capset.json'), `${dir}/capset.json`, issues)
  if (issues.length > 0) throw new CapsetLoadError(issues.map((issue) => ({ ...issue, source: dir })))

  const tools = await readJsonDirectory(memberRoot, 'tools', issues)
  const bindings = await readJsonDirectory(memberRoot, 'bindings', issues)
  if (issues.length > 0) throw new CapsetLoadError(issues.map((issue) => ({ ...issue, source: dir })))

  const files: CapsetFiles = { manifest, tools, bindings }

  try {
    return compileCapset(files, schemas, { dataScopePolicy: policy })
  } catch (error) {
    if (!(error instanceof CapsetLoadError)) throw error

    // 补成员来源不丢信息：摘要里的名字（reason）与盘点结果都要跟着走，
    // 否则启动日志只能看到「共 N 处问题」，看不到是哪个端点。
    throw new CapsetLoadError(
      error.issues.map((issue) => ({ ...issue, source: dir })),
      {
        reason: error.reason,
        dataScopes: error.dataScopes,
      }
    )
  }
}

/**
 * 展开装配清单的成员。
 *
 * 成员失败分两种：`optional` 成员降级为诊断，其余成员的问题累积后一次性抛出，
 * 这样一次启动就能看到所有成员的错误。
 */
async function loadIndex(root: string, manifest: IndexManifest, schemas: SchemaSet, policy: DataScopePolicy): Promise<CompiledCapset> {
  const issues: CapsetIssue[] = []
  const files: CapsetFiles = {
    manifest,
    tools: await readJsonDirectory(root, 'tools', issues),
    bindings: await readJsonDirectory(root, 'bindings', issues),
  }
  if (issues.length > 0) throw new CapsetLoadError(issues)

  const loaded: MemberCompileInput[] = []
  const missing: MissingMember[] = []
  let reason: string | undefined
  let dataScopes: DataScopeReport | undefined

  for (const ref of manifest.members) {
    try {
      loaded.push({ dir: ref.dir, compiled: await loadMember(root, ref.dir, schemas, policy) })
    } catch (error) {
      if (!(error instanceof CapsetLoadError)) throw error

      if (ref.optional === true) {
        missing.push({ dir: ref.dir, reason: error.message })
        continue
      }
      issues.push(...error.issues)
      reason ??= error.reason
      dataScopes ??= error.dataScopes
    }
  }

  if (issues.length > 0) throw new CapsetLoadError(issues, { reason, dataScopes })

  return compileIndex(files, loaded, schemas, missing, { dataScopePolicy: policy })
}

/**
 * 单包装载是终局：没有兄弟成员会来接这些核验目标。
 *
 * 留到运行期才发现，意味着写请求已经出站、模型还可能重试同一个写——那是重复写，不是报错。
 * 所以这里必须启动即失败，且失败文案写出「谁依赖它」与「它指向谁」。
 */
function standaloneVerifyIssues(pendingVerifies: readonly PendingVerify[]): CapsetIssue[] {
  return pendingVerifies.map((pending) => ({
    file: pending.file,
    path: `/bindings/${pending.tool}/verify/tool`,
    message: `核验目标不在本能力集内：${pending.tool} 的 verify.tool 指向 ${pending.target}`,
  }))
}

/**
 * 从磁盘读取一个包，校验后编译为注册表。
 *
 * 清单带 `members` 时按装配清单展开成员，产物仍是扁平注册表；
 * 否则按单包编译，且单包产物必须自洽——跨成员核验目标无人接手，装载直接失败。
 *
 * 这是 Node 适配层唯一读取包文件的位置；`compileCapset` / `compileIndex` 只处理已解析对象。
 */
export async function loadCapset(options: LoadCapsetOptions): Promise<CompiledCapset> {
  const root = resolve(options.dir)
  const policy = options.dataScopePolicy ?? 'off'
  const issues: CapsetIssue[] = []

  const raw = await readJsonFile(join(root, 'capset.json'), 'capset.json', issues)
  if (issues.length > 0) throw new CapsetLoadError(issues)

  const manifest = validateManifest(raw, options.schemas)
  if (isIndexManifest(manifest)) return loadIndex(root, manifest, options.schemas, policy)

  const tools = await readJsonDirectory(root, 'tools', issues)
  const bindings = await readJsonDirectory(root, 'bindings', issues)
  if (issues.length > 0) throw new CapsetLoadError(issues)

  const compiled = compileCapset({ manifest, tools, bindings }, options.schemas, { dataScopePolicy: policy })
  if (compiled.pendingVerifies.length > 0) throw new CapsetLoadError(standaloneVerifyIssues(compiled.pendingVerifies))
  return compiled
}
