import type { ToolManifest } from '@eosway/lodestar-capset'

import { deriveSecretFieldPaths, type WaitFormFieldInput, type WaitFormInput } from '../../store/runtime/index.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function schemaAtPath(root: unknown, path: string): Record<string, unknown> {
  let current: unknown = root
  for (const segment of path.split('.').filter((item) => item.length > 0)) {
    let properties: unknown
    if (isRecord(current) && isRecord(current.properties)) properties = current.properties
    else if (isRecord(current) && isRecord(current.items) && isRecord(current.items.properties)) properties = current.items.properties
    if (!isRecord(properties) || !(segment in properties)) return { type: 'string' }
    current = properties[segment]
  }
  return isRecord(current) ? current : { type: 'string' }
}

/**
 * 缺参表单：仅暴露缺失路径的 schema 子集（由存储层再次白名单裁剪），
 * secret 标记与 Operation.secretFieldPaths 同源，表单本身绝不含已提交的值。
 */
export function buildInputWaitForm(manifest: ToolManifest, missing: readonly string[]): WaitFormInput {
  const secretPaths = new Set(deriveSecretFieldPaths(manifest.inputSchema))
  const fields: WaitFormFieldInput[] = []
  const seen = new Set<string>()
  for (const path of missing) {
    if (seen.has(path)) continue
    seen.add(path)
    const schema = schemaAtPath(manifest.inputSchema, path)
    const title = typeof schema.title === 'string' && schema.title.trim().length > 0 ? schema.title : undefined
    fields.push({
      path,
      ...(title === undefined ? {} : { label: title }),
      required: true as const,
      schema,
      ...(secretPaths.has(path) ? { secret: true as const } : {}),
    })
  }
  return { missing: [...missing], fields }
}
