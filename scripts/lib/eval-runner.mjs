/**
 * 跑批执行与判分：把「一条 case」变成「起 server → 跑轮次 → 处理等待/决定/补参 → 取会话条目 → 判分 → 失败留证」。
 *
 * 现行 HTTP 契约是 Runtime W5 的 N1–N9：
 *
 * - 提交 run 用 N7，等待列表用 N1，决定用 N2，补参用 N3，run/snapshot 用 N4/N5，事件流用 N6，取消用 N8，会话条目用 N9。
 * - 审批与补参都在**同一个 run** 内继续，不再有「拍板另起 run + previousRunId 链」。
 * - 身份走 header 模式：`x-lodestar-user`、`authorization`、`x-lodestar-permissions` 三头齐全。
 *
 * 三条设计取舍：
 *
 * 1. **终态只认 N4 RunView**。事件流只作补充，不拿它当终态；但等待态（`waiting`）不是终态，要接着读 N1 并处理等待。
 * 2. **每个 case 一个临时库、一个随机端口、一个 stub**。共用库会让「第二次跑」读到上一次的会话。
 * 3. **`stub.misses`/`exhausts` 是非零就判失败**。run completed 不能证明工具跑通了，夹具漏配必须红。
 */

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import { createStub } from './eval-stub.mjs'
import { prepareFixtureDocument } from './eval-fixture.mjs'

/** Runtime RunStatus 六值；终态三值（`waiting` 不是终态）。 */
export const RUN_STATUSES = ['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled']
export const RUN_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled']

export const DEFAULT_ACTOR_ID = 'eval-runner'
export const DEFAULT_ACTOR_NAME = 'eval-runner'

/** 本地跑批身份默认权限：跑写类用例需要 `device:write`，只给 `alarm:read` 会让工具调用直接 PERMISSION_DENIED。 */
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

/** 生成 selftest 专用的唯一报告 tag；pid/时间/随机数同时隔离并发与历史遗留文件。 */
export function createSelftestReportTag({ pid = process.pid, now = Date.now(), nonce = randomBytes(6).toString('hex') } = {}) {
  return `selftest-${pid}-${now}-${nonce}`
}

/** 构造 eval 报告路径；未传 tag 时保持正式 eval:fast / eval:full 的既有路径语义。 */
export function buildEvalReportPath({ root, day, sha, mode = 'fast', tag }) {
  const suffix = tag === undefined ? '' : `-${String(tag).replace(/[^\w.-]/g, '_')}`
  return join(root, '.local', 'task', 'evals', `${day}-${sha}-${mode === 'full' ? 'full' : 'fast'}${suffix}.json`)
}

/** 校验路径只指向本次 selftest 的唯一 tag 报告；拒绝未带 tag 的正式报告及任何其它目录。 */
export function assertIsolatedSelftestReportPath(reportPath, { root, tag } = {}) {
  if (typeof root !== 'string' || typeof tag !== 'string' || !/^selftest-[0-9]+-[0-9]+-[0-9a-f]+$/i.test(tag)) {
    throw new Error('isolated selftest report requires a unique selftest tag')
  }
  const evalsDir = resolve(root, '.local', 'task', 'evals')
  const actual = resolve(String(reportPath ?? ''))
  if (dirname(actual) !== evalsDir) {
    throw new Error(`refusing report path outside the eval reports directory: ${actual}`)
  }
  const base = basename(actual)
  const suffix = `-${tag}.json`
  if (!base.endsWith(suffix)) {
    throw new Error(`refusing report path without the current selftest tag: ${actual}`)
  }
  const stem = base.slice(0, -suffix.length)
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}-[A-Za-z0-9._-]+-(?:fast|full)$/.test(stem)) {
    throw new Error(`refusing malformed isolated selftest report path: ${actual}`)
  }
  return actual
}

/** 只删除已校验为本次 selftest 精确生成的报告文件；校验失败会在删除前抛错。 */
export function removeIsolatedSelftestReport(reportPath, context) {
  const target = assertIsolatedSelftestReportPath(reportPath, context)
  rmSync(target, { force: true })
  return target
}

/**
 * 轮询超时：默认 120s，`LODESTAR_EVAL_TURN_TIMEOUT_MS` 可覆盖。
 *
 * 为什么要有这个开关：换到自建模型后单轮常常 20–60s，而内核自己的 `LODESTAR_RUN_TIMEOUT_MS` 是 180s——
 * 轮询比内核先放弃，会把「跑得慢」记成「超时失败」。
 */
function turnTimeoutFromEnv() {
  const raw = (process.env.LODESTAR_EVAL_TURN_TIMEOUT_MS ?? '').trim()
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TURN_TIMEOUT_MS
}

const READY_TIMEOUT_MS = 30_000
const STDERR_TAIL_LINES = 200
const STDERR_LINES_EVIDENCE = 200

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

/** header 身份模式的三件套；测试假内核会校验缺一即 401。 */
export function actorHeaders(extra = {}) {
  return {
    'x-lodestar-user': `v1;id=${encodeURIComponent(DEFAULT_ACTOR_ID)};u=${encodeURIComponent(DEFAULT_ACTOR_NAME)}`,
    authorization: `Bearer ${process.env.LODESTAR_EVAL_AUTHORIZATION ?? 'eval-local-token'}`,
    'x-lodestar-permissions': process.env.LODESTAR_EVAL_ACTOR_PERMISSIONS ?? DEFAULT_ACTOR_PERMISSIONS,
    ...extra,
  }
}

async function requestJson(url, init = {}, timeoutMs = 10_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, headers: actorHeaders(init.headers ?? {}), signal: controller.signal })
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

/**
 * 现行就绪探测：N1 `GET /runs/__eval_ready__/waits` 存在时，未带该 run 会返回 404 `run_not_found`；
 * 旧服务或旧路由只回 404 `not_found`，据此区分「新契约 server 已起」与「起的还是旧路由」。
 */
export async function waitForReady({ baseUrl, timeoutMs = READY_TIMEOUT_MS, getStderr = () => '', intervalMs = 100, isAlive = () => true }) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'not attempted'
  while (Date.now() < deadline) {
    if (!isAlive()) {
      throw new Error(`服务进程已退出（最后一次探测：${lastError}）`)
    }
    try {
      const probe = await requestJson(`${baseUrl}/runs/__eval_ready__/waits`, {}, 2000)
      if (probe.status === 404 && probe.body?.error === 'run_not_found') {
        return { status: 404, error: 'run_not_found', readiness: 'N1' }
      }
      lastError = `HTTP ${probe.status}${typeof probe.body?.error === 'string' ? ` ${probe.body.error}` : ''}`
    } catch (error) {
      lastError = String(error?.message ?? error)
    }
    await sleep(intervalMs)
  }
  const tail = getStderr().split('\n').slice(-20).join('\n')
  throw new Error(`服务 ${timeoutMs}ms 内没有就绪（最后一次：${lastError}）\n--- server stderr（末 20 行）---\n${tail}`)
}

/**
 * dist 新鲜度：缺入口或任一 src 更新就构建。
 *
 * 测试门禁通过 `LODESTAR_EVAL_SKIP_BUILD=1` 明确跳过构建，避免 `eval:selftest` 改写 `apps/server/dist`；
 * 默认 CLI 仍保持起 server 前检查产物新鲜度。
 */
export function ensureBuilt({ root, onLog = () => {} }) {
  if (process.env.LODESTAR_EVAL_SELFTEST_OFFLINE === '1') {
    throw new Error('offline selftest guard: real eval build/server is disabled; use `pnpm eval:selftest:live` explicitly')
  }
  if (process.env.LODESTAR_EVAL_SKIP_BUILD === '1') {
    onLog('LODESTAR_EVAL_SKIP_BUILD=1，跳过 dist 构建检查')
    return false
  }
  if (!needsBuild({ root })) return false
  onLog('dist 比 src 旧，先构建：pnpm --filter @eosway/lodestar-server build')
  const build = spawnSync('pnpm', ['--filter', '@eosway/lodestar-server', 'build'], { cwd: root, stdio: 'inherit', shell: true })
  if (build.status !== 0) throw new Error(`构建失败：exit ${build.status ?? 'null'}`)
  return true
}

/**
 * 起一个内核进程：独立临时库 + 随机端口 + 指向 stub 的后端。
 *
 * 临时库路径启动前**断言不存在**；存在就删整个目录（不复用，并在日志写 `fresh db`）。
 * 身份固定为 header 模式；runner 每个请求带三件套。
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
    entry = process.env.LODESTAR_EVAL_SERVER_ENTRY ?? 'apps/server/dist/main.js',
    cleanOnFailure = true,
  } = options

  const resolvedEntry = resolve(root, entry)
  if (process.env.LODESTAR_EVAL_SELFTEST_OFFLINE === '1') {
    const explicitEntry = options?.entry
    const realEntry = resolve(root, 'apps/server/dist/main.js')
    if (explicitEntry === undefined || resolvedEntry === realEntry) {
      throw new Error('offline selftest guard: refusing to start the real eval server or use the network; use `pnpm eval:selftest:live` explicitly')
    }
  }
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
  const suppliedConfirmationSecret =
    env.LODESTAR_CONFIRMATION_SECRET !== undefined ? env.LODESTAR_CONFIRMATION_SECRET : process.env.LODESTAR_CONFIRMATION_SECRET
  const confirmationSecret =
    typeof suppliedConfirmationSecret === 'string' && suppliedConfirmationSecret.trim().length > 0
      ? suppliedConfirmationSecret
      : randomBytes(32).toString('hex')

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
      IDENTITY_MODE: 'header',
      CAPSET_DIR: capsetDir,
      LODESTAR_WRITE_TOOLS: 'on',
      LODESTAR_RUN_TIMEOUT_MS: '180000',
      LODESTAR_CONFIRMATION_SECRET: confirmationSecret,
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
    if (cleanOnFailure) rmSync(dir, { recursive: true, force: true })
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

/** 创建产品会话（N10）。返回 `{conversationId,title,createdAt}`；后续 N7/N9 必须使用这里的 id。 */
export async function createConversation({ baseUrl, title }) {
  const payload = {}
  if (title !== undefined) payload.title = title
  const response = await requestJson(`${baseUrl}/conversations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (response.status !== 201) {
    const code = response.body?.error ?? 'unknown'
    throw new Error(`创建会话失败：HTTP ${response.status} ${code}；${response.text.slice(0, 300)}`)
  }
  const body = response.body
  const conversationId = body?.conversationId
  if (typeof conversationId !== 'string' || conversationId.length === 0) {
    throw new Error(`POST /conversations 返回非法 conversationId：${response.text.slice(0, 200)}`)
  }
  if (typeof body?.title !== 'string' || typeof body?.createdAt !== 'string') {
    throw new Error(`POST /conversations 返回非会话摘要：${response.text.slice(0, 200)}`)
  }
  return { conversationId, title: body.title, createdAt: body.createdAt }
}

/** 提交一轮（N7）。返回 `{runId, conversationId, replayed}`；runId 必须是 `run_` 前缀。 */
export async function submitRun({ baseUrl, input, conversationId, routes, idempotencyKey }) {
  const payload = { input }
  if (conversationId !== undefined) payload.conversationId = conversationId
  if (routes !== undefined) payload.routes = routes
  const headers = { 'content-type': 'application/json' }
  const key = idempotencyKey ?? (conversationId !== undefined ? `eval-${randomUUID()}` : undefined)
  if (key !== undefined) headers['Idempotency-Key'] = key
  const response = await requestJson(`${baseUrl}/runs`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })
  if (response.status !== 202) {
    const code = response.body?.error ?? 'unknown'
    throw new Error(`提交轮次失败：HTTP ${response.status} ${code}；${response.text.slice(0, 300)}`)
  }
  const runId = response.body?.runId
  if (typeof runId !== 'string' || !runId.startsWith('run_')) {
    throw new Error(`POST /runs 返回非法 runId：${response.text.slice(0, 200)}`)
  }
  const echoedConversationId = response.body?.conversationId
  if (conversationId !== undefined && echoedConversationId !== undefined && echoedConversationId !== conversationId) {
    throw new Error(`POST /runs 回显的 conversationId=${echoedConversationId} 与提交的 ${conversationId} 不一致`)
  }
  return {
    runId,
    conversationId: echoedConversationId ?? conversationId,
    replayed: response.body?.replayed === true,
  }
}

/** 读 N4 RunView；旧 runId 的 404 `run_not_found` 立即判失败，不当作成功也不等到超时。 */
export async function fetchRun({ baseUrl, runId }) {
  const response = await requestJson(`${baseUrl}/runs/${encodeURIComponent(runId)}`, {}, 5000)
  if (response.status === 404 && response.body?.error === 'run_not_found') {
    throw Object.assign(new Error(`run not found: ${runId} (HTTP 404 run_not_found)`), { status: 404, code: 'run_not_found', runId })
  }
  if (response.status !== 200) {
    const code = response.body?.error ?? 'unknown'
    throw new Error(`GET /runs/:runId 失败：HTTP ${response.status} ${code}；${response.text.slice(0, 200)}`)
  }
  const run = response.body
  if (run === null || typeof run !== 'object' || run.id !== runId || !RUN_STATUSES.includes(run.status)) {
    throw new Error(`GET /runs/:runId 返回非 RunView：${response.text.slice(0, 200)}`)
  }
  return run
}

/** 轮询 N4 到终态。超时抛带 `last status` 的错误——这一句是 R3 的内容。 */
export async function pollRun({ baseUrl, runId, timeoutMs = DEFAULT_TURN_TIMEOUT_MS, intervalMs = DEFAULT_POLL_INTERVAL_MS }) {
  const startedAt = Date.now()
  let last = 'unknown'
  while (Date.now() - startedAt <= timeoutMs) {
    const run = await fetchRun({ baseUrl, runId })
    last = run.status
    if (RUN_TERMINAL_STATUSES.includes(last)) {
      return { run, waitedMs: Date.now() - startedAt }
    }
    await sleep(intervalMs)
  }
  throw new Error(`poll timeout after ${Date.now() - startedAt}ms, last status=${last}`)
}

/** N1：等待列表。 */
export async function fetchWaits({ baseUrl, runId }) {
  const response = await requestJson(`${baseUrl}/runs/${encodeURIComponent(runId)}/waits`, {}, 5000)
  if (response.status !== 200) {
    const code = response.body?.error ?? 'unknown'
    throw new Error(`GET /runs/:runId/waits 失败：HTTP ${response.status} ${code}；${response.text.slice(0, 200)}`)
  }
  const body = response.body
  if (body === null || typeof body !== 'object' || typeof body.lastEventSeq !== 'number' || !Array.isArray(body.waits)) {
    throw new Error(`GET /runs/:runId/waits 返回非 WaitListResponse：${response.text.slice(0, 200)}`)
  }
  return body
}

/** N5：快照（run + waits + operations + lastEventSeq，无 entries）。 */
export async function readSnapshot({ baseUrl, runId }) {
  const response = await requestJson(`${baseUrl}/runs/${encodeURIComponent(runId)}/snapshot`, {}, 5000)
  if (response.status !== 200) {
    const code = response.body?.error ?? 'unknown'
    throw new Error(`GET /runs/:runId/snapshot 失败：HTTP ${response.status} ${code}；${response.text.slice(0, 200)}`)
  }
  const body = response.body
  if (
    body === null ||
    typeof body !== 'object' ||
    body.run?.id !== runId ||
    !Array.isArray(body.waits) ||
    !Array.isArray(body.operations) ||
    typeof body.lastEventSeq !== 'number' ||
    typeof body.run?.status !== 'string'
  ) {
    throw new Error(`GET /runs/:runId/snapshot 返回非 RunSnapshot：${response.text.slice(0, 200)}`)
  }
  return body
}

/** N9：翻页取全会话条目。`nextAfterSeq` 必须严格前进，空页带游标视为分页损坏。 */
export async function fetchEntries({ baseUrl, conversationId, limit = 200 }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error(`N9 limit 必须是 1–200 的整数，实际 ${limit}`)
  const collected = []
  let afterSeq = 0
  for (let page = 0; page < 50; page += 1) {
    const url = `${baseUrl}/conversations/${encodeURIComponent(conversationId)}/entries?afterSeq=${afterSeq}&limit=${limit}`
    const response = await requestJson(url, {}, 5000)
    if (response.status !== 200) {
      const code = response.body?.error ?? 'unknown'
      throw new Error(`取会话条目失败：HTTP ${response.status} ${code}；${response.text.slice(0, 200)}`)
    }
    const entries = response.body?.entries
    if (!Array.isArray(entries)) throw new Error(`N9 返回的 entries 不是数组：${response.text.slice(0, 200)}`)
    const nextAfterSeq = response.body?.nextAfterSeq
    if (nextAfterSeq !== null && typeof nextAfterSeq !== 'number') {
      throw new Error(`N9 nextAfterSeq 必须是 number|null，实际 ${JSON.stringify(nextAfterSeq)}`)
    }
    collected.push(...entries)
    if (nextAfterSeq === null) return collected
    if (!Number.isFinite(nextAfterSeq) || nextAfterSeq <= afterSeq) {
      throw new Error(`N9 分页游标未前进：afterSeq=${afterSeq}, nextAfterSeq=${nextAfterSeq}`)
    }
    if (entries.length === 0) throw new Error(`N9 返回空页但 nextAfterSeq=${nextAfterSeq}`)
    afterSeq = nextAfterSeq
  }
  throw new Error('N9 分页超过 50 页仍未结束')
}

function parseSseFrame(raw) {
  const lines = raw.split('\n')
  let id
  let event
  const dataLines = []
  for (const line of lines) {
    if (line.length === 0 || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'id') id = value
    else if (field === 'event') event = value
    else if (field === 'data') dataLines.push(value)
  }
  if (dataLines.length === 0 && event === undefined) return null
  return { id, event: event ?? 'message', data: dataLines.join('\n') }
}

/**
 * N6：读取 run 的事件流。
 *
 * 持久帧必须同时满足 `event: run-event`、`id: <seq>`、data 是 v2 RunEventEnvelope 且 seq 单调前进；
 * 瞬态 `message.delta` 不带 id、不推进 lastEventSeq；`: ping` / `event: ping` 只作心跳。
 * 读到 `run.finished` 即停；超时抛错。
 */
export async function readRunEvents({ baseUrl, runId, after = 0, lastEventId, timeoutMs = 5000, maxEvents = 1000, onEvent = () => {} }) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const headers = actorHeaders({ accept: 'text/event-stream' })
  const url = new URL(`/runs/${encodeURIComponent(runId)}/events`, baseUrl)
  if (lastEventId !== undefined) headers['last-event-id'] = String(lastEventId)
  url.searchParams.set('after', String(after))

  const persistent = []
  const deltas = []
  const pings = []
  let lastEventSeq = Number(lastEventId ?? after ?? 0)

  try {
    const response = await fetch(url, { headers, signal: controller.signal })
    if (response.status !== 200) {
      const text = await response.text()
      throw new Error(`N6 SSE 订阅失败：HTTP ${response.status} ${text.slice(0, 200)}`)
    }
    if (response.body === null) throw new Error('N6 SSE 响应没有 body')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finished = false

    const consume = (frameText) => {
      const parsed = parseSseFrame(frameText)
      if (parsed === null) return
      if (parsed.event === 'ping') {
        pings.push(parsed.data)
        return
      }
      let data
      try {
        data = JSON.parse(parsed.data)
      } catch {
        throw new Error(`N6 SSE data 不是 JSON（event=${parsed.event}）：${parsed.data.slice(0, 120)}`)
      }
      if (parsed.event === 'message.delta') {
        if (parsed.id !== undefined) throw new Error('N6 SSE message.delta 是瞬态帧，不应带 id')
        if (data?.v !== 2 || data?.type !== 'message.delta' || data?.runId !== runId || typeof data?.messageId !== 'string' || typeof data?.text !== 'string') {
          throw new Error(`N6 SSE message.delta 形状非法：${parsed.data.slice(0, 160)}`)
        }
        deltas.push(data)
        onEvent({ kind: 'delta', data })
        return
      }
      if (parsed.event === 'run-event') {
        if (parsed.id === undefined || parsed.id.length === 0) throw new Error('N6 SSE 持久帧缺少 id')
        if (
          data?.v !== 2 ||
          typeof data?.seq !== 'number' ||
          !Number.isInteger(data.seq) ||
          data.seq <= 0 ||
          data?.runId !== runId ||
          typeof data?.type !== 'string' ||
          typeof data?.at !== 'string' ||
          data?.payload === null ||
          typeof data?.payload !== 'object'
        ) {
          throw new Error(`N6 SSE 持久帧形状非法：${parsed.data.slice(0, 160)}`)
        }
        if (parsed.id !== String(data.seq)) throw new Error(`N6 SSE id=${parsed.id} 与 data.seq=${data.seq} 不一致`)
        if (data.seq <= lastEventSeq) throw new Error(`N6 SSE 持久帧 seq 未前进：last=${lastEventSeq}, seq=${data.seq}`)
        lastEventSeq = data.seq
        persistent.push(data)
        onEvent({ kind: 'event', data })
        if (data.type === 'run.finished') finished = true
        return
      }
      throw new Error(`N6 SSE 未知事件：${parsed.event}`)
    }

    while (!finished) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const frameText = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        consume(frameText)
        if (finished || persistent.length + deltas.length >= maxEvents) break
        boundary = buffer.indexOf('\n\n')
      }
      if (finished || persistent.length + deltas.length >= maxEvents) break
    }
    if (!finished && buffer.trim().length > 0 && persistent.length + deltas.length < maxEvents) consume(buffer)
    await reader.cancel().catch(() => {})
    return { persistent, deltas, pings, lastEventSeq, finished }
  } catch (error) {
    if (timedOut) throw new Error(`N6 SSE 读取超时（${timeoutMs}ms）：lastEventSeq=${lastEventSeq}`, { cause: error })
    throw error
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/** 开放等待（status === 'open'），按 createdAt、id 稳定排序。 */
export function openWaits(waits = []) {
  return waits
    .filter((wait) => wait?.status === 'open')
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)) || String(left.id).localeCompare(String(right.id)))
}

export function openApprovalWaits(waits = []) {
  return openWaits(waits).filter((wait) => wait?.kind === 'approval')
}

export const APPROVAL_DECISIONS = ['approve', 'reject']

/** N2：拍板一次。非 200/201 不抛错——失败证据原样带出，由调用方决定算哪种失败。 */
export async function decideWait({ baseUrl, runId, waitId, decision }) {
  const response = await requestJson(`${baseUrl}/runs/${encodeURIComponent(runId)}/waits/${encodeURIComponent(waitId)}/decision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision }),
  })
  return { status: response.status, body: response.body, text: response.text }
}

/** N3：提交补参。同样返回原始响应；`Idempotency-Key` 出现时必须与 operationId 逐字符相等。 */
export async function submitWaitInput({ baseUrl, runId, waitId, inputVersion, values, idempotencyKey }) {
  const headers = { 'content-type': 'application/json' }
  if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey
  const response = await requestJson(`${baseUrl}/runs/${encodeURIComponent(runId)}/waits/${encodeURIComponent(waitId)}/input`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ inputVersion, values }),
  })
  return { status: response.status, body: response.body, text: response.text }
}

/** N8：请求取消。终态 run 再取消会得到 409 run_finished；原样返回响应。 */
export async function cancelRun({ baseUrl, runId }) {
  const response = await requestJson(`${baseUrl}/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  return { status: response.status, body: response.body, text: response.text }
}

function isDecisionView(body, waitId, decision) {
  return (
    body !== null &&
    typeof body === 'object' &&
    typeof body.id === 'string' &&
    body.id.length > 0 &&
    body.waitId === waitId &&
    typeof body.operationId === 'string' &&
    Number.isInteger(body.inputVersion) &&
    body.action === decision &&
    typeof body.actorId === 'string' &&
    typeof body.decidedAt === 'string'
  )
}

function inputSubmissionError(body, wait) {
  if (body === null || typeof body !== 'object') return 'body 为空'
  if ('runId' in body) return '返回了旧字段 runId（N3 不应新建 run）'
  if ('resumedRunId' in body) return '返回了旧字段 resumedRunId（N3 不应新建 run）'
  if (typeof body.id !== 'string' || body.id.length === 0) return 'id 缺失'
  if (body.waitId !== wait.id) return `waitId=${body.waitId} 与 ${wait.id} 不一致`
  if (body.operationId !== wait.operationId) return `operationId=${body.operationId} 与 ${wait.operationId} 不一致`
  if (body.inputVersion !== wait.inputVersion + 1) {
    return `inputVersion=${body.inputVersion} 与期望 ${wait.inputVersion + 1}（提交前 ${wait.inputVersion} + 1）不一致`
  }
  if (!['awaiting_input', 'awaiting_approval', 'ready'].includes(body.operationStatus)) {
    return `operationStatus=${JSON.stringify(body.operationStatus)} 非法`
  }
  if (typeof body.submittedAt !== 'string') return 'submittedAt 缺失'
  return null
}

function waitKey(wait) {
  return `${wait.id}:${wait.inputVersion}`
}

/** action 不够时的等待时长：默认 5s；真机上等待 TTL 到点会自己过期，这里只需把「过期」等到。 */
function approvalWaitFromEnv() {
  const raw = Number(process.env.LODESTAR_EVAL_APPROVAL_WAIT_MS ?? '')
  return Number.isFinite(raw) && raw >= 0 ? raw : 5000
}

/** 等某条等待离开 open（被 TTL 作废也算离开）：用于「没有对应 action」时的超时判定。 */
async function waitWhileOpen({ baseUrl, runId, waitId, inputVersion, waitMs, intervalMs = 100 }) {
  const startedAt = Date.now()
  for (;;) {
    const listed = await fetchWaits({ baseUrl, runId })
    const wait = listed.waits.find((candidate) => candidate.id === waitId && candidate.inputVersion === inputVersion)
    const status = wait?.status ?? 'missing'
    if (status !== 'open') return { status, waitedMs: Date.now() - startedAt }
    if (Date.now() - startedAt >= waitMs) return { status, waitedMs: Date.now() - startedAt }
    await sleep(intervalMs)
  }
}

/**
 * 跑一轮：N7 提交 → 轮询 N4 到终态或 waiting → N1 读开放等待 → N2/N3 处理 → 同一个 run 继续。
 *
 * 只吃 HTTP，不碰 server 对象与文件系统：A1–A3 等动作测试因此能在 `node:http` 假内核上直接测。
 * 返回的 `runIds` 恒为 `[首 run]`；审批与补参都不再新起 run。
 */
export async function driveTurn({
  baseUrl,
  conversationId,
  turn,
  timeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  approvalWaitMs = approvalWaitFromEnv(),
  maxActions = 8,
  intervalMs = DEFAULT_POLL_INTERVAL_MS,
}) {
  const startedAt = Date.now()
  const approvals = []
  const inputs = []
  const queue = (Array.isArray(turn.actions) ? turn.actions : []).map((action) => ({ ...action, _used: false }))
  const handled = new Set()
  let actionError

  const submitted = await submitRun({ baseUrl, input: turn.input, conversationId })
  const runId = submitted.runId
  const runIds = [runId]
  const statuses = []
  let waitedMs = 0
  let lastStatus = 'unknown'

  const pollUntilActionable = async () => {
    const phaseStartedAt = Date.now()
    for (;;) {
      const run = await fetchRun({ baseUrl, runId })
      lastStatus = run.status
      if (RUN_TERMINAL_STATUSES.includes(run.status)) {
        return { run, terminal: true, pending: [], waitedMs: Date.now() - phaseStartedAt }
      }
      if (run.status === 'waiting') {
        const listed = await fetchWaits({ baseUrl, runId })
        const pending = openWaits(listed.waits).filter((wait) => !handled.has(waitKey(wait)))
        if (pending.length > 0) return { run, terminal: false, pending, waitedMs: Date.now() - phaseStartedAt }
      }
      if (Date.now() - phaseStartedAt > timeoutMs) {
        throw Object.assign(new Error(`poll timeout after ${Date.now() - phaseStartedAt}ms, last status=${lastStatus}`), { runId })
      }
      await sleep(intervalMs)
    }
  }

  const takeAction = (kind) => {
    const action = queue.find((candidate) => candidate._used !== true && candidate.on === kind)
    if (action !== undefined) action._used = true
    return action
  }

  for (;;) {
    let phase
    try {
      phase = await pollUntilActionable()
    } catch (error) {
      throw Object.assign(error, { runId: error.runId ?? runId })
    }
    waitedMs += phase.waitedMs
    if (phase.terminal) {
      statuses.push(phase.run.status)
      break
    }

    const wait = phase.pending[0]
    const isApproval = wait.kind === 'approval'
    const index = (isApproval ? approvals.length : inputs.length) + 1
    const label = isApproval ? '待审批' : '待输入'
    const tool = wait.toolName ?? 'unknown'

    if (approvals.length + inputs.length >= maxActions) {
      actionError = `${label} #${index}（${tool}）超出 maxActions=${maxActions}，拒绝继续处理等待`
      break
    }

    const action = takeAction(isApproval ? 'pendingApproval' : 'pendingInput')

    if (action === undefined) {
      let settled
      try {
        settled = await waitWhileOpen({ baseUrl, runId, waitId: wait.id, inputVersion: wait.inputVersion, waitMs: approvalWaitMs, intervalMs })
      } catch (error) {
        throw Object.assign(error, { runId })
      }
      actionError = `${label} #${index}（${tool}，wait ${wait.id}）无对应 action；等待 ${settled.waitedMs}ms 后状态 ${settled.status}`
      if (isApproval) {
        approvals.push({
          index,
          kind: 'approval',
          waitId: wait.id,
          operationId: wait.operationId,
          tool,
          decision: null,
          status: null,
          bodyHead: '',
          pendingStatus: settled.status,
        })
      } else {
        inputs.push({
          index,
          kind: 'input',
          waitId: wait.id,
          operationId: wait.operationId,
          tool,
          submitted: false,
          status: null,
          bodyHead: '',
          pendingStatus: settled.status,
        })
      }
      break
    }

    if (isApproval) {
      const decision = action.decision
      if (!APPROVAL_DECISIONS.includes(decision)) {
        actionError = `${label} #${index} 的 decision=${JSON.stringify(decision)} 非法（只认 approve/reject）`
        break
      }
      let response
      try {
        response = await decideWait({ baseUrl, runId, waitId: wait.id, decision })
      } catch (error) {
        throw Object.assign(error, { runId })
      }
      const bodyHead = response.text.slice(0, 200)
      const entry = {
        index,
        kind: 'approval',
        waitId: wait.id,
        operationId: wait.operationId,
        tool,
        decision,
        status: response.status,
        bodyHead,
        runId,
      }
      if (response.status !== 200 && response.status !== 201) {
        approvals.push(entry)
        actionError = `${label} #${index} 拍板失败：HTTP ${response.status} ${bodyHead}`
        break
      }
      if (response.body !== null && typeof response.body === 'object' && ('runId' in response.body || 'resumedRunId' in response.body)) {
        approvals.push(entry)
        actionError = `${label} #${index} 的 N2 响应返回了旧字段 runId/resumedRunId（决定不应新建 run）：${bodyHead}`
        break
      }
      if (!isDecisionView(response.body, wait.id, decision)) {
        approvals.push(entry)
        actionError = `${label} #${index} 的 N2 响应不是 DecisionView：${bodyHead}`
        break
      }
      entry.decisionId = response.body.id
      entry.replayed = response.status === 200
      approvals.push(entry)
      handled.add(waitKey(wait))
      continue
    }

    // pendingInput：N3 补参
    if (action.values === null || typeof action.values !== 'object') {
      actionError = `${label} #${index} 的 pendingInput action 缺少 values 对象`
      break
    }
    const idempotencyKey = action.idempotencyKey ?? wait.operationId
    let response
    try {
      response = await submitWaitInput({
        baseUrl,
        runId,
        waitId: wait.id,
        inputVersion: wait.inputVersion,
        values: action.values,
        idempotencyKey,
      })
    } catch (error) {
      throw Object.assign(error, { runId })
    }
    const bodyHead = response.text.slice(0, 200)
    const entry = {
      index,
      kind: 'input',
      waitId: wait.id,
      operationId: wait.operationId,
      tool,
      submitted: true,
      status: response.status,
      bodyHead,
      runId,
      idempotencyKey,
    }
    if (response.status !== 200 && response.status !== 201) {
      inputs.push(entry)
      actionError = `${label} #${index} 补参失败：HTTP ${response.status} ${bodyHead}`
      break
    }
    const submissionError = inputSubmissionError(response.body, wait)
    if (submissionError !== null) {
      inputs.push(entry)
      actionError = `${label} #${index} 的 N3 响应不是 InputSubmissionView：${submissionError}；${bodyHead}`
      break
    }
    entry.submissionId = response.body.id
    entry.operationStatus = response.body.operationStatus
    entry.replayed = response.status === 200
    inputs.push(entry)
    handled.add(waitKey(wait))
    continue
  }

  for (const action of queue) {
    if (action._used === true) continue
    if (action.on === 'pendingApproval') {
      approvals.push({ index: approvals.length + 1, unused: true, kind: 'approval', decision: action.decision })
    } else if (action.on === 'pendingInput') {
      inputs.push({ index: inputs.length + 1, unused: true, kind: 'input', values: action.values })
    }
  }

  return {
    runIds,
    statuses,
    approvals,
    inputs,
    lastStatus,
    waitedMs,
    elapsedMs: Date.now() - startedAt,
    ...(actionError === undefined ? {} : { actionError }),
  }
}

/** 从 N9 SessionEntryView 提取工具调用名：assistant_message.toolCalls[].toolName。 */
function toolNames(entries) {
  const names = []
  for (const entry of entries ?? []) {
    if (entry?.kind !== 'assistant_message' || !Array.isArray(entry.toolCalls)) continue
    for (const call of entry.toolCalls) {
      if (typeof call?.toolName === 'string') names.push(call.toolName)
    }
  }
  return names
}

/** 从 N9 SessionEntryView 取最后一条 assistant_message.text。 */
function lastAssistantText(entries) {
  const messages = (entries ?? []).filter((entry) => entry?.kind === 'assistant_message')
  const last = messages[messages.length - 1]
  return typeof last?.text === 'string' ? last.text : ''
}

/** 去掉全部空白，用于答复断言：中文排版里「4号泵」与「4 号泵」是同一句话。 */
function squash(text) {
  return String(text ?? '').replace(/\s+/g, '')
}

/**
 * 判分（纯函数）。`expect` 作用在**最后一轮**；`turns[].entries` 是 N9 SessionEntryView。
 * 不读取旧 `items` / `function_call` / `payload.content` 形状——旧形状不会被静默兼容。
 */
export function judgeCase({ expect = {}, turns = [], stubCounters = { misses: [], exhausts: 0 } }) {
  const failures = []
  const fail = (key, reason) => failures.push({ key, reason })

  const lastTurn = turns[turns.length - 1]
  const turnEntries = lastTurn?.entries ?? []
  const called = toolNames(turnEntries)
  const calledSet = new Set(called)
  const reply = lastAssistantText(turnEntries)

  for (const name of expect.toolsMustCall ?? []) {
    if (!calledSet.has(name)) fail(`expect.toolsMustCall[${name}]`, `未调用；实际调用 ${called.length === 0 ? '（无）' : called.join(', ')}`)
  }
  const forbidden = (expect.toolsMustNotCall ?? []).filter((name) => calledSet.has(name))
  if (forbidden.length > 0) fail('expect.toolsMustNotCall', `不应调用但调用了：${forbidden.join(', ')}`)

  for (const needle of expect.replyMustContain ?? []) {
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

  for (const turn of turns) {
    if (turn?.actionError !== undefined) fail('actions', turn.actionError)
  }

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

  const misses = stubCounters.misses ?? []
  for (const miss of misses) fail('fixture', `fixture_missing: ${miss.method} ${miss.path}`)
  if ((stubCounters.exhausts ?? 0) > 0) fail('fixture', `fixture_exhausted: ${stubCounters.exhausts} 次（夹具次数不够）`)

  return { passed: failures.length === 0, failures, tools: called, reply }
}

/**
 * 读一条 case 的夹具：先看 `<fixtures>/routes.json`（一 case 一份），再退到 `<fixtures>/<caseId>/routes.json`。
 * v2 文档经共享加载器校验后交给 createStub 的状态引擎；缺少夹具沿用空 v1 路由的旧行为。
 */
export function loadCaseFixture(fixturesDir, caseId, fixtureRef) {
  const candidates = [join(fixturesDir, 'routes.json'), join(fixturesDir, String(fixtureRef ?? caseId), 'routes.json')]
  const routesPath = candidates.find((candidate) => existsSync(candidate))
  if (routesPath === undefined) return { format: 'v1', value: [], routeCount: 0 }
  const parsed = JSON.parse(readFileSync(routesPath, 'utf8'))
  const prepared = prepareFixtureDocument(parsed)
  if (prepared.format === 'invalid') throw new Error(`routes.json 形状不对：${routesPath}`)
  return prepared
}

function writeEvidence({ root, sha, caseId, caseSpec, entries, turns, stub, server }) {
  const dir = join(root, '.local', 'task', 'evals', 'failures', sha, caseId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'case.json'), JSON.stringify(caseSpec, null, 2), 'utf8')
  writeFileSync(join(dir, 'entries.json'), JSON.stringify(entries, null, 2), 'utf8')
  writeFileSync(join(dir, 'turns.json'), JSON.stringify(turns, null, 2), 'utf8')
  writeFileSync(join(dir, 'stub.json'), JSON.stringify(stub, null, 2), 'utf8')
  writeFileSync(
    join(dir, 'approvals.json'),
    JSON.stringify(
      turns.flatMap((turn) => turn.approvals ?? []),
      null,
      2
    ),
    'utf8'
  )
  writeFileSync(
    join(dir, 'inputs.json'),
    JSON.stringify(
      turns.flatMap((turn) => turn.inputs ?? []),
      null,
      2
    ),
    'utf8'
  )
  writeFileSync(join(dir, 'server.log'), `${server.getStderr().split('\n').slice(-STDERR_LINES_EVIDENCE).join('\n')}\n`, 'utf8')
  return dir
}

/** 两快照相减，得到「这一轮的夹具命中」。 */
export function diffCounters(after, before) {
  const hits = {}
  for (const [key, count] of Object.entries(after.hits ?? {})) {
    const delta = count - (before.hits?.[key] ?? 0)
    if (delta > 0) hits[key] = delta
  }
  const misses = (after.misses ?? []).slice((before.misses ?? []).length).map((miss) => ({ method: miss.method, path: miss.path }))
  return {
    hits,
    misses,
    exhausts: (after.exhausts ?? 0) - (before.exhausts ?? 0),
    supportHits: (after.supportHits ?? 0) - (before.supportHits ?? 0),
  }
}

/**
 * 跑一条 case：起 stub → 起 server → 逐轮（N7/N4/N1/N2/N3/N9）→ 判分 → 失败留证 → 拆。
 */
export async function runCase(caseSpec, options) {
  if (caseSpec?.gate === 'natural-missing-args') {
    const { runNaturalGateCase } = await import('./eval-gate.mjs')
    return runNaturalGateCase(caseSpec, options)
  }
  if (caseSpec?.gate !== undefined) {
    throw new Error(`不支持的 gate：${JSON.stringify(caseSpec.gate)}`)
  }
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

  const fixture = loadCaseFixture(fixturesDir, caseSpec.id)
  const routes = fixture.value
  ensureBuilt({ root, onLog })
  const stub = createStub(routes)
  await stub.ready
  onLog(`stub on ${stub.url}（${fixture.routeCount} 条路由）`)

  let server
  const turns = []
  try {
    server = await startServer({ root, caseId: caseSpec.id, tempRoot, stubUrl: stub.url, model, env, onLog, cleanOnFailure: !keepTemp })
    onLog(`server on ${server.baseUrl}（db ${server.dbPath}）`)

    const created = await createConversation({ baseUrl: server.baseUrl, title: `eval:${caseSpec.id}` })
    const conversationId = created.conversationId
    onLog(`conversation ${conversationId}（N10 创建，title=${created.title}）`)
    for (const [index, turn] of caseSpec.turns.entries()) {
      const before = (await fetchEntries({ baseUrl: server.baseUrl, conversationId })).length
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
          entries: [],
          error: String(error.message),
        })
        throw Object.assign(error, { turnIndex: index })
      }
      const allEntries = await fetchEntries({ baseUrl: server.baseUrl, conversationId })
      const turnEntries = allEntries.slice(before)
      turns.push({
        index,
        input: turn.input,
        runIds: driven.runIds,
        statuses: driven.statuses,
        elapsedMs: driven.elapsedMs,
        waitedMs: driven.waitedMs,
        tools: toolNames(turnEntries),
        reply: lastAssistantText(turnEntries),
        stubHits: diffCounters(stub.snapshot(), stubBefore),
        entries: turnEntries,
        approvals: driven.approvals,
        inputs: driven.inputs,
        ...(driven.actionError === undefined ? {} : { actionError: driven.actionError }),
      })
      onLog(
        `turn ${index + 1}/${caseSpec.turns.length}: ${driven.statuses.join('→')}，${driven.elapsedMs}ms，` +
          `工具 ${toolNames(turnEntries).length} 次，决定 ${driven.approvals.filter((entry) => entry.decision !== undefined && entry.decision !== null).length} 次，` +
          `补参 ${driven.inputs.filter((entry) => entry.submitted === true).length} 次`
      )
    }

    const entries = await fetchEntries({ baseUrl: server.baseUrl, conversationId })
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
      conversationId,
    }

    if (!result.passed) {
      await server.flushLog()
      result.evidenceDir = writeEvidence({
        root,
        sha,
        caseId: caseSpec.id,
        caseSpec,
        entries,
        turns: turns.map(({ entries: _entries, ...rest }) => rest),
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
  const { concurrency = 4, repeat = 1, onLog = () => {}, mode = 'fast', evidenceRunId: providedEvidenceRunId } = options
  const hasGate = caseSpecs.some((spec) => spec?.gate === 'natural-missing-args')
  let evidenceRunId = providedEvidenceRunId
  if (hasGate) {
    const { createEvidenceRunId, gateAttemptsForMode } = await import('./eval-gate.mjs')
    if (evidenceRunId === undefined) evidenceRunId = createEvidenceRunId()
    const { resolveEvidenceRunDir } = await import('./eval-evidence.mjs')
    resolveEvidenceRunDir(options.root, evidenceRunId)
    const gateRepeats = gateAttemptsForMode(mode)
    const jobs = []
    for (const spec of caseSpecs) {
      const count = spec?.gate === 'natural-missing-args' ? gateRepeats : repeat
      for (let round = 0; round < count; round += 1) jobs.push({ spec, round })
    }
    const results = []
    let cursor = 0
    const worker = async () => {
      while (cursor < jobs.length) {
        const job = jobs[cursor]
        cursor += 1
        const count = job.spec?.gate === 'natural-missing-args' ? gateRepeats : repeat
        const label = count > 1 ? `${job.spec.id}#${job.round + 1}` : job.spec.id
        try {
          const result = await runCase(job.spec, { ...options, onLog, mode, evidenceRunId, sampleIndex: job.round })
          results.push({ ...result, round: job.round, label, headSha: options.sha ?? result.headSha ?? null })
          onLog(`${result.passed ? 'PASS' : 'FAIL'} ${label}`)
        } catch (error) {
          results.push({
            id: job.spec.id,
            group: job.spec.group,
            gate: job.spec.gate,
            passed: false,
            round: job.round,
            label,
            failures: [{ key: 'run', reason: String(error.message ?? error) }],
            tools: [],
            elapsedMs: 0,
            runs: [],
            statuses: [],
          })
          onLog(`FAIL ${label}: ${error.message ?? error}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, () => worker()))
    try {
      const { finalizeNaturalGateRun } = await import('./eval-gate.mjs')
      finalizeNaturalGateRun({ root: options.root, evidenceRunId, results, mode, startedAt: options.gateStartedAt, headSha: options.sha ?? null })
    } catch (error) {
      results.push({
        id: '__gate_evidence__',
        group: 'D',
        passed: false,
        failures: [{ key: 'gate.evidence', reason: String(error?.message ?? error) }],
        tools: [],
        elapsedMs: 0,
        runs: [],
        statuses: [],
      })
      onLog(`FAIL gate evidence: ${error?.message ?? error}`)
    }
    return results
  }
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
          statuses: [],
        })
        onLog(`FAIL ${label}: ${error.message ?? error}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, () => worker()))
  return results
}

/** capset 版本：显式 env 优先，其次读 `<CAPSET_DIR>/capset.json` 的 `version`，读不到就 `null`。 */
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
    thinkingFormat: (process.env.LODESTAR_MODEL_THINKING_FORMAT ?? 'none').trim() || 'none',
    thinking: (process.env.LODESTAR_MODEL_THINKING ?? '').trim() || null,
  }
}
