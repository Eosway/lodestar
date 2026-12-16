/**
 * 会话条目的类型与运行时校验（`06-decision.md` §2.1 / §2.2，命名以 `07-field-alignment.md` 为准）。
 *
 * 形状分两层，读代码前先分清：
 * - `Item` 是**行形状**：id / conversation_id / run_id / seq / type / role / call_id 与四个审批列
 *   都是一列，`payload` 只装该类型自己的内容（`06` §2.1）。
 * - `role` / `call_id` 之所以在行上而不在 payload 里：它们要参与唯一索引
 *   （`idx_items_call_output ON items(conversation_id, call_id) WHERE type='function_call_output'`）
 *   与查询条件，塞进 JSON 就建不出索引。
 *
 * 三个跟外部对齐的决定：
 * - `type` 与它的值照 OpenAI 的 item（`message` / `function_call` / `function_call_output`），
 *   外加我们自己的 `system` / `summary` / `reasoning`。
 * - `function_call.arguments` 存**JSON 字符串原样**，不是对象：这是 OpenAI 的形状（`01` §1.3:79），
 *   也是本仓「工具入参逐字节可重放」的前提（pi 入站即 `JSON.parse`、出站再 `stringify`）。
 * - `function_call_output.is_error` 是**必需** boolean：OpenAI 两侧都没有错误位（`01` §1.5），
 *   失败只能编进 `output` 字符串；我们内部要靠这个布尔位驱动 UI 与重试。
 *
 * 校验风格：`parseItem` 是**校验**入口，逐字段检查并抛出带字段路径与期望的错误；但它今天
 * 在生产链路上没有调用点（存储层直接落库、回放直接读行），所以形状的真守卫是
 * `items.test.ts` 的运行时用例，而不是某条写路径——别把「唯一入口」读成「写入都会过它」。
 * 不做静默忽略，也不补默认值——空串不是 NULL 的替身，缺键不是 `false` 的替身。
 */

import { ERROR_CODES, type ErrorCode } from './errors.js'
import type { ToolChartPayload } from './events.js'
import type { ConfirmationCard } from './confirmation.js'
import { UI_CHART_KINDS } from './ui.js'

export const ITEM_TYPES = [
  'message',
  'function_call',
  'function_call_output',
  'system',
  'summary',
  'reasoning',
  /**
   * 人在面板上填好的一张表单：**原始值**，只增不改（改就是新提交一条）。
   *
   * 不复用 `message` 的原因：`message` 是对话内容（模型读得到、可以再被引用），
   * 而这条是「人提交的一次输入」——它要能按 `source_item_id` 反查出由它生成的那次调用，
   * 回放时也要能区分「模型说的」与「人填的」。混进 `message` 会让这两种来源再也分不开。
   */
  'form_submission',
] as const

export type ItemType = (typeof ITEM_TYPES)[number]

/**
 * id 前缀。真源永远是 `type` 列；前缀只用于调试时一眼看出这是什么条目（`06` §2.1 注释）。
 * `msg_` / `fco_` 等并非 OpenAI 的约定（`01` §1.3:82 只有 `fc_` / `call_`），已登记为自造。
 */
export const ITEM_ID_PREFIX: Record<ItemType, string> = {
  message: 'msg_',
  function_call: 'fc_',
  function_call_output: 'fco_',
  system: 'sys_',
  summary: 'sum_',
  reasoning: 'rsn_',
  form_submission: 'form_',
}

/**
 * 审批状态，只在 `function_call` 上有意义（其余类型恒 `null`）。
 *
 * 单向流转 `pending → approved | rejected | expired`；条件更新的原子性由存储层负责
 * （`WHERE approval_status='pending'`，影响 0 行即 409），这里只定义词表。
 */
export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const

export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number]

/**
 * run 状态。四值而非 OpenAI 的六值：`queued` 我们没有队列，`incomplete` 我们没有这个语义
 * （`07` §1）。
 */
export const RUN_STATUSES = ['in_progress', 'completed', 'failed', 'cancelled'] as const

export type RunStatus = (typeof RUN_STATUSES)[number]

/**
 * 按 `type` 定形的载荷。
 *
 * 这张联合**不是**用 `type` 判别的那种判别联合——`payload` 单独一个字段时无法靠它收窄，
 * 收窄要靠 `parseItem` 或调用方自己按 `item.type` 分支。保持扁平是因为 `payload` 直接对应
 * 一行里的 JSON 列；代价是静态类型偏宽，由 `items.test.ts` 的运行时用例兜住。
 *
 * 字段名一律 camel：JSON 列内部用 camel，行上的列用 snake（与 SQLite 列名一致）。
 */
export type ItemPayload =
  /** system：`sections` 按名替换/删除，`toolsAdded`/`toolsRemoved` 是 pi 的中途改工具语义。 */
  | { content: string; sections?: Record<string, string | null>; toolsAdded?: unknown[]; toolsRemoved?: string[] }
  | { content: string }
  /**
   * function_call：`arguments` 是 JSON 字符串原样，**不是**对象。`call_id` 在行上。
   *
   * `summary`/`card` 由**内核生成**，不是模型产出：模型只给 `name` 与 `arguments`。
   * 它们落库是为了回放时重建同一张审批卡（卡上那句摘要、这张卡属于哪一类），
   * 模型侧不读——组装只取 `name` 与 `arguments`。
   */
  | { name: string; arguments: string; summary?: string; card?: ConfirmationCard }
  /**
   * function_call_output：`elapsedMs`/`waitMs` 是这次调用的计时（与 SSE `tool.end` 同源），
   * `code` 只在「本轮被中止、没拿到真正输出」时出现。
   */
  | {
      output: string
      is_error: boolean
      truncated?: boolean
      elapsedMs?: number
      waitMs?: number
      code?: ErrorCode
      /**
       * 给界面画的投影（≤200 点），与 `tool.end.chart` 同源。
       *
       * 条目是回放的唯一来源：事件流里那张图不落条目，历史会话就永远画不出来。
       * 模型侧不读它——组装只取 `output` 与 `is_error`。
       */
      chart?: ToolChartPayload
      /**
       * 这次调用缺了哪些必填参数（`tool.end.missing` 的落库副本）。只有入参校验收到了 `required` 缺项时才有：
       * 类型错、权限拒、其它失败都**不得**出现这个键；空数组等同于没有。刷新后缺参表单靠它重建。
       */
      readonly missing?: readonly string[]
    }
  /** reasoning：照 OpenAI 的 reasoning item；默认不注入上下文（`06` §2.2）。 */
  | { summary?: string; encrypted_content?: string }
  /** summary：`uptoSeq` 是这段摘要覆盖到的源序（含），不是摘要自身的 seq。 */
  | { content: string; uptoSeq: number; model: string }
  /**
   * form_submission：人在面板上填的**原始值**。
   *
   * `values` 是逐字段的提交值，形状由该工具的 `inputSchema` 决定，因此这里只能是 `Record`——
   * 校验发生在入库之前（服务端用同一个 `validateInput` 校验），条目层不再重复一遍 schema 语义。
   * 它**含敏感字段**（设备 sn、名称等），日志与审计都只记 `{conversationId, tool, formItemId}`。
   */
  | { tool: string; values: Record<string, unknown> }

/** 一条会话条目。字段与 `06` §2.1 的列一一对应。 */
export interface Item {
  id: string
  conversation_id: string
  /** 产生它的那一轮；`system` / `summary` 不是某一轮产生的，为 `null`。 */
  run_id: string | null
  /** 会话级源序：按模型产出的顺序分配，跨轮单调、严格递增无空洞。完成时刻另记 `completed_at`。 */
  seq: number
  type: ItemType
  /** 仅 `message`：其余类型恒 `null`。 */
  role: 'user' | 'assistant' | null
  /** 仅 `function_call` / `function_call_output`：配对靠它，唯一索引也靠它。 */
  call_id: string | null
  payload: ItemPayload
  /** epoch ms。 */
  created_at: number
  /** 完成时刻（epoch ms）：与源序解耦，并行工具必需。 */
  completed_at: number | null
  approval_status: ApprovalStatus | null
  approval_expires_at: number | null
  approval_decided_at: number | null
  /** actor_id；到期由系统写 `'system'`。 */
  approval_decided_by: string | null
  /**
   * 由哪条 `form_submission` 生成了这条调用（人填表 → 待批调用）。
   *
   * 幂等锚：`(conversation_id, source_item_id)` 上有一条唯一部分索引，
   * 同一个提交重复发送只会命中既有那条，不会写出第二份调用。
   * 其余条目（不是人填表生成的）缺省不设这个键。
   */
  source_item_id?: string | null
}

/** id 后缀允许的字符：URL 安全、日志友好，且不会与分隔符（`_`）混淆。 */
const ITEM_ID_SUFFIX_PATTERN = /^[A-Za-z0-9-]+$/

const ITEM_FIELDS = [
  'id',
  'conversation_id',
  'run_id',
  'seq',
  'type',
  'role',
  'call_id',
  'payload',
  'created_at',
  'completed_at',
  'approval_status',
  'approval_expires_at',
  'approval_decided_at',
  'approval_decided_by',
] as const

/** 每种 `type` 允许的载荷字段——顺序即错误消息里列出的顺序。 */
const PAYLOAD_FIELDS: Record<ItemType, readonly string[]> = {
  message: ['content'],
  /**
   * `summary`/`card` 由**内核生成**，不是模型产出：模型只给 `name` 与 `arguments`，
   * 这两个键是内核知道、而模型不知道的展示信息（审批卡上那句摘要、这张卡属于哪一类）。
   * 它们随条目落库，是为了回放时能重建同一张卡，而不是为了喂回模型。
   */
  function_call: ['name', 'arguments', 'summary', 'card'],
  function_call_output: ['output', 'is_error', 'truncated', 'elapsedMs', 'waitMs', 'code', 'chart', 'missing'],
  system: ['content', 'sections', 'toolsAdded', 'toolsRemoved'],
  summary: ['content', 'uptoSeq', 'model'],
  reasoning: ['summary', 'encrypted_content'],
  /** 人填的原始值：`tool` 是这次提交给哪个工具，`values` 是逐字段的值（含敏感字段，不进日志）。 */
  form_submission: ['tool', 'values'],
}

/** 只有这两类条目带 `call_id`（配对与唯一索引的前提）。 */
const CALL_ID_TYPES: readonly ItemType[] = ['function_call', 'function_call_output']

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'string') return `string ${JSON.stringify(value)}`
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return `${typeof value} ${String(value)}`
  if (typeof value === 'object') return 'object'
  return String(value)
}

/** 校验失败的唯一出口：消息必须能定位到字段（`payload.arguments`）并说清期望什么。 */
function fail(path: string, expected: string, actual: unknown): never {
  throw new Error(`${path}: expected ${expected}, got ${describeValue(actual)}`)
}

/** 路径拼接：顶层字段直接用字段名（`seq`），嵌套字段带父名（`payload.arguments`）。 */
function at(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'object', value)
  return value as Record<string, unknown>
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(at(path, key), `no extra field (allowed: ${allowed.join('|')})`, record[key])
  }
}

function requireString(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key]
  if (typeof value !== 'string') fail(at(path, key), 'string', value)
  return value
}

function optionalString(record: Record<string, unknown>, key: string, path: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail(at(path, key), 'string', value)
  return value
}

function optionalBoolean(record: Record<string, unknown>, key: string, path: string): boolean | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') fail(at(path, key), 'boolean', value)
  return value
}

function requireBoolean(record: Record<string, unknown>, key: string, path: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') fail(at(path, key), 'boolean', value)
  return value
}

/** 非负整数（epoch ms 或源序）。 */
function requireCount(record: Record<string, unknown>, key: string, path: string, expected = 'non-negative integer'): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) fail(at(path, key), expected, value)
  return value
}

/** 可选的非负整数：缺键就返回 `undefined`，有值就必须是计数（毫秒也走这条）。 */
function optionalCount(record: Record<string, unknown>, key: string, path: string): number | undefined {
  if (record[key] === undefined) return undefined
  return requireCount(record, key, path)
}

/**
 * 可空字符串列：`null` 是合法值（列可为空），但**键必须存在**。
 *
 * 与 `optionalString` 的差别不是细节：`Item` 里这些字段是非可选的，缺键说明写入端漏了列，
 * 而「漏列」与「明确为空」在审批语义里是两件事（谁决定、什么时候到期，缺了就没法追）。
 */
function nullableString(record: Record<string, unknown>, key: string, path: string): string | null {
  const value = record[key]
  if (value === undefined) fail(at(path, key), 'string or null', value)
  if (value === null) return null
  if (typeof value !== 'string') fail(at(path, key), 'string or null', value)
  return value
}

/** 可空 epoch ms 列：同上，键必须存在。 */
function nullableCount(record: Record<string, unknown>, key: string, path: string): number | null {
  const value = record[key]
  if (value === undefined) fail(at(path, key), 'non-negative integer or null', value)
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) fail(at(path, key), 'non-negative integer or null', value)
  return value
}

/**
 * 可空 id 列（`run_id` / `call_id`）：非空字符串或 `null`。
 *
 * **空串一律拒绝**。空串当 NULL 的哨兵会造出第二个真相源：查「没有 run 的条目」要写
 * `run_id IS NULL OR run_id = ''`，唯一索引上 `''` 又会互相撞。这是它必须被挡住的原因，
 * 不是风格偏好。
 */
function nullableId(record: Record<string, unknown>, key: string, path: string): string | null {
  const value = record[key]
  if (value === undefined) fail(at(path, key), 'non-empty string or null', value)
  if (value === null) return null
  if (typeof value !== 'string') fail(at(path, key), 'non-empty string or null', value)
  if (value.length === 0) fail(at(path, key), 'non-empty string or null (empty string is not a NULL sentinel)', value)
  return value
}

/** `JSON.stringify` 之后的 UTF-8 字节数；逐码点算，不依赖 `TextEncoder` 与 `Buffer`。 */
function utf8Length(text: string): number {
  let bytes = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

/** 单图点数上限：与运行时截断口径一致（`tool.end.chart` 也按 200 点封顶）。 */
const CHART_MAX_POINTS = 200
/** 单图曲线条数上限：与 `tool.schema.json` 的 `$defs.chart` 声明一致。 */
const CHART_MAX_SERIES = 8
/** 横轴单个标签的字符上限（**码点**，不拆半个 emoji）。 */
const CHART_MAX_POINT_CHARS = 64
/**
 * 整张图序列化后的 UTF-8 字节上限：32 KiB，与运行时的 `CHART_MAX_BYTES` 同值。
 *
 * 图的定位是界面元数据，不是数据通道：没有这条上界时，200 点 × 10 万字符标签能把一条
 * 条目撑到几十 MB。写成常量而不是直接内联，是为了让读端能引用同一个人话上限。
 */
const CHART_MAX_BYTES = 32 * 1024

/**
 * 图表投影的形状校验。
 *
 * 严格校验的理由与计时字段不同：这张图会被面板直接画出来，形状写错不是「少一个数」，
 * 而是画错一张图。`truncated` 只接受 `true`——`false` 与「没截断」是同一件事，多一种写法
 * 就多一种读端要处理的状态。
 */
function parseChart(record: Record<string, unknown>, path: string): void {
  const value = record.chart
  if (value === undefined) return
  const chart = asRecord(value, at(path, 'chart'))
  const chartPath = at(path, 'chart')

  const kind = chart.kind
  if (typeof kind !== 'string' || !(UI_CHART_KINDS as readonly string[]).includes(kind)) {
    fail(at(chartPath, 'kind'), `one of UI_CHART_KINDS (${UI_CHART_KINDS.join(' | ')})`, kind)
  }
  optionalString(chart, 'title', chartPath)
  optionalString(chart, 'xLabel', chartPath)
  optionalString(chart, 'yLabel', chartPath)
  if (chart.truncated !== undefined && chart.truncated !== true) {
    fail(at(chartPath, 'truncated'), 'true when present (false and absent mean the same thing)', chart.truncated)
  }

  const x = chart.x
  if (!Array.isArray(x)) fail(at(chartPath, 'x'), 'array of string or number', x)
  if (x.length > CHART_MAX_POINTS) fail(at(chartPath, 'x'), `at most ${CHART_MAX_POINTS} points`, x.length)
  for (const [index, point] of x.entries()) {
    if (typeof point !== 'string' && typeof point !== 'number') fail(at(chartPath, `x[${index}]`), 'string or number', point)
    // 标签按码点数：`Array.from` 才算得出 emoji 是一个字符还是两个。
    if (typeof point === 'string' && Array.from(point).length > CHART_MAX_POINT_CHARS) {
      fail(at(chartPath, `x[${index}]`), `at most ${CHART_MAX_POINT_CHARS} characters`, Array.from(point).length)
    }
  }

  const series = chart.series
  if (!Array.isArray(series)) fail(at(chartPath, 'series'), 'array of {name, y}', series)
  if (series.length > CHART_MAX_SERIES) fail(at(chartPath, 'series'), `at most ${CHART_MAX_SERIES} series`, series.length)
  for (const [index, entry] of series.entries()) {
    const seriesPath = at(chartPath, `series[${index}]`)
    const item = asRecord(entry, seriesPath)
    requireString(item, 'name', seriesPath)
    const ys = item.y
    if (!Array.isArray(ys)) fail(at(seriesPath, 'y'), 'array of number or null', ys)
    if (ys.length > CHART_MAX_POINTS) fail(at(seriesPath, 'y'), `at most ${CHART_MAX_POINTS} points`, ys.length)
    for (const [pointIndex, point] of ys.entries()) {
      if (point !== null && typeof point !== 'number') fail(at(seriesPath, `y[${pointIndex}]`), 'number or null', point)
    }
  }

  // 整图字节上界放在最后：形状都对之后再量体积，错误文案才不会被「先撞形状」挡掉。
  // 自己数字节而不是 `TextEncoder`：这个包零依赖、不给宿主定 lib（浏览器与 node 都用），
  // 引 `TextEncoder` 会让类型检查在没有 DOM lib 的工程里失败。逐码点数与 `TextEncoder` 同值。
  const bytes = utf8Length(JSON.stringify(value))
  if (bytes > CHART_MAX_BYTES) fail(chartPath, `at most ${CHART_MAX_BYTES} bytes when serialized`, bytes)
}

function parsePayload(type: ItemType, value: unknown): ItemPayload {
  const path = 'payload'
  const payload = asRecord(value, path)
  rejectUnknownKeys(payload, PAYLOAD_FIELDS[type], path)

  switch (type) {
    case 'message': {
      requireString(payload, 'content', path)
      return payload as ItemPayload
    }
    case 'function_call': {
      requireString(payload, 'name', path)
      // 期望写「JSON string」而不是「string」：这条断言的全部意义是挡住「已经 parse 过的对象」。
      // 传对象进来会让「存进去是对象、回放时 stringify」悄悄改写字节，而字节保真正是本仓存字符串的理由。
      const args = payload.arguments
      if (typeof args !== 'string') fail(at(path, 'arguments'), 'JSON string', args)
      return payload as ItemPayload
    }
    case 'function_call_output': {
      requireString(payload, 'output', path)
      requireBoolean(payload, 'is_error', path)
      optionalBoolean(payload, 'truncated', path)
      // 计时：非负整数毫秒。`waitMs` 没用过确认时不写这个键（不是 0），两者都可选。
      optionalCount(payload, 'elapsedMs', path)
      optionalCount(payload, 'waitMs', path)
      // 中止码：必须是我们认识的码。不认识的码等于写端编了一个新状态，读端只能猜。
      const code = optionalString(payload, 'code', path)
      if (code !== undefined && !(ERROR_CODES as readonly string[]).includes(code)) {
        fail(at(path, 'code'), 'one of ERROR_CODES (an unknown code is OUTPUT_INVALID)', code)
      }
      parseChart(payload, path)
      // 缺参清单：字符串数组。空数组等同于没有（读端按「非空才算缺参」判），但写端不该把 `[]` 当哨兵。
      parseStringArray(payload, 'missing', path)
      return payload as ItemPayload
    }
    case 'system': {
      requireString(payload, 'content', path)
      parseSections(payload, path)
      parseStringArray(payload, 'toolsRemoved', path)
      const added = payload.toolsAdded
      if (added !== undefined && !Array.isArray(added)) fail(at(path, 'toolsAdded'), 'array', added)
      return payload as ItemPayload
    }
    case 'form_submission': {
      requireString(payload, 'tool', path)
      // `values` 必须是对象：数组与 null 都能通过「typeof === 'object'」的松检查，
      // 而它们在库里会变成「一条读不回来的提交」——这里就挡掉。
      const values = payload.values
      if (typeof values !== 'object' || values === null || Array.isArray(values)) {
        fail(at(path, 'values'), 'object', values)
      }
      return payload as ItemPayload
    }
    case 'summary': {
      requireString(payload, 'content', path)
      requireCount(payload, 'uptoSeq', path)
      requireString(payload, 'model', path)
      return payload as ItemPayload
    }
    case 'reasoning': {
      optionalString(payload, 'summary', path)
      optionalString(payload, 'encrypted_content', path)
      return payload as ItemPayload
    }
  }
}

/** `system.sections`：按名替换/删除提示词章节，值为 `null` 表示删掉这一节。 */
function parseSections(payload: Record<string, unknown>, path: string): void {
  const sections = payload.sections
  if (sections === undefined) return
  const record = asRecord(sections, at(path, 'sections'))
  for (const [name, text] of Object.entries(record)) {
    if (text !== null && typeof text !== 'string') fail(`${at(path, 'sections')}.${name}`, 'string or null', text)
  }
}

function parseStringArray(payload: Record<string, unknown>, key: string, path: string): void {
  const value = payload[key]
  if (value === undefined) return
  if (!Array.isArray(value)) fail(at(path, key), 'array of string', value)
  value.forEach((entry, index) => {
    if (typeof entry !== 'string') fail(`${at(path, key)}[${index}]`, 'string', entry)
  })
}

/** `role` 只在 `message` 上成立，且必须二选一。 */
function parseRole(type: ItemType, item: Record<string, unknown>): 'user' | 'assistant' | null {
  const role = item.role
  if (role === undefined) fail('role', "'user'|'assistant' or null", role)
  if (type !== 'message') {
    if (role !== null) fail('role', `null (item type ${type} has no role)`, role)
    return null
  }
  if (role !== 'user' && role !== 'assistant') fail('role', "'user'|'assistant'", role)
  return role
}

/** `call_id` 只在两条工具臂上成立；`function_call_output` 缺它就等于失去配对键。 */
function parseCallId(type: ItemType, item: Record<string, unknown>): string | null {
  const callId = nullableId(item, 'call_id', '')
  if (!CALL_ID_TYPES.includes(type)) {
    if (callId !== null) fail('call_id', `null (item type ${type} has no call_id)`, callId)
    return null
  }
  if (callId === null) fail('call_id', `non-empty string (required by item type ${type})`, callId)
  return callId
}

/**
 * 审批四列同生同灭：`approval_status` 非空时只允许出现在 `function_call` 上；
 * 状态为空时，另外三列必须也为空（否则「没有审批却有人决定了」）。
 */
function parseApproval(
  type: ItemType,
  item: Record<string, unknown>
): { status: ApprovalStatus | null; expiresAt: number | null; decidedAt: number | null; decidedBy: string | null } {
  const status = item.approval_status
  if (status === undefined) fail('approval_status', `one of ${APPROVAL_STATUSES.join('|')}|null`, status)
  if (status !== null && !(APPROVAL_STATUSES as readonly unknown[]).includes(status)) {
    fail('approval_status', `one of ${APPROVAL_STATUSES.join('|')}|null`, status)
  }
  const expiresAt = nullableCount(item, 'approval_expires_at', '')
  const decidedAt = nullableCount(item, 'approval_decided_at', '')
  const decidedBy = nullableString(item, 'approval_decided_by', '')

  if (type !== 'function_call') {
    // 静默清空比报错更危险：审批卡会挂在一条从不执行的条目上。
    if (status !== null) fail('approval_status', `null (only function_call carries an approval; item type is ${type})`, status)
    if (expiresAt !== null) fail('approval_expires_at', `null (only function_call carries an approval; item type is ${type})`, expiresAt)
    if (decidedAt !== null) fail('approval_decided_at', `null (only function_call carries an approval; item type is ${type})`, decidedAt)
    if (decidedBy !== null) fail('approval_decided_by', `null (only function_call carries an approval; item type is ${type})`, decidedBy)
    return { status: null, expiresAt: null, decidedAt: null, decidedBy: null }
  }

  if (status === null) {
    if (expiresAt !== null) fail('approval_expires_at', 'null (no approval is pending or decided)', expiresAt)
    if (decidedAt !== null) fail('approval_decided_at', 'null (no approval is pending or decided)', decidedAt)
    if (decidedBy !== null) fail('approval_decided_by', 'null (no approval is pending or decided)', decidedBy)
  }
  return { status: status as ApprovalStatus | null, expiresAt, decidedAt, decidedBy }
}

/**
 * 把一行（来自 SQLite、JSON 或测试夹具）校成 `Item`。
 *
 * 通过后返回的对象与入参**逐字段相等**：不补默认值、不改写值、不做类型转换。返回新对象只是为了
 * 让类型站得住（入参是 `unknown`）；调用方拿到的值就是它给的值。
 */
export function parseItem(input: unknown): Item {
  const item = asRecord(input, 'item')
  rejectUnknownKeys(item, ITEM_FIELDS, '')

  const type = item.type
  if (typeof type !== 'string' || !(ITEM_TYPES as readonly string[]).includes(type)) {
    fail('type', `one of ${ITEM_TYPES.join('|')}`, type)
  }
  const itemType = type as ItemType

  const id = requireString(item, 'id', '')
  if (!id.startsWith(ITEM_ID_PREFIX[itemType])) fail('id', `prefix ${JSON.stringify(ITEM_ID_PREFIX[itemType])}`, id)

  const conversationId = requireString(item, 'conversation_id', '')
  const runId = nullableId(item, 'run_id', '')

  const seq = requireCount(item, 'seq', '', 'non-negative integer (source order)')

  const role = parseRole(itemType, item)
  const callId = parseCallId(itemType, item)
  const payload = parsePayload(itemType, item.payload)

  const createdAt = requireCount(item, 'created_at', '')
  const completedAt = nullableCount(item, 'completed_at', '')
  const approval = parseApproval(itemType, item)

  return {
    id,
    conversation_id: conversationId,
    run_id: runId,
    seq,
    type: itemType,
    role,
    call_id: callId,
    payload,
    created_at: createdAt,
    completed_at: completedAt,
    approval_status: approval.status,
    approval_expires_at: approval.expiresAt,
    approval_decided_at: approval.decidedAt,
    approval_decided_by: approval.decidedBy,
  }
}

/**
 * 铸一个条目 id：`前缀 + 后缀`（如 `msg_7f3a`）。
 *
 * 后缀由调用方给（通常是随机串或进程内计数），这里只做形状检查。`_` 不进后缀字符集：
 * 它已经是前缀与后缀之间的分隔符，混进后缀会让 `msg_a_b` 这类 id 在日志里读不出边界。
 */
export function newItemId(type: ItemType, suffix: string): string {
  if (suffix.length === 0) throw new Error('suffix: expected non-empty string, got empty string')
  if (!ITEM_ID_SUFFIX_PATTERN.test(suffix)) {
    throw new Error(`suffix: expected [A-Za-z0-9-]+ (no '_', no whitespace), got ${JSON.stringify(suffix)}`)
  }
  return `${ITEM_ID_PREFIX[type]}${suffix}`
}
