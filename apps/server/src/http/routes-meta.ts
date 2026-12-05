import type { FastifyInstance } from 'fastify'

import { requireIdentity } from './guard.js'
import type { HttpOptions } from './contracts.js'

/** 运维面：只读、要身份（不是公开端点），把「工具少了」的两种原因分开列出来。 */
export function registerMetaRoutes(app: FastifyInstance, options: HttpOptions): void {
  app.get('/capabilities', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    if (options.capabilities === undefined) return reply.code(404).send({ error: 'capabilities_unavailable' })
    return reply.code(200).send(options.capabilities)
  })
}
