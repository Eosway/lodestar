/**
 * integration 测试专用的 fetch-safe 回环端口 helper。
 *
 * 背景：Node 内置 fetch（undici）在发出请求前按 WHATWG bad-port 列表直接拒绝端口
 * （Node v24.24.0 下如 6000、6665–6669 等），而 Windows 的动态端口范围可能覆盖这些端口；
 * 测试若用 `app.listen({ port: 0 })`/`server.listen(0, ...)` 随机拿到 blocked 端口后再 fetch，
 * 会得到 `TypeError: fetch failed / bad port`——这是测试端口分配与 fetch 安全端口列表耦合，
 * 不是产品回归，也不应通过调大超时/重试/跳过处理。
 *
 * 本 helper 与 `tools/eval/runtime/loopback.mjs` 的 WHATWG blocked-port 口径一致，但在此独立实现，
 * 不跨依赖 eval 工具链；只绑定 `127.0.0.1`。`findSafeLoopbackPort()` 先绑 127.0.0.1:0 探测，
 * 拿到端口后立即关闭；若命中 blocked 列表（或与上一次返回端口相同）则重试，最终只返回可安全
 * fetch 的端口；调用方随后用该端口显式 listen（`app.listen({ port: safePort, host: '127.0.0.1' })`
 * 或 `server.listen(safePort, '127.0.0.1', ...)`）。若多次尝试仍无可用端口则直接抛错，绝不返回
 * blocked 端口假装成功。
 *
 * 仅放在 `test/support/integration/`：依赖 `node:net` 的真实回环绑定，不属于 unit 传递闭包
 * （unit 禁止 fs/http/net/sqlite 等 I/O），unit 测试不得引用本文件。
 */
import { createServer as createNetServer, type Server as NetServer } from 'node:net'

/** 只允许回环 IPv4 地址；findSafeLoopbackPort 不接受其他 host。 */
export const SAFE_LOOPBACK_HOST = '127.0.0.1' as const

/** Node 内置 fetch/undici 在发出请求前就会拒绝的 WHATWG bad-port 列表（与 `tools/eval/runtime/loopback.mjs` 相同的 Node v24.24.0 口径）。 */
export const FETCH_BLOCKED_PORTS: readonly number[] = Object.freeze([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])
const FETCH_BLOCKED_PORT_SET = new Set<number>(FETCH_BLOCKED_PORTS)
const MAX_ATTEMPTS = 64
const SAFE_LOOPBACK_PORT_ERROR = 'could not bind a fetch-safe 127.0.0.1 loopback port outside the WHATWG fetch blocked-port list'

/** 端口是否会被 Node 内置 fetch/undici 以 `bad port` 拒绝；非整数、越界或非数字同样返回 true。 */
export function isFetchBlockedPort(port: number): boolean {
  return !Number.isInteger(port) || port < 1 || port > 65535 || FETCH_BLOCKED_PORT_SET.has(port)
}

export interface FindSafeLoopbackPortOptions {
  /** 仅用于测试注入候选端口序列（确定性覆盖 blocked 端口回退）；缺省或用尽后使用 0 由 OS 分配。 */
  readonly ports?: readonly number[]
  /** 最多探测次数；默认 64。 */
  readonly maxAttempts?: number
}

/** 同一模块实例内避免连续两次返回同一个刚释放的端口（调用方用显式端口，不依赖 OS 再次随机）。 */
let lastAssignedPort: number | undefined

function listenProbe(server: NetServer, port: number): Promise<number> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      rejectListen(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      const address = server.address()
      if (address === null || typeof address === 'string') {
        rejectListen(new Error('loopback port probe did not expose a TCP address'))
        return
      }
      resolveListen(address.port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, SAFE_LOOPBACK_HOST)
  })
}

function closeProbe(server: NetServer): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    if (!server.listening) {
      resolveClose()
      return
    }
    server.close((error) => (error ? rejectClose(error) : resolveClose()))
  })
}

/**
 * 只在 127.0.0.1 上探测并返回一个不在 fetch bad-port 列表里的端口。
 * `ports` 候选序列失败（EADDRINUSE）或命中 blocked 列表时继续下一次尝试；用尽 maxAttempts 直接抛错。
 */
export async function findSafeLoopbackPort(options: FindSafeLoopbackPortOptions = {}): Promise<number> {
  const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('maxAttempts must be a positive integer')
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const requested = options.ports !== undefined && attempt < options.ports.length ? (options.ports[attempt] ?? 0) : 0
    const probe = createNetServer()
    let port: number
    try {
      port = await listenProbe(probe, requested)
    } catch (error) {
      await closeProbe(probe).catch(() => undefined)
      if ((error as { code?: unknown }).code === 'EADDRINUSE') continue
      throw error
    }
    await closeProbe(probe)
    if (isFetchBlockedPort(port)) continue
    if (port === lastAssignedPort) continue
    lastAssignedPort = port
    return port
  }
  throw new Error(SAFE_LOOPBACK_PORT_ERROR)
}
