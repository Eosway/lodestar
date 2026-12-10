#!/usr/bin/env node
/* eslint-disable no-console -- 命令行守卫：stdout/stderr 就是它的产物，没有别的观测通道 */
/**
 * 守卫：**服务端能发出的 wire 错误码 ⊆ 客户端认识的码 ∪ ALLOWLIST**。
 *
 * 为什么需要它：`packages/lodestar-client/src/errors.ts` 的 `WIRE_ERROR_CODES` 是一张手写表，
 * 服务端加一个 `send({ error: '…' })`，客户端就把它退化成按状态码猜的 `HTTP_ERROR`——
 * 没有测试会红，要等到消费方抱怨「分不清 run 不存在与任务已完成」才发现。
 *
 * 三个采集源，缺一不可（只扫字面量会漏掉身份码，见下）：
 *
 * 1. **字面量**：`apps/server/src/**\/*.ts` 里 `error: '<snake_case>'`。
 * 2. **联合类型**：`apps/server/src/identity.ts` 的 `IdentityErrorCode` 成员。这些码不走字面量，
 *    而是 `throw new IdentityError(...)` 再由 `apps/server/src/http/guard.ts:42` 的
 *    `send({ error: error.code })` 发出——只扫字面量会漏掉它们，反向还会把客户端表里那四条误报成 STALE。
 * 3. **裸标识符值**：`send({ … error: <标识符> … })` 的调用点。这些点在静态上求不出具体码，
 *    必须逐条列进 `UNSCANNED` 并写清理由；**出现新的、没登记的调用点就 exit 1**（fail closed，
 *    宁可怕吵——漏一个码的代价是消费方在运行时才发现）。
 *
 * 负例（别改这个判据）：**不能**拿「裸 `error:` 键」当「无法求值的调用点」的判据。
 * `apps/server/src/run/terminal.ts:47` 里 `error:` 的值是一个对象，按裸键扫会把它误报成 UNSCANNED。
 * 所以判定顺序是：先定位 `send(` 的实参范围，再在实参里找 `error:` 的**标识符**值。
 *
 * 出口是结构化的：`collectFromSources(sources)` 与 `evaluate(…)` 是纯函数，主流程只负责读盘与打印。
 * `--self-test` 用四组内存夹具跑它们，不依赖真实树。
 *
 * 用法：`node scripts/check-wire-codes.mjs`（由根 `typecheck` 脚本调用）、`--self-test`。
 */
import { readdir, readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
/** 仓库根的 posix 形式（去掉末尾分隔符）：`readdir` 给的 `parentPath` 是绝对路径，要按它剥前缀。 */
const rootPosix = root.split(sep).join('/').replace(/\/+$/, '')

const SERVER_SRC = 'apps/server/src'
const IDENTITY_FILE = 'apps/server/src/identity.ts'
const IDENTITY_TYPE = 'IdentityErrorCode'
const CLIENT_ERRORS_FILE = 'packages/lodestar-client/src/errors.ts'
const CLIENT_CODES_CONST = 'WIRE_ERROR_CODES'

/**
 * 今天真实树的采集结果。
 *
 * 这是**防退化**的锚：正则写错、`identity.ts` 被改名、`apps/server/src` 换目录，采集都会静默返回更少的码，
 * 而「服务端少了码」在比对里是**通过**的（服务端码集变小，自然全被客户端覆盖）。所以五个数一起钉住，
 * 任一对不上就 exit 1 并打出实际值。
 *
 * `client` 只在**删码**时同步下调（删掉几个码就减几个，否则「变少」会红）；加码不吃它：
 * 新的业务码一律先由服务端发出来、`client` 表跟着补齐，这里不用动——那正是这道守卫要抓的漂移。
 */
const GOLDEN = { server: 29, literal: 25, identity: 4, unscanned: 2, client: 28 }

/**
 * 服务端能发、客户端**故意**不认识的码。
 *
 * 只收「不是业务码」的框架级产物；**不许为了变绿往里加码**——那等于把守卫改成静默。
 */
const ALLOWLIST = [
  {
    code: 'not_found',
    // fastify 的 404 兜底（`apps/server/src/http/index.ts:23` 的 `setNotFoundHandler`）：
    // 请求打到不存在的路由时发出，不对应任何业务语义，消费方本来就只能按状态码处理。
    reason: 'setNotFoundHandler 的框架级 404，不是业务码（apps/server/src/http/index.ts:23）',
  },
]

/**
 * 静态求不出具体码的 `send({ error: <标识符> })` 调用点。
 *
 * 匹配键是「文件 + 表达式」而不是行号：行号会随重构漂移，那样守卫每天报假警。
 * 同一个文件里出现第二个同类调用点时，匹配会被第一个吃掉，多出来的那条自然变成「未登记」→ exit 1。
 */
const UNSCANNED = [
  {
    path: 'apps/server/src/http/guard.ts',
    expression: 'error.code',
    // 类型是 `IdentityErrorCode`，由源 2 覆盖；这里登记只是为了说明「标识符本身求不出值」，
    // 真正的码集合来自 `identity.ts` 的联合类型。
    reason: '取值类型是 IdentityErrorCode，由源 2（联合类型）覆盖；标识符本身静态求不出字面量',
  },
  {
    path: 'apps/server/src/http/routes-runs.ts',
    expression: 'routes.error',
    // 上游 `parse.ts` 的 readRoutes 返回 `{ ok: false; status; error: string }`——**裸 string，没有类型兜底**。
    // 今天能覆盖，纯属同文件另有四个字面量碰巧相同；所以这条必须留下来报账，不能当「已覆盖」删掉。
    reason: 'readRoutes 的 error 是裸 string（apps/server/src/http/parse.ts:82），无类型兜底，静态无法枚举',
  },
]

const LITERAL_PATTERN = /error:\s*'([a-z][a-z0-9_]*)'/g
const IDENTIFIER_VALUE_PATTERN = /error:\s*([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*(?=[,}\n])/g

const toPosix = (path) => path.split(sep).join('/')

/** 字符偏移 → 1 起的行号。 */
function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1
  return line
}

/** `openIndex` 指向 `(`，返回与之配对的 `)` 的下标；跳过字符串与注释，找不到返回 -1。 */
function matchingParen(text, openIndex) {
  let depth = 0
  for (let i = openIndex; i < text.length; i += 1) {
    const char = text[i]
    if (char === '/' && text[i + 1] === '/') {
      i = text.indexOf('\n', i)
      if (i === -1) return -1
      continue
    }
    if (char === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2)
      if (i === -1) return -1
      i += 1
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      i += 1
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\') i += 1
        i += 1
      }
      continue
    }
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** 所有 `…send(…)` 调用的实参范围：`{ start, args }`，`start` 是实参在全文里的起点。 */
function sendCalls(text) {
  const calls = []
  const pattern = /\bsend\s*\(/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const open = match.index + match[0].length - 1
    const close = matchingParen(text, open)
    if (close === -1) continue
    calls.push({ start: open + 1, args: text.slice(open + 1, close) })
    pattern.lastIndex = close
  }
  return calls
}

/** 从 `type <name> = …` 的联合类型里取成员（支持跨行写法，到 `|` 链结束为止）。 */
export function parseUnionMembers(source, typeName) {
  const match = new RegExp(`(?:export\\s+)?type\\s+${typeName}\\s*=`).exec(source)
  if (match === null) return []
  const tail = source.slice(match.index + match[0].length)
  const lines = tail.split('\n')
  const chunk = []
  for (let i = 0; i < lines.length; i += 1) {
    chunk.push(lines[i])
    const next = lines[i + 1]
    const endsWithPipe = lines[i].trim().endsWith('|')
    if (!endsWithPipe && (next === undefined || !next.trim().startsWith('|'))) break
  }
  const members = [...chunk.join('\n').matchAll(/'([a-z][a-z0-9_]*)'/g)].map((member) => member[1])
  return [...new Set(members)]
}

/** 从 `const <name> = [ '…' ]` 的字符串数组里取元素（客户端那张表的唯一真源）。 */
export function parseStringArray(source, constName) {
  const declaration = source.indexOf(`const ${constName} = [`)
  if (declaration === -1) throw new Error(`找不到 \`const ${constName} = [\`：客户端码表改名或挪走了？`)
  const open = source.indexOf('[', declaration)
  const close = source.indexOf(']', open)
  if (close === -1) throw new Error(`\`${constName}\` 的数组没有闭合`)
  return [...source.slice(open + 1, close).matchAll(/'([a-z][a-z0-9_]*)'/g)].map((member) => member[1])
}

/**
 * 采集（纯函数，不碰磁盘）。
 *
 * `sources.files` 是 `{ path, text }[]`（`path` 用 posix 分隔符）；`sources.identity` 是同一批里
 * 那个声明身份码联合类型的文件——单独给一份，是因为它同时参与字面量扫描（今天 0 个）与联合类型解析。
 */
export function collectFromSources(sources) {
  /** code → 出处列表（`path:line`，去重后按出现顺序）。 */
  const literal = new Map()
  const unscanned = []

  for (const file of sources.files) {
    for (const match of file.text.matchAll(LITERAL_PATTERN)) {
      const code = match[1]
      const origins = literal.get(code) ?? []
      origins.push(`${file.path}:${lineOf(file.text, match.index)}`)
      literal.set(code, origins)
    }
    for (const call of sendCalls(file.text)) {
      for (const match of call.args.matchAll(IDENTIFIER_VALUE_PATTERN)) {
        const index = call.start + match.index
        unscanned.push({
          path: file.path,
          line: lineOf(file.text, index),
          expression: match[1].replace(/\s+/g, ''),
        })
      }
    }
  }

  return {
    literal,
    identity: parseUnionMembers(sources.identity.text, IDENTITY_TYPE),
    unscanned,
  }
}

/**
 * 比对（纯函数）：`missing` 是「服务端发得出、客户端不认识且没豁免」，`stale` 是「客户端有、服务端不发」。
 *
 * `stale` 只提醒不阻断：表驱动重构（task-149）与「spec 先合、server 后合」都会让活码暂时看起来是死码，
 * 死码留着无害，删掉活码要发版。`unknownUnscanned` 则是 fail closed 的那一侧。
 */
export function evaluate({ collected, clientCodes, allowlist = ALLOWLIST, unscanned = UNSCANNED }) {
  const serverCodes = new Set([...collected.literal.keys(), ...collected.identity])
  const allowed = new Set(allowlist.map((entry) => entry.code))
  const known = new Set(clientCodes)

  const missing = [...serverCodes]
    .filter((code) => !known.has(code) && !allowed.has(code))
    .sort()
    .map((code) => ({ code, origins: collected.literal.get(code) ?? [] }))
  const stale = [...known].filter((code) => !serverCodes.has(code)).sort()

  const budget = new Map(unscanned.map((entry) => [`${entry.path}\u0000${entry.expression}`, 1]))
  const unknownUnscanned = []
  for (const site of collected.unscanned) {
    const key = `${site.path}\u0000${site.expression}`
    const left = budget.get(key) ?? 0
    if (left > 0) budget.set(key, left - 1)
    else unknownUnscanned.push(site)
  }

  return {
    serverCodes,
    counts: {
      server: serverCodes.size,
      literal: collected.literal.size,
      identity: collected.identity.length,
      unscanned: collected.unscanned.length,
      client: clientCodes.length,
      allowlisted: allowlist.length,
    },
    missing,
    stale,
    unknownUnscanned,
  }
}

const formatCounts = (counts) =>
  `server=${counts.server} (literal=${counts.literal} identity=${counts.identity} unscanned=${counts.unscanned}) client=${counts.client} allowlisted=${counts.allowlisted}`

/** 四组内存夹具：解析正确 + 两个负例（对象值不产出码、标识符值计入 UNSCANNED）。 */
function selfTest() {
  const assertEqual = (label, actual, expected) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
    }
  }

  const emptySources = (files, identity) => ({ files, identity })

  // 1. 联合类型（跨行写法）→ 解析出成员
  const union = parseUnionMembers("export type IdentityErrorCode =\n  | 'missing_identity'\n  | 'missing_credential'\n", IDENTITY_TYPE)
  assertEqual('夹具 1 联合类型', union, ['missing_identity', 'missing_credential'])

  // 2. 字面量片段（单行 + 跨行 send）→ 解析出码
  const literalSource = [
    "reply.code(400).send({ error: 'invalid_input', message: 'x' })",
    'return reply.code(404).send({',
    "  error: 'run_finished',",
    '})',
  ].join('\n')
  const literal = collectFromSources(emptySources([{ path: 'fixture.ts', text: literalSource }], { text: '' }))
  assertEqual('夹具 2 字面量', [...literal.literal.keys()].sort(), ['invalid_input', 'run_finished'])

  // 3. 负例：对象值不产出码，且**恰好 0 个**（不是「不崩」）
  const objectValue = collectFromSources(
    emptySources([{ path: 'fixture.ts', text: "const provisional = { error: { code: 'x', message: 'y' } }" }], { text: '' })
  )
  assertEqual('夹具 3 对象值', objectValue.literal.size, 0)

  // 4. `send({ error: routes.error })` → 计入 UNSCANNED，不产出码
  const identifier = collectFromSources(
    emptySources([{ path: 'fixture.ts', text: 'if (!routes.ok) return reply.send({ error: routes.error, message: routes.message })' }], {
      text: '',
    })
  )
  assertEqual('夹具 4 标识符值 literal', identifier.literal.size, 0)
  assertEqual(
    '夹具 4 标识符值 UNSCANNED',
    identifier.unscanned.map((site) => [site.path, site.line, site.expression]),
    [['fixture.ts', 1, 'routes.error']]
  )

  console.log('self-test ok: 4')
}

async function readServerSources() {
  const dir = join(root, SERVER_SRC)
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue
    const path = toPosix(join(entry.parentPath ?? entry.path, entry.name)).replace(`${rootPosix}/`, '')
    files.push({ path, text: await readFile(join(root, path), 'utf8') })
  }
  files.sort((left, right) => left.path.localeCompare(right.path))
  return files
}

async function main() {
  const files = await readServerSources()
  const identity = files.find((file) => file.path === IDENTITY_FILE) ?? { path: IDENTITY_FILE, text: '' }
  const collected = collectFromSources({ files, identity })
  const clientCodes = parseStringArray(await readFile(join(root, CLIENT_ERRORS_FILE), 'utf8'), CLIENT_CODES_CONST)
  const result = evaluate({ collected, clientCodes })
  const { counts } = result

  let failed = false

  const drifted = []
  for (const [key, expected] of Object.entries(GOLDEN)) {
    const actual = counts[key]
    if (actual === expected) continue
    // `client` 只拦**变少**这一侧：多于黄金数说明有人往表里加了码（补码本来就是这张卡之后的日常），
    // 加码必须 exit 0——否则每补一个码都要先改一遍守卫常量，守卫就成了阻力。变少才是采集/解析退化，
    // 而那正是这张黄金表要拦的东西。服务端那四个数两个方向都拦：变少是退化，变多是世界真的变了，
    // 都该有人看一眼。
    if (key === 'client' && actual > expected) {
      console.warn(`WARN     client table grew: ${expected} → ${actual}（若刚补了码，把脚本里的 GOLDEN.client 一起改）`)
      continue
    }
    drifted.push([key, expected])
  }
  if (drifted.length > 0) {
    console.error('wire codes: 采集结果与黄金计数不一致（采集逻辑退化了，或服务端真变了——先查清是哪一种）')
    for (const [key, expected] of drifted) console.error(`  ${key}  期望 ${expected}，实际 ${counts[key]}`)
    console.error(`  golden counts: ${formatCounts(counts)}`)
    failed = true
  }

  for (const site of result.unknownUnscanned) {
    console.error(`UNSCANNED  ${site.path}:${site.line}  ${site.expression}`)
    console.error('  这个 send({ error: <标识符> }) 静态求不出码：要么改成字面量，要么登记进脚本的 UNSCANNED 并写清理由。')
    failed = true
  }

  for (const item of result.missing) {
    const origin = item.origins[0] === undefined ? 'src: 无字面量出处（来自联合类型）' : `src: ${item.origins[0]}`
    console.error(`MISSING  ${item.code}（${origin}）`)
  }
  if (result.missing.length > 0) {
    console.error('修法：把上列码补进 packages/lodestar-client/src/errors.ts 的 WIRE_ERROR_CODES（并加一句「谁返回、调用方该做什么」）。')
    failed = true
  }

  // 只提醒不阻断：表驱动重构与「spec 先合、server 后合」都会让活码暂时看起来是死码。
  for (const code of result.stale) console.warn(`WARN     staleness: ${code}`)

  if (failed) {
    process.exitCode = 1
    return
  }
  console.log(`wire codes ok: ${formatCounts(counts)}`)
}

if (process.argv.includes('--self-test')) {
  try {
    selfTest()
  } catch (error) {
    console.error(`self-test failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
} else {
  await main()
}
