/**
 * 评测工具链共用的本地回环端口安全 helper。
 *
 * 本机 Windows 的动态端口范围可能覆盖 Node 内置 fetch/undici 的 WHATWG bad-port 列表；
 * fetch 对列表内端口会在发出请求前直接抛出 `bad port`。所有供评测进程 fetch 的本地
 * HTTP 监听都应经过这里的 helper，避免随机拿到 blocked port。
 */

import { createServer as createNetServer } from 'node:net'

/** Node 内置 fetch/undici 在发出请求前就会拒绝的 WHATWG bad-port 列表（当前 Node v24.24.0）。 */
export const FETCH_BLOCKED_PORTS = Object.freeze([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])
const FETCH_BLOCKED_PORT_SET = new Set(FETCH_BLOCKED_PORTS)
const FETCH_BLOCKED_PORT_ERROR = 'could not bind a loopback port outside the WHATWG fetch blocked-port list'

/** 端口是否会被 Node 内置 fetch/undici 以 `bad port` 拒绝（非法数字同样返回 true）。 */
export function isFetchBlockedPort(port) {
  return !Number.isInteger(port) || port < 1 || port > 65535 || FETCH_BLOCKED_PORT_SET.has(port)
}

function listenNetServer(server, port, host) {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.off('listening', onListening)
      rejectListen(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolveListen(server.address())
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

function closeNetServer(server) {
  return new Promise((resolveClose, rejectClose) => {
    if (!server.listening) {
      resolveClose()
      return
    }
    server.close((error) => (error ? rejectClose(error) : resolveClose()))
  })
}

/**
 * 启动 Node HTTP/net server 到 127.0.0.1；绑定端口若命中 fetch bad-port 列表则关闭并重新自动分配。
 * options.ports 只用于测试注入候选端口序列（确定性覆盖 blocked 端口回退）。
 */
export async function listenLoopbackHttpServer(server, { host = '127.0.0.1', maxAttempts = 64, ports } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const requested = Array.isArray(ports) && attempt < ports.length ? ports[attempt] : 0
    let address
    try {
      address = await listenNetServer(server, requested, host)
    } catch (error) {
      if (error?.code === 'EADDRINUSE') continue
      throw error
    }
    const port = address && typeof address === 'object' ? address.port : null
    if (!isFetchBlockedPort(port)) return address
    await closeNetServer(server)
  }
  throw new Error(FETCH_BLOCKED_PORT_ERROR)
}

/** 为 Fastify 等只接受显式端口的监听器寻找一个不在 fetch bad-port 列表里的本地空闲端口。 */
export async function findSafeLoopbackPort({ host = '127.0.0.1', maxAttempts = 64, ports } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const requested = Array.isArray(ports) && attempt < ports.length ? ports[attempt] : 0
    const probe = createNetServer()
    let address
    try {
      address = await listenNetServer(probe, requested, host)
    } catch (error) {
      await closeNetServer(probe)
      if (error?.code === 'EADDRINUSE') continue
      throw error
    }
    const port = address && typeof address === 'object' ? address.port : null
    await closeNetServer(probe)
    if (!isFetchBlockedPort(port)) return port
  }
  throw new Error(FETCH_BLOCKED_PORT_ERROR)
}
