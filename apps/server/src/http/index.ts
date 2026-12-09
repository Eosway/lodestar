import type { ServerResponse } from 'node:http'

import Fastify, { type FastifyInstance } from 'fastify'

import type { HttpOptions } from './contracts.js'
import { registerConversationRoutes } from './routes-conversations.js'
import { registerEventRoutes } from './routes-events.js'
import { registerMetaRoutes } from './routes-meta.js'
import { registerRunRoutes } from './routes-runs.js'

export type { CreateTaskOptions, HttpOptions } from './contracts.js'

export function createHttpServer(options: HttpOptions): FastifyInstance {
  const heartbeatMs = options.heartbeatMs ?? 15000
  const sseClients = new Set<ServerResponse>()
  const app = typeof options.logger === 'object' ? Fastify({ loggerInstance: options.logger }) : Fastify({ logger: options.logger ?? true })

  app.addHook('onClose', async () => {
    for (const client of sseClients) client.end()
    sseClients.clear()
  })

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }))

  registerMetaRoutes(app, options)
  registerRunRoutes(app, options)
  registerConversationRoutes(app, options)
  registerEventRoutes(app, options, { heartbeatMs, sseClients })

  return app
}
