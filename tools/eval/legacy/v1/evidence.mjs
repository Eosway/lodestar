/**
 * B-11 冻结 legacy 证据写入：仅接受/写出已脱敏 allowlist 视图。
 * 通用哈希/脱敏/路径守卫由 evidence/shared.mjs 提供；本文件只保留写盘策略。
 */
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  EvidenceLimitError,
  MAX_RUN_BYTES,
  MAX_SAMPLE_BYTES,
  MAX_SUMMARY_BYTES,
  assertSafeEvidenceView,
  resolveEvidenceRunDir,
} from '../../evidence/shared.mjs'

export * from '../../evidence/shared.mjs'

function directoryBytes(dir) {
  if (!existsSync(dir)) return 0
  let total = 0
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const name of readdirSync(current)) {
      const path = join(current, name)
      const info = statSync(path)
      if (info.isDirectory()) stack.push(path)
      else total += info.size
    }
  }
  return total
}

/**
 * 写一个样本文件；调用方必须只传入已脱敏视图（sanitizeEvidenceValue 的输出）。
 * 超限抛 EvidenceLimitError，不截断、不写半成品。
 */
export function writeEvidenceSample({ root, runId, fileName, view }) {
  assertSafeEvidenceView(view)
  if (typeof fileName !== 'string' || fileName.length === 0 || /[\\/]/.test(fileName) || fileName.includes('..')) {
    throw new EvidenceLimitError('invalid_file', `样本文件名非法：${JSON.stringify(fileName)}`)
  }
  const { dir } = resolveEvidenceRunDir(root, runId)
  const text = `${JSON.stringify(view, null, 2)}\n`
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_SAMPLE_BYTES) {
    throw new EvidenceLimitError('sample_too_large', `证据样本超过 ${MAX_SAMPLE_BYTES} bytes 上限（实际 ${bytes}），拒绝写入：${fileName}`)
  }
  const existingTotal = directoryBytes(dir)
  if (existingTotal + bytes > MAX_RUN_BYTES) {
    throw new EvidenceLimitError('run_too_large', `证据 run 目录超过 ${MAX_RUN_BYTES} bytes 上限，拒绝写入：${fileName}`)
  }
  mkdirSync(dir, { recursive: true })
  const path = join(dir, fileName)
  writeFileSync(path, text, 'utf8')
  return { path, bytes }
}

/** 写 run 级 summary（≤64KiB），同样只接受已脱敏 allowlist 视图。 */
export function writeEvidenceSummary({ root, runId, view }) {
  assertSafeEvidenceView(view)
  const { dir } = resolveEvidenceRunDir(root, runId)
  const text = `${JSON.stringify(view, null, 2)}\n`
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_SUMMARY_BYTES) {
    throw new EvidenceLimitError('summary_too_large', `证据 summary 超过 ${MAX_SUMMARY_BYTES} bytes 上限（实际 ${bytes}），拒绝写入`)
  }
  const existingTotal = directoryBytes(dir)
  if (existingTotal + bytes > MAX_RUN_BYTES) {
    throw new EvidenceLimitError('run_too_large', `证据 run 目录超过 ${MAX_RUN_BYTES} bytes 上限，拒绝写入 summary`)
  }
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'summary.json')
  writeFileSync(path, text, 'utf8')
  return { path, bytes }
}

/** 列出证据 run 目录内文件大小（用于 summary 的文件清单）。 */
export function evidenceFileInventory(root, runId) {
  const { dir } = resolveEvidenceRunDir(root, runId)
  if (!existsSync(dir)) return { dir, totalBytes: 0, files: [] }
  const files = []
  let totalBytes = 0
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    const info = statSync(path)
    if (!info.isFile()) continue
    files.push({ name, bytes: info.size })
    totalBytes += info.size
  }
  return { dir, totalBytes, files }
}
