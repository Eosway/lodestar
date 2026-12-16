/**
 * 跑批执行与判分：把「一条 case」变成「起 server → 建会话 → 跑轮 → 轮询终态 → 取条目 → 判分 → 失败留证」。
 *
 * 三条设计取舍，都是被真机坑出来的：
 *
 * 1. **终态只认 `GET /runs/:id`**。`run.end` 是事件流里的通知，它到得早、也到得晚；拿它当终态，
 *    迟到的 `tool.end` 会被算到下一轮，而「超时」会被误判成「断言失败」——两者的处理完全不同。
 * 2. **每个 case 一个临时库、一个随机端口、一个 stub**。共用库会让「第二次跑」读到上一次的会话，
 *    于是并发与重复都在测同一份状态，看着全绿其实什么都没验。
 * 3. **`stub.misses`/`exhausts` 是非零就判失败**。后端 404 时模型往往还能编出一段像样的答复，
 *    「run completed」根本不能证明工具跑通了；夹具没配上必须红，且把 `fixture_missing: GET /xxx` 打出来。
 *
 * 判分是纯函数（`judgeCase`），起 server 与轮询是副作用——这样判分逻辑可以在没有模型的情况下被测。
 */

import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import { createStub } from './eval-stub.mjs'

/**
 * 线上状态值是首字母大写的（`packages/lodestar-spec/src/status.ts:41` 的 `TERMINAL_STATUSES`），
 * 用例里写的是小写（`lint` 只认 `completed|failed|cancelled`）。两边都留着不是重复：
 * 前者是 wire 值，后者是人写进 JSON 的词——判分时统一按小写比。
 */
export const RUN_TERMINAL_STATUSES = ['Completed', 'Failed', 'Cancelled', 'Expired']

/** dev 身份默认权限：跑写类用例需要 `device:write`，只给 `alarm:read` 会让工具调用直接 PERMISSION_DENIED。 */
export const DEFAULT_ACTOR_PERMISSIONS = [
  'alarm:read',
  'pipe:read',
  'device:read',
  'device:write',
  'pump:read',
  'waterMeter:read',
  'waterQuality:read',
  'leakage:read',
  'inspection:read',
  'region:read',
  'waterworks:read',
  'ui:navigate',
].join(',')

const DEFAULT_CAPSET_DIR = 'D:\\Code\\hrkj\\capset-water'
const DEFAULT_POLL_INTERVAL_MS = 200
const DEFAULT_TURN_TIMEOUT_MS = 120_000

/**
 * 轮询超时：默认 120s，`LODESTAR_EVAL_TURN_TIMEOUT_MS` 可覆盖。
 *
 * 为什么要有这个开关：换到自建模型后单轮常常 20–60s，而内核自己的 `LODESTAR_RUN_TIMEOUT_MS` 是 180s——
 * 轮询比内核先放弃，会把「跑得慢」记成「超时失败」，判据就变成了在测探针的耐心。
 * 这里让轮询至少跟内核一样宽，慢模型才不会被误杀。
 */
function turnTimeoutFromEnv() {
  const raw = (process.env.LODESTAR_EVAL_TURN_TIMEOUT_MS ?? '').trim()
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TURN_TIMEOUT_MS
}
const READY_TIMEOUT_MS = 30_000
const STDERR_TAIL_LINES = 200

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/** 取仓库短 sha；不是 git 工作树时回 `unknown`（不抛：跑批不该因为取不到 sha 而停下）。 */
export function headSha(root) {
  const result = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' })
  const sha = (result.stdout ?? '').trim()
  return sha.length > 0 ? sha : 'unknown'
}

/**
 * dist 是否比 src 旧。判据是「有 src 文件的 mtime 严格晚于入口文件」——
 * 只比目录 mtime 会漏掉「改了文件但目录没动」的情况。
 */
export function needsBuild({ root, entry = 'apps/server/dist/main.js', srcDir = 'apps/server/src' }) {
  const entryPath = resolve(root, entry)
  if (!existsSync(entryPath)) return true
  const entryMtime = statSync(entryPath).mtimeMs
  const srcPath = resolve(root, srcDir)
  if (!existsSync(srcPath)) return false
  const stack = [srcPath]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const name of readdirSync(current)) {
      const path = join(current, name)
      const stats = statSync(path)
      if (stats.isDirectory()) {
        stack.push(path)
        continue
      }
      if (stats.mtimeMs > entryMtime) return true
    }
  }
  return false
}

/** 让内核自己挑一个空闲端口：先 listen(0) 再立刻关掉，避免与并发 case 抢同一个号。 */
export async function freePort() {
  const probe = createServer()
  await new Promise((done, fail) => {
    probe.once('error', fail)
    probe.listen(0, '127.0.0.1', done)
  })
  const { port } = probe.address()
  await new Promise((done) => probe.close(done))
  return port
}

async function requestJson(url, init = {}, timeoutMs = 10_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    const text = await response.text()
    let body
    try {
      body = text.length > 0 ? JSON.parse(text) : undefined
    } catch {
      body = undefined
    }
    return { status: response.status, body, text }
  } finally {
    clearTimeout(timer)
  }
}

/** 轮询 `/capabilities` 直到 200；超时把服务端 stderr 尾部带出来（否则只看到「起不来」）。 */
export async function waitForReady({ baseUrl, timeoutMs = READY_TIMEOUT_MS, getStderr = () => '', intervalMs = 100, isAlive = () => true }) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'not attempted'
  while (Date.now() < deadline) {
    // 进程已经退出就别再等到超时：起不来与起得慢是两件事，前者要立刻报 stderr。
    if (!isAlive()) {
      throw new Error(`服务进程已退出（最后一次探测：${lastError}）`)
    }
    try {
      const probe = await requestJson(`${baseUrl}/capabilities`, {}, 2000)
      if (probe.status === 200) return probe.body
      lastError = `HTTP ${probe.status}`
    } catch (error) {
      lastError = String(error?.message ?? error)
    }
    await sleep(intervalMs)
  }
  const tail = getStderr().split('\n').slice(-20).join('\n')
  throw new Error(`服务 30s 内没有就绪（最后一次：${lastError}）\n--- server stderr（末 20 行）---\n${tail}`)
}

/**
 * dist 新鲜度：缺入口或任一 src 更新就构建。
 *
 * 放在 runner 里而不是 CLI 里：任何调用方（测试、将来的 `--full`）起 server 前都该过这一关，
 * 否则「跑了半天的其实是三天前的产物」这种事故只会由报告上的数字来揭发。
 */
export function ensureBuilt({ root, onLog = () => {} }) {
  if (!needsBuild({ root })) return false
  onLog('dist 比 src 旧，先构建：pnpm --filter @eosway/lodestar-server build')
  const build = spawnSync('pnpm', ['--filter', '@eosway/lodestar-server', 'build'], { cwd: root, stdio: 'inherit', shell: true })
  if (build.status !== 0) throw new Error(`构建失败：exit ${build.status ?? 'null'}`)
  return true
}

/**
 * 起一个内核进程：独立临时库 + 随机端口 + 指向 stub 的后端。
 *
 * 临时库路径启动前**断言不存在**；存在就删整个目录（不复用，并在日志写 `fresh db`）——
 * 复用会让「第二次跑」读到上一次的会话，重复与并发就都测不出东西了。
 */
export async function startServer(options) {
  const {
    root,
    caseId,
    tempRoot = join(tmpdir(), 'lodestar-eval'),
    capsetDir = process.env.LODESTAR_EVAL_CAPSET ?? DEFAULT_CAPSET_DIR,
    stubUrl,
    model,
    env = {},
    onLog = () => {},
    // `LODESTAR_EVAL_SERVER_ENTRY` 给测试/隔离环境一个覆写入口的通道（相对 root 或绝对路径）。
    entry = process.env.LODESTAR_EVAL_SERVER_ENTRY ?? 'apps/server/dist/main.js',
    cleanOnFailure = true,
  } = options

  // 入口不存在时先给一句人话：否则上层只能看到 Node 的 `Cannot find module '…/dist/main.js'`，
  // 分不清是「没 build」「路径写错」还是「server 自己起不来」。
  const resolvedEntry = resolve(root, entry)
  if (!existsSync(resolvedEntry)) {
    throw new Error(`服务入口不存在：${resolvedEntry}（先 \`pnpm --filter @eosway/lodestar-server build\`，或用 LODESTAR_EVAL_SERVER_ENTRY 指向可执行入口）`)
  }

  const safeCaseId = String(caseId).replace(/[^\w.-]/g, '_')
  const dir = join(tempRoot, `${safeCaseId}-${nowStamp()}-${Math.random().toString(36).slice(2, 8)}`)
  const dbPath = join(dir, 'db.sqlite')
  if (existsSync(dbPath)) {
    rmSync(dir, { recursive: true, force: true })
    onLog(`fresh db（旧库已删除）: ${dbPath}`)
  }
  mkdirSync(dir, { recursive: true })
  if (existsSync(dbPath)) throw new Error(`临时库路径本应不存在：${dbPath}`)
  onLog(`fresh db: ${dbPath}`)

  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const logPath = join(dir, 'server.log')

  const child = spawn(process.execPath, [resolvedEntry], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...model,
      ...env,
      LODESTAR_DB_PATH: dbPath,
      BACKEND_BASE_URL: stubUrl,
      PORT: String(port),
      IDENTITY_MODE: 'dev',
      CAPSET_DIR: capsetDir,
      LODESTAR_WRITE_TOOLS: 'on',
      LODESTAR_RUN_TIMEOUT_MS: '180000',
      ACTOR_PERMISSIONS: process.env.ACTOR_PERMISSIONS ?? DEFAULT_ACTOR_PERMISSIONS,
    },
  })

  const stderrLines = []
  const appendStderr = (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.length === 0) continue
      stderrLines.push(line)
      if (stderrLines.length > STDERR_TAIL_LINES) stderrLines.shift()
    }
  }
  let stdoutTail = ''
  child.stderr.on('data', appendStderr)
  child.stdout.on('data', (chunk) => {
    stdoutTail = (stdoutTail + String(chunk)).slice(-4000)
  })
  child.on('error', (error) => appendStderr(`spawn error: ${String(error?.message ?? error)}`))

  const getStderr = () => stderrLines.join('\n')
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    const exited = await Promise.race([new Promise((done) => child.once('exit', () => done(true))), sleep(3000).then(() => false)])
    if (!exited && child.exitCode === null) {
      child.kill('SIGKILL')
      await Promise.race([new Promise((done) => child.once('exit', done)), sleep(3000)])
    }
  }

  try {
    await waitForReady({ baseUrl, getStderr, isAlive: () => child.exitCode === null && child.signalCode === null })
  } catch (error) {
    writeFileSync(logPath, `${getStderr()}\n--- stdout ---\n${stdoutTail}\n`, 'utf8')
    await stop()
    // 起不来的那次也要清场：否则每失败一次就有一个几十 KB 的库目录留在 temp 里，
    // 排查时还要先分辨「这次失败留的」和「上次失败留的」。
    if (cleanOnFailure) rmSync(dir, { recursive: true, force: true })
    // 带上 cause：R6 要能分辨「起不来」与「起得慢」，原始错误里才有那一层。
    throw new Error(`${error.message}\n--- server stderr（末 20 行）---\n${getStderr().split('\n').slice(-20).join('\n')}`, { cause: error })
  }

  return {
    baseUrl,
    port,
    dbPath,
    dir,
    logPath,
    pid: child.pid,
    getStderr,
    async flushLog() {
      writeFileSync(logPath, `${getStderr()}\n--- stdout ---\n${stdoutTail}\n`, 'utf8')
    },
    stop,
  }
}

export async function createConversation({ baseUrl, title }) {
  const response = await requestJson(`${baseUrl}/conversations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  if (response.status !== 201 && response.status !== 200) {
    throw new Error(`建会话失败：HTTP ${response.status} ${response.text.slice(0, 200)}`)
  }
  return response.body.conversationId
}

/** 提交一轮。非 202 时把错误体原样带出（`conversation_busy`、`context_overflow` 都要能看见）。 */
export async function submitRun({ baseUrl, input, conversationId }) {
  const response = await requestJson(`${baseUrl}/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input, conversationId }),
  })
  if (response.status !== 202) {
    const code = response.body?.error ?? 'unknown'
    throw new Error(`提交轮次失败：HTTP ${response.status} ${code}；${response.text.slice(0, 300)}`)
  }
  return response.body.runId
}

/**
 * 轮询终态。超时抛带 `last status` 的错误——这一句是 R3 的全部内容：
 * 超时必须表现为「超时」，不能变成「断言失败」。
 */
export async function pollRun({ baseUrl, runId, timeoutMs = DEFAULT_TURN_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS }) {
  const startedAt = Date.now()
  let last = 'unknown'
  while (Date.now() - startedAt <= timeoutMs) {
    const response = await requestJson(`${baseUrl}/runs/${runId}`, {}, 5000)
    if (response.status === 200 && response.body?.run !== undefined) {
      last = response.body.run.status
      if (RUN_TERMINAL_STATUSES.includes(last)) {
        return { run: response.body.run, usage: response.body.usage, waitedMs: Date.now() - startedAt }
      }
    } else if (response.status !== 200) {
      last = `HTTP ${response.status}`
    }
    await sleep(intervalMs)
  }
  throw new Error(`poll timeout after ${Date.now() - startedAt}ms, last status=${last}`)
}

/** 翻页取全量条目：`afterSeq` 缺省即可（服务端缺省 -1），显式传 -1 会 400。 */
export async function fetchItems({ baseUrl, conversationId, limit = 200 }) {
  const collected = []
  let afterSeq
  for (let page = 0; page < 50; page += 1) {
    const query = afterSeq === undefined ? `?limit=${limit}` : `?afterSeq=${afterSeq}&limit=${limit}`
    const response = await requestJson(`${baseUrl}/conversations/${conversationId}/items${query}`, {}, 5000)
    if (response.status !== 200) throw new Error(`取条目失败：HTTP ${response.status} ${response.text.slice(0, 200)}`)
    const items = response.body.items ?? []
    collected.push(...items)
    const nextAfter = response.body.nextAfter
    if (nextAfter === null || nextAfter === undefined || items.length === 0) break
    afterSeq = nextAfter
  }
  return collected
}

/**
 * 待审批调用的真实形状（读代码得来，不是照卡面臆测）：
 *
 * - 条目是 `type: 'function_call'` 的一行，审批状态在**行上**不在 payload 里：
 *   `approval_status` ∈ `pending|approved|rejected|expired`，另有 `approval_expires_at`
 *   （`packages/lodestar-spec/src/items.ts:50-52`、`:121-125`）。
 * - 拍板端点 `POST /conversations/:conversationId/items/:itemId/approval`，body `{decision}`，
 *   只认 `approve|reject`，成功回 202 `{runId}`（`apps/server/src/http/routes-conversations.ts:221-282`）。
 * - 关键一条：**等审批时那一轮已经结束**（终态），拍板会另起一轮，并用 `previous_run_id`
 *   指回留下这条待批的 run（`:266-279` 的 `previousRunId: item.run_id`）。所以「一轮两个 run」
 *   只能靠这条链数，按时间窗猜会把相邻两轮混在一起。
 */
export const APPROVAL_DECISIONS = ['approve', 'reject']

export function pendingApprovals(items) {
  return items.filter((item) => item?.type === 'function_call' && item.approval_status === 'pending').sort((left, right) => left.seq - right.seq)
}

/** 拍板一次。非 202 不抛错——失败证据要原样进报告，由调用方决定算哪种失败。 */
export async function decideApproval({ baseUrl, conversationId, itemId, decision }) {
  const response = await requestJson(`${baseUrl}/conversations/${conversationId}/items/${itemId}/approval`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision }),
  })
  return { status: response.status, body: response.body, text: response.text }
}

/** action 不够时的等待时长：默认 5s；真机上审批 TTL 到点会自己过期，这里只需把「过期」等到。 */
function approvalWaitFromEnv() {
  const raw = Number(process.env.LODESTAR_EVAL_APPROVAL_WAIT_MS ?? '')
  return Number.isFinite(raw) && raw >= 0 ? raw : 5000
}

/** 等一条待批调用离开 `pending`（被 TTL 作废也算离开）：用于「没有对应 action」时的超时判定。 */
async function waitWhilePending({ baseUrl, conversationId, itemId, waitMs, intervalMs = 100 }) {
  const startedAt = Date.now()
  for (;;) {
    const items = await fetchItems({ baseUrl, conversationId })
    const item = items.find((candidate) => candidate.id === itemId)
    const status = item?.approval_status ?? 'missing'
    if (status !== 'pending') return { status, waitedMs: Date.now() - startedAt }
    if (Date.now() - startedAt >= waitMs) return { status, waitedMs: Date.now() - startedAt }
    await sleep(intervalMs)
  }
}

/**
 * 跑一轮：提交 → 轮询 → 有 pending 就按 `turn.actions` 顺序拍板 → 续跑，直到没有待批。
 *
 * 只吃 HTTP，不碰 server 对象与文件系统：A1–A3 因此能在 `node:http` 假服务上直接测。
 * 返回的 `runIds` 就是这一轮的 run 链（首 run + 每次拍板续出来的 run），`runsInTurn` 判的就是它。
 */
export async function driveTurn({ baseUrl, conversationId, turn, timeoutMs = DEFAULT_TURN_TIMEOUT_MS, approvalWaitMs = approvalWaitFromEnv(), maxRuns = 6 }) {
  const startedAt = Date.now()
  const runIds = []
  const statuses = []
  const approvals = []
  const queue = Array.isArray(turn.actions) ? turn.actions.map((action) => ({ ...action })) : []
  let actionError
  let usage
  let waitedMs = 0

  const firstRunId = await submitRun({ baseUrl, input: turn.input, conversationId })
  runIds.push(firstRunId)
  let polled = await pollRun({ baseUrl, runId: firstRunId, timeoutMs }).catch((error) => {
    throw Object.assign(error, { runId: firstRunId })
  })
  statuses.push(polled.run.status)
  usage = polled.usage
  waitedMs += polled.waitedMs

  for (;;) {
    const items = await fetchItems({ baseUrl, conversationId })
    const pending = pendingApprovals(items)
    if (pending.length === 0) break

    const item = pending[0]
    const index = approvals.length + 1
    const action = queue.shift()
    if (action === undefined) {
      const settled = await waitWhilePending({ baseUrl, conversationId, itemId: item.id, waitMs: approvalWaitMs })
      actionError = `待审批 #${index}（${item.payload?.name ?? 'unknown'}，item ${item.id}）无对应 action；等待 ${settled.waitedMs}ms 后状态 ${settled.status}`
      approvals.push({ index, itemId: item.id, tool: item.payload?.name ?? null, decision: null, status: null, bodyHead: '', pendingStatus: settled.status })
      break
    }
    if (runIds.length >= maxRuns) {
      actionError = `待审批 #${index}（${item.payload?.name ?? 'unknown'}）超出 maxRuns=${maxRuns}，拒绝继续续跑`
      break
    }

    const response = await decideApproval({ baseUrl, conversationId, itemId: item.id, decision: action.decision })
    const bodyHead = response.text.slice(0, 200)
    const entry = {
      index,
      itemId: item.id,
      tool: item.payload?.name ?? null,
      decision: action.decision,
      status: response.status,
      bodyHead,
      parentRunId: item.run_id ?? null,
    }
    approvals.push(entry)
    if (response.status !== 202) {
      actionError = `待审批 #${index} 拍板失败：HTTP ${response.status} ${bodyHead}`
      break
    }
    const nextRunId = response.body?.runId
    if (typeof nextRunId !== 'string' || nextRunId.length === 0) {
      actionError = `待审批 #${index} 拍板 202 但没有 runId：${bodyHead}`
      break
    }

    runIds.push(nextRunId)
    polled = await pollRun({ baseUrl, runId: nextRunId, timeoutMs }).catch((error) => {
      throw Object.assign(error, { runId: nextRunId })
    })
    statuses.push(polled.run.status)
    usage = polled.usage ?? usage
    waitedMs += polled.waitedMs

    // 链校验：续出来的 run 必须指回留下这条待批的 run。字段缺失时只记 null，不改判链长。
    const previousRunId = polled.run?.previousRunId ?? null
    const last = approvals[approvals.length - 1]
    last.previousRunId = previousRunId
    if (previousRunId !== null && entry.parentRunId !== null && previousRunId !== entry.parentRunId) {
      actionError = `续跑链断了：第 ${index} 个审批后 run ${nextRunId} 的 previousRunId=${previousRunId}，应指向 ${entry.parentRunId}`
      break
    }
  }

  for (const [position, action] of queue.entries()) {
    approvals.push({ index: approvals.length + 1 + position, unused: true, decision: action.decision })
  }

  return {
    runIds,
    statuses,
    approvals,
    usage,
    waitedMs,
    elapsedMs: Date.now() - startedAt,
    ...(actionError === undefined ? {} : { actionError }),
  }
}

function toolNames(items) {
  return items
    .filter((item) => item.type === 'function_call')
    .sort((left, right) => left.seq - right.seq)
    .map((item) => item.payload?.name)
    .filter((name) => typeof name === 'string')
}

function lastAssistantText(items) {
  const messages = items.filter((item) => item.type === 'message' && item.role === 'assistant')
  const last = messages[messages.length - 1]
  return typeof last?.payload?.content === 'string' ? last.payload.content : ''
}

/** 去掉全部空白，用于答复断言：中文排版里「4号泵」与「4 号泵」是同一句话。 */
function squash(text) {
  return String(text ?? '').replace(/\s+/g, '')
}

/**
 * 判分（纯函数）。`expect` 作用在**最后一轮**：前面几轮是给上下文用的，只有最后一轮的答复
 * 才是这条 case 的结论。
 *
 * 失败项带 `key`，与 lint 的键名同形（`expect.replyMustContain`），报告里能直接对上。
 */
export function judgeCase({ expect = {}, turns = [], stubCounters = { misses: [], exhausts: 0 } }) {
  const failures = []
  const fail = (key, reason) => failures.push({ key, reason })

  const lastTurn = turns[turns.length - 1]
  const turnItems = lastTurn?.items ?? []
  const called = toolNames(turnItems)
  const calledSet = new Set(called)
  const reply = lastAssistantText(turnItems)

  for (const name of expect.toolsMustCall ?? []) {
    if (!calledSet.has(name)) fail(`expect.toolsMustCall[${name}]`, `未调用；实际调用 ${called.length === 0 ? '（无）' : called.join(', ')}`)
  }
  const forbidden = (expect.toolsMustNotCall ?? []).filter((name) => calledSet.has(name))
  if (forbidden.length > 0) fail('expect.toolsMustNotCall', `不应调用但调用了：${forbidden.join(', ')}`)

  for (const needle of expect.replyMustContain ?? []) {
    // 空白无关：模型写「4号泵」还是「4 号泵」是排版差异，不是答对答错的差别。
    // 断言若对空格敏感，同一条用例会在两次跑之间无意义地翻红——基线就失去了可比性。
    if (!squash(reply).includes(squash(needle))) fail(`expect.replyMustContain[${needle}]`, `答复里没有该子串；答复 ${reply.length} 字：${reply.slice(0, 120)}`)
  }
  for (const needle of expect.replyMustNotContain ?? []) {
    if (squash(reply).includes(squash(needle))) fail(`expect.replyMustNotContain[${needle}]`, `答复里出现了不该出现的子串；答复 ${reply.length} 字`)
  }

  if (expect.status !== undefined) {
    const statuses = lastTurn?.statuses ?? []
    for (const status of statuses) {
      if (String(status).toLowerCase() !== String(expect.status).toLowerCase()) fail('expect.status', `期望 ${expect.status}，实际 ${status}`)
    }
    if (statuses.length === 0) fail('expect.status', '该轮没有可判的 run 终态')
  }

  if (expect.runsInTurn !== undefined && (lastTurn?.runIds ?? []).length !== expect.runsInTurn) {
    fail('expect.runsInTurn', `期望 ${expect.runsInTurn} 个 run，实际 ${(lastTurn?.runIds ?? []).length}`)
  }

  // 审批动作的失败不限最后一轮：哪一轮漏了裁决，这一条 case 就不成立。
  for (const turn of turns) {
    if (turn?.actionError !== undefined) fail('actions', turn.actionError)
  }

  // 夹具命中断言：**只判最后一轮**（与其它 expect 同口径）。
  // 用它替代「禁止提及某字」的写法——被测行为是「问谁答谁」，判据也该落在「这一轮问了哪条路由」上，
  // 而不是「答复里能不能出现某个词」：后者会把「答对之后附带一句对比」误判成错。
  const routeHits = expect.routeHits
  if (routeHits !== undefined) {
    const turnHits = lastTurn?.stubHits?.hits ?? {}
    const hitKeys = Object.keys(turnHits).filter((key) => (turnHits[key] ?? 0) > 0)
    const matches = (want) => hitKeys.filter((key) => key.startsWith(`${String(want.method ?? 'GET').toUpperCase()} `) && key.includes(want.pathContains ?? ''))
    for (const want of routeHits.mustHit ?? []) {
      if (matches(want).length === 0)
        fail(
          'expect.routeHits.mustHit',
          `最后一轮没有命中该路由：${want.method ?? 'GET'} *${want.pathContains ?? ''}*；实际命中 ${hitKeys.length === 0 ? '（无）' : hitKeys.join(' | ')}`
        )
    }
    for (const forbid of routeHits.mustNotHit ?? []) {
      const hits = matches(forbid)
      if (hits.length > 0)
        fail('expect.routeHits.mustNotHit', `最后一轮不该命中该路由：${forbid.method ?? 'GET'} *${forbid.pathContains ?? ''}*；实际命中 ${hits.join(' | ')}`)
    }
  }

  // 夹具漏配：run 可能照样 completed，但这一轮的结果不可信。
  const misses = stubCounters.misses ?? []
  for (const miss of misses) fail('fixture', `fixture_missing: ${miss.method} ${miss.path}`)
  if ((stubCounters.exhausts ?? 0) > 0) fail('fixture', `fixture_exhausted: ${stubCounters.exhausts} 次（夹具次数不够）`)

  return { passed: failures.length === 0, failures, tools: called, reply }
}

/**
 * 读一条 case 的夹具：先看 `<fixtures>/routes.json`（一 case 一份），再退到 `<fixtures>/<caseId>/routes.json`
 * （资产仓的形状：十条用例共用一个 fixtures 根，每条一个子目录）。
 *
 * 找不到就返回空数组而不是抛错——「没配夹具」与「夹具坏了」是两件事：前者跑出来的 misses 会说明它，
 * 后者必须当场炸。但空数组意味着**必然全 miss**，所以 lint 阶段就要拦（见 `scripts/eval.mjs` 的 checkFixtures）。
 */
function readRoutes(fixturesDir, caseId) {
  const candidates = [join(fixturesDir, 'routes.json'), join(fixturesDir, String(caseId), 'routes.json')]
  const routesPath = candidates.find((candidate) => existsSync(candidate))
  if (routesPath === undefined) return []
  const parsed = JSON.parse(readFileSync(routesPath, 'utf8'))
  const routes = Array.isArray(parsed) ? parsed : parsed?.routes
  if (!Array.isArray(routes)) throw new Error(`routes.json 形状不对：${routesPath}`)
  return routes
}

function writeEvidence({ root, sha, caseId, caseSpec, items, turns, stub, server }) {
  const dir = join(root, '.local', 'task', 'evals', 'failures', sha, caseId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'case.json'), JSON.stringify(caseSpec, null, 2), 'utf8')
  writeFileSync(join(dir, 'items.json'), JSON.stringify(items, null, 2), 'utf8')
  writeFileSync(join(dir, 'turns.json'), JSON.stringify(turns, null, 2), 'utf8')
  writeFileSync(join(dir, 'stub.json'), JSON.stringify(stub, null, 2), 'utf8')
  // 审批证据单独落一份：失败时最先要看的就是「第几个审批、决定了什么、服务端怎么回的」，
  // 不该逼人去 turns.json 里翻。
  writeFileSync(
    join(dir, 'approvals.json'),
    JSON.stringify(
      turns.flatMap((turn) => turn.approvals ?? []),
      null,
      2
    ),
    'utf8'
  )
  writeFileSync(join(dir, 'server.log'), `${server.getStderr().split('\n').slice(-STDERR_LINES_EVIDENCE).join('\n')}\n`, 'utf8')
  return dir
}

/**
 * 两快照相减，得到「这一轮的夹具命中」。
 *
 * 为什么按轮切：`stub.snapshot()` 是跨轮累积的，直接用它判「这一轮问了哪条路由」永远为真——
 * 上一轮问过 3 号泵，这一轮问 4 号泵也会"命中 3 号"。差值才是这一轮的。
 */
export function diffCounters(after, before) {
  const hits = {}
  for (const [key, count] of Object.entries(after.hits ?? {})) {
    const delta = count - (before.hits?.[key] ?? 0)
    if (delta > 0) hits[key] = delta
  }
  // misses 只追加不修改，所以「新漏的」就是从旧长度往后切的那一段。
  const misses = (after.misses ?? []).slice((before.misses ?? []).length).map((miss) => ({ method: miss.method, path: miss.path }))
  return {
    hits,
    misses,
    exhausts: (after.exhausts ?? 0) - (before.exhausts ?? 0),
    supportHits: (after.supportHits ?? 0) - (before.supportHits ?? 0),
  }
}

const STDERR_LINES_EVIDENCE = 200

/**
 * 跑一条 case：起 stub → 起 server → 逐轮 → 取条目 → 判分 → 失败留证 → 拆。
 *
 * `stub` 在整条 case 内共用一个：计数器是**跨轮累积**的，漏配发生在哪一轮都能被抓到。
 */
export async function runCase(caseSpec, options) {
  const {
    root,
    fixturesDir,
    tempRoot,
    keepTemp = false,
    onLog = () => {},
    sha = headSha(root),
    model = {},
    env = {},
    turnTimeoutMs = caseSpec.timeoutMs ?? turnTimeoutFromEnv(),
  } = options

  const routes = readRoutes(fixturesDir, caseSpec.id)
  ensureBuilt({ root, onLog })
  const stub = createStub(routes)
  await stub.ready
  onLog(`stub on ${stub.url}（${routes.length} 条路由）`)

  let server
  const turns = []
  try {
    server = await startServer({ root, caseId: caseSpec.id, tempRoot, stubUrl: stub.url, model, env, onLog, cleanOnFailure: !keepTemp })
    onLog(`server on ${server.baseUrl}（db ${server.dbPath}）`)

    const conversationId = await createConversation({ baseUrl: server.baseUrl, title: caseSpec.id })
    for (const [index, turn] of caseSpec.turns.entries()) {
      const before = (await fetchItems({ baseUrl: server.baseUrl, conversationId })).length
      const stubBefore = stub.snapshot()
      const startedAt = Date.now()
      let driven
      try {
        driven = await driveTurn({
          baseUrl: server.baseUrl,
          conversationId,
          turn,
          timeoutMs: turnTimeoutMs,
          approvalWaitMs: caseSpec.approvalWaitMs ?? approvalWaitFromEnv(),
        })
      } catch (error) {
        turns.push({
          index,
          input: turn.input,
          runIds: error.runId === undefined ? [] : [error.runId],
          statuses: [],
          elapsedMs: Date.now() - startedAt,
          tools: [],
          reply: '',
          error: String(error.message),
        })
        throw Object.assign(error, { turnIndex: index })
      }
      const allItems = await fetchItems({ baseUrl: server.baseUrl, conversationId })
      const turnItems = allItems.slice(before)
      turns.push({
        index,
        input: turn.input,
        runIds: driven.runIds,
        statuses: driven.statuses,
        elapsedMs: driven.elapsedMs,
        waitedMs: driven.waitedMs,
        tools: toolNames(turnItems),
        reply: lastAssistantText(turnItems),
        usage: driven.usage,
        stubHits: diffCounters(stub.snapshot(), stubBefore),
        items: turnItems,
        approvals: driven.approvals,
        ...(driven.actionError === undefined ? {} : { actionError: driven.actionError }),
      })
      onLog(
        `turn ${index + 1}/${caseSpec.turns.length}: ${driven.statuses.join('→')}，${driven.elapsedMs}ms，` +
          `工具 ${toolNames(turnItems).length} 次，审批 ${driven.approvals.filter((entry) => entry.decision !== undefined && entry.decision !== null).length} 次`
      )
    }

    const items = await fetchItems({ baseUrl: server.baseUrl, conversationId })
    const judgement = judgeCase({ expect: caseSpec.expect, turns, stubCounters: stub.snapshot() })
    const result = {
      id: caseSpec.id,
      group: caseSpec.group,
      passed: judgement.passed,
      failures: judgement.failures,
      tools: judgement.tools,
      elapsedMs: turns.reduce((sum, turn) => sum + (turn.elapsedMs ?? 0), 0),
      runs: turns.flatMap((turn) => turn.runIds),
      statuses: turns.flatMap((turn) => turn.statuses),
      dbPath: server.dbPath,
      freshDb: true,
      turns,
      stub: stub.snapshot(),
      usage: turns.map((turn) => turn.usage).filter(Boolean),
      conversationId,
    }

    if (!result.passed) {
      await server.flushLog()
      result.evidenceDir = writeEvidence({
        root,
        sha,
        caseId: caseSpec.id,
        caseSpec,
        items,
        turns: turns.map(({ items: _items, ...rest }) => rest),
        stub: stub.snapshot(),
        server,
      })
    }
    return result
  } finally {
    if (server !== undefined) {
      await server.flushLog()
      await server.stop()
      if (!keepTemp) rmSync(server.dir, { recursive: true, force: true })
    }
    await stub.close()
  }
}

/** 汇总指标：四个数（成功率为 0/1 也照给）。 */
export function summarize(results) {
  const total = results.length
  const passed = results.filter((result) => result.passed).length
  const failed = total - passed
  return { total, passed, failed, passRate: total === 0 ? 0 : passed / total }
}

/** 并发跑多条 case；`--concurrency 1` 与 `n` 的结果集必须一致（顺序可以不同）。 */
export async function runSuite(caseSpecs, options) {
  const { concurrency = 4, repeat = 1, onLog = () => {} } = options
  const jobs = []
  for (const spec of caseSpecs) {
    for (let round = 0; round < repeat; round += 1) jobs.push({ spec, round })
  }
  const results = []
  let cursor = 0
  const worker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor]
      cursor += 1
      const label = repeat > 1 ? `${job.spec.id}#${job.round + 1}` : job.spec.id
      try {
        const result = await runCase(job.spec, { ...options, onLog })
        results.push({ ...result, round: job.round, label })
        onLog(`${result.passed ? 'PASS' : 'FAIL'} ${label}`)
      } catch (error) {
        results.push({
          id: job.spec.id,
          group: job.spec.group,
          passed: false,
          round: job.round,
          label,
          failures: [{ key: 'run', reason: String(error.message ?? error) }],
          tools: [],
          elapsedMs: 0,
          runs: [],
        })
        onLog(`FAIL ${label}: ${error.message ?? error}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, () => worker()))
  return results
}

/** 报告里的模型/网关/能力集元信息（不打印密钥）。 */
/**
 * capset 版本：显式 env 优先，其次读 `<CAPSET_DIR>/capset.json` 的 `version`，读不到就 `null`。
 *
 * 为什么不把「读不到」当错误：这一栏是**报告的可比性**用的（换了一版 capset，前后两份报告不能直接比），
 * 缺了它报告仍然有意义，只是要标注「版本未知」；为此让整轮跑批失败是不划算的。
 */
export function readCapsetVersion(capsetDir = process.env.LODESTAR_EVAL_CAPSET ?? DEFAULT_CAPSET_DIR) {
  const fromEnv = (process.env.LODESTAR_EVAL_CAPSET_VERSION ?? '').trim()
  if (fromEnv.length > 0) return fromEnv
  try {
    const parsed = JSON.parse(readFileSync(join(capsetDir, 'capset.json'), 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

export function describeEnvironment(model = {}) {
  const capsetDir = process.env.LODESTAR_EVAL_CAPSET ?? DEFAULT_CAPSET_DIR
  return {
    model: model.MODEL_ID ?? process.env.MODEL_ID ?? null,
    gateway: model.MODEL_BASE_URL ?? process.env.MODEL_BASE_URL ?? null,
    capsetVersion: readCapsetVersion(capsetDir),
    capsetDir,
    // 思考通道必须进报告：同一个模型在 `/responses`（默认）与 chat-completions + qwen-chat-template
    // 两种通道下的 output token 实测差约 2 倍，不记通道的基线数字无法解释，也无法复现。
    thinkingFormat: (process.env.LODESTAR_MODEL_THINKING_FORMAT ?? 'none').trim() || 'none',
    thinking: (process.env.LODESTAR_MODEL_THINKING ?? '').trim() || null,
  }
}
