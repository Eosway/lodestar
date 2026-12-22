#!/usr/bin/env node
/**
 * D3 门禁单一事实源校验/生成入口。
 *
 * 默认（无参数或 --check）：只读校验 manifest、根/七包 scripts、两份 workflow 整文件与 canonical 文档受控区块。
 * --write：只更新三个固定 tracked 目标（两 workflow + docs/quality-gates.md），全有或全无；绝不由 CI/typecheck 调用。
 */
import { checkD3Gates, ROOT, writeD3Gates } from './lib/d3-gates.mjs'

const args = process.argv.slice(2)
const usage = '用法：node scripts/check-d3-gates.mjs [--check|--write|--help]'

function main() {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage)
    return
  }
  if (args.length > 1 || (args.length === 1 && !['--check', '--write'].includes(args[0]))) {
    console.error(usage)
    process.exitCode = 2
    return
  }
  const mode = args[0] ?? '--check'
  if (mode === '--check') {
    const result = checkD3Gates(ROOT)
    if (!result.ok) {
      console.error(`D3 gate check failed (${result.problems.length} problem${result.problems.length === 1 ? '' : 's'}):`)
      for (const problem of result.problems) console.error(`  - ${problem}`)
      process.exitCode = 1
      return
    }
    console.log('D3 gate check passed (tracked artifacts only; .local is not checked):')
    for (const file of result.checked) console.log(`  - ${file}`)
    return
  }
  try {
    const result = writeD3Gates(ROOT)
    console.log('D3 gate files written (all-or-nothing):')
    for (const file of result.written) console.log(`  - ${file}`)
  } catch (error) {
    console.error(`D3 gate write failed (no partial commit): ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

main()
