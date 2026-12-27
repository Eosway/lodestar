import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type RegisteredTool, type ToolManifest } from '@eosway/lodestar-capset'
import type { Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import type { RequestIdentity } from '../../src/identity.js'
import { createRunCoordinator, type CoordinatorBudgets, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { WaitService, type CoordinatorResumePort } from '../../src/run/waits/wait-service.js'
import { openRuntimeStore, RuntimeStoreError, type RuntimeStore } from '../../src/store/index.js'

const ACTOR = 'actor_a04_recovery'
const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'A04 Recovery Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer a04',
}
const SYSTEM_PROMPT = 'You are the A04 recovery scripted assistant.'
const CONFIRMATION_SECRET = 'a04-recovery-confirmation-secret-0123456789'
const BUDGETS: CoordinatorBudgets = { transportRetries: 0, maxModelStepRetries: 0, maxCompressionAttempts: 0 }
const T0 = '2026-12-23T05:00:00.000Z'
const T1 = '2026-12-23T05:00:01.000Z'
const T2 = '2026-12-23T05:00:02.000Z'
const T_FUTURE = '2026-12-23T07:00:00.000Z'
const MODEL: Model<Api> = {
  id: 'gpt-a04-scripted',
  name: 'A04 Scripted Model',
  api: 'a04-test-api',
  provider: 'a04-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const readTool: RegisteredTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询报警',
    description: '查询报警列表。',
    permissions: ['alarm:read'],
    riskLevel: 'R0',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'alarm.query', request: { type: 'http', method: 'POST', path: '/api/alert/data/list' } } as unknown as Binding,
}
const writeTool: RegisteredTool = {
  manifest: {
    name: 'device.add',
    kind: 'device.command',
    title: '新增设备',
    description: '登记一台设备。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, required: ['deviceId'], additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'create' },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
  validateInput: (() => ({ ok: true })) as never,
}
const patchTool: RegisteredTool = {
  manifest: {
    name: 'device.patch',
    kind: 'business.command',
    title: '修改设备',
    description: '修改设备属性。',
    permissions: ['alarm:write'],
    riskLevel: 'R1',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, required: ['deviceId'], additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.patch', request: { type: 'http', method: 'POST', path: '/api/device/patch' } } as unknown as Binding,
  validateInput: ((args: Record<string, unknown>) =>
    typeof args.deviceId === 'string' && args.deviceId.length > 0 ? { ok: true } : { ok: false, missing: ['deviceId'], errors: [] }) as never,
}
const flowTool: RegisteredTool = {
  manifest: {
    name: 'device.flow',
    kind: 'business.command',
    title: '设备流程',
    description: '带审批的缺参流程。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, required: ['deviceId'], additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'create' },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.flow', request: { type: 'http', method: 'POST', path: '/api/device/flow' } } as unknown as Binding,
  validateInput: ((args: Record<string, unknown>) =>
    typeof args.deviceId === 'string' && args.deviceId.length > 0 ? { ok: true } : { ok: false, missing: ['deviceId'], errors: [] }) as never,
}
function registry(): ToolRegistry {
  return new ToolRegistry().register(readTool).register(writeTool).register(patchTool).register(flowTool)
}

function assistantMessage(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: 1_700_000_000_000,
  }
}

function lastUserText(context: unknown): string {
  const messages = ((context as { messages?: readonly { role?: string; content?: unknown }[] }).messages ?? []).slice()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== 'user') continue
    if (typeof message.content === 'string') return message.content
    if (Array.isArray(message.content)) {
      const texts = message.content
        .filter(
          (block): block is { type: string; text?: string } => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text'
        )
        .map((block) => block.text ?? '')
      if (texts.length > 0) return texts.join('')
    }
  }
  return ''
}
function hasNonUserMessage(context: unknown): boolean {
  const messages = (context as { messages?: readonly { role?: string }[] }).messages ?? []
  return messages.some((message) => message.role !== 'user' && message.role !== 'system')
}

type ScenarioKind = 'approval' | 'input' | 'multiApproval' | 'flow' | 'text'
interface ScenarioRecord {
  readonly calls: string[]
  readonly kinds: Readonly<Record<string, ScenarioKind>>
}
function scenarioStream(record: ScenarioRecord): StreamFn {
  return (model, context) => {
    const tag = lastUserText(context).split(' ')[0] ?? ''
    record.calls.push(tag)
    const stream = createAssistantMessageEventStream()
    const kind = record.kinds[tag] ?? 'text'
    if (kind !== 'text' && !hasNonUserMessage(context)) {
      const calls =
        kind === 'approval'
          ? [{ id: `call_${tag}_a`, name: 'device.add', args: { deviceId: `dev-${tag}` } }]
          : kind === 'input'
            ? [{ id: `call_${tag}_p`, name: 'device.patch', args: {} }]
            : kind === 'multiApproval'
              ? [
                  { id: `call_${tag}_1`, name: 'device.add', args: { deviceId: `dev-${tag}-1` } },
                  { id: `call_${tag}_2`, name: 'device.add', args: { deviceId: `dev-${tag}-2` } },
                ]
              : [{ id: `call_${tag}_f`, name: 'device.flow', args: {} }]
      const message = assistantMessage(
        model,
        calls.map((call) => ({ type: 'toolCall' as const, id: call.id, name: call.name, arguments: call.args as never })),
        'toolUse'
      )
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: 'toolUse', message })
      return stream
    }
    const message = assistantMessage(model, [{ type: 'text', text: `${tag}-final` }], 'stop')
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: 'stop', message })
    return stream
  }
}

const tempDirs: string[] = []
function tempDbPath(prefix = 'recovery'): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-a04-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

interface TransportCount {
  count: number
}
function makeCoordinator(
  store: RuntimeStore,
  stream: StreamFn,
  transport: TransportCount,
  options: { readonly now?: () => string; readonly recoveryIdentity?: boolean } = {}
): RunCoordinator {
  return createRunCoordinator({
    store,
    registry: registry(),
    createTransport: (): Transport => ({
      async request() {
        transport.count += 1
        return { status: 200, headers: {}, body: { ok: true, devices: [{ id: 'dev-1' }] } } as never
      },
    }),
    model: MODEL,
    streamFn: stream,
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: 128_000,
    budgets: BUDGETS,
    confirmationSecret: CONFIRMATION_SECRET,
    now: options.now ?? (() => new Date().toISOString()),
    ...(options.recoveryIdentity === false ? {} : { resolveRecoveryIdentity: (actorId: string) => (actorId === ACTOR ? IDENTITY : undefined) }),
  })
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function snapshotAll(path: string): string {
  const db = new DatabaseSync(path)
  try {
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as unknown as { name: string }[]
    ).map((row) => row.name)
    const out: Record<string, unknown[]> = {}
    for (const table of tables) out[table] = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()
    return JSON.stringify(out)
  } finally {
    db.close()
  }
}
function downgradeRun(path: string, runId: string): void {
  const db = new DatabaseSync(path)
  try {
    db.prepare('UPDATE runtime_runs SET checkpoint_phase = NULL, checkpoint_revision = 0 WHERE id = ?').run(runId)
  } finally {
    db.close()
  }
}
function rawRun(path: string, runId: string): Record<string, unknown> {
  const db = new DatabaseSync(path)
  try {
    return db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(runId) as unknown as Record<string, unknown>
  } finally {
    db.close()
  }
}

async function produceWait(
  path: string,
  convId: string,
  runId: string,
  tag: string,
  kind: ScenarioKind,
  waitCount = 1,
  options: { readonly now?: () => string } = {}
): Promise<{ operationIds: string[]; waitIds: string[] }> {
  const store = openRuntimeStore(path)
  store.createConversation(ACTOR, { id: convId, title: convId, createdAt: T0 })
  const rec: ScenarioRecord = { calls: [], kinds: { [tag]: kind } }
  const coordinator = makeCoordinator(store, scenarioStream(rec), { count: 0 }, options)
  const submitted = coordinator.submit({ identity: IDENTITY, text: `${tag} run`, conversationId: convId, runId, idempotencyKey: `key_${runId}` })
  submitted.created.catch(() => undefined)
  submitted.completed.catch(() => undefined)
  try {
    await submitted.created
    await waitFor(() => store.listWaits(ACTOR, runId).filter((wait) => wait.status === 'open').length === waitCount)
    const operationIds = store.listOperations(ACTOR, runId).map((operation) => operation.id)
    const waitIds = store
      .listWaits(ACTOR, runId)
      .filter((wait) => wait.status === 'open')
      .map((wait) => wait.id)
    return { operationIds, waitIds }
  } finally {
    await coordinator.close().catch(() => undefined)
    store.close()
  }
}

function terminalCount(store: RuntimeStore, runId: string): number {
  return store.readRunEvents(ACTOR, runId, { limit: 500 }).events.filter((event) => event.type === 'run.finished').length
}
function inputCount(store: RuntimeStore, convId: string): number {
  return store.listConversationEntriesForActor(ACTOR, convId, 0, 200).entries.filter((entry) => entry.kind === 'user_input').length
}
function eventSeqsContiguous(store: RuntimeStore, runId: string): boolean {
  const events = store.readRunEvents(ACTOR, runId, { limit: 500 }).events
  return events.every((event, index) => event.seq === index + 1)
}

interface SpyCalls {
  readonly resume: string[]
  recover: number
  submit: number
  submitIdempotent: number
}
function spyCoordinator(spy: SpyCalls): CoordinatorResumePort {
  return {
    resumeRun(runId: string) {
      spy.resume.push(runId)
      return Promise.resolve()
    },
    recover() {
      spy.recover += 1
      return Promise.resolve()
    },
    submit() {
      spy.submit += 1
      throw new Error('submit not expected in wait replay')
    },
    submitIdempotent() {
      spy.submitIdempotent += 1
      throw new Error('submitIdempotent not expected in wait replay')
    },
  }
}

describe('A04-2 checkpoint-driven recovery windows and wait resume (new lifecycle rows)', () => {
  it('W1a: approval decision committed before crash is continued on restart without outbound re-send', async () => {
    const path = tempDbPath('w1a')
    const { operationIds, waitIds } = await produceWait(path, 'conv_w1a', 'run_w1a', 'W1A', 'approval')
    const decided = openRuntimeStore(path)
    try {
      const before = decided.getCheckpoint(ACTOR, 'run_w1a')
      expect(before.phase).toBe('wait')
      decided.decideWait(ACTOR, 'run_w1a', waitIds[0]!, { decisionId: 'dec_w1a', decidedAt: new Date().toISOString(), action: 'approve' })
      const after = decided.getCheckpoint(ACTOR, 'run_w1a')
      expect(after.phase).toBe('reconcile')
      expect(after.revision).toBe(before.revision + 1)
      expect(decided.listWaits(ACTOR, 'run_w1a')[0]!.status).toBe('approved')
      expect(decided.getOperation(ACTOR, 'run_w1a', operationIds[0]!).status).toBe('ready')
    } finally {
      decided.close()
    }

    const store = openRuntimeStore(path)
    const rec: ScenarioRecord = { calls: [], kinds: { W1A: 'approval' } }
    const transport: TransportCount = { count: 0 }
    const coordinator = makeCoordinator(store, scenarioStream(rec), transport)
    try {
      await coordinator.recover()
      const final = await coordinator.waitForRun('run_w1a')
      expect(final).toMatchObject({ status: 'completed', answer: 'W1A-final' })
      // 无审批身份 fail-closed：本地失败、零业务出站、模型继续收口
      expect(store.getOperation(ACTOR, 'run_w1a', operationIds[0]!)).toMatchObject({
        status: 'failed',
        outcome: { kind: 'failed', outbound: false, code: 'PERMISSION_DENIED', reason: 'APPROVAL_PERMISSION_UNAVAILABLE' },
      })
      expect(transport.count).toBe(0)
      expect(inputCount(store, 'conv_w1a')).toBe(1)
      expect(terminalCount(store, 'run_w1a')).toBe(1)
      expect(eventSeqsContiguous(store, 'run_w1a')).toBe(true)
      const entries = store.listConversationEntriesForActor(ACTOR, 'conv_w1a', 0, 100).entries
      expect(entries.filter((entry) => entry.kind === 'tool_result')).toHaveLength(1)
      const beforeEvents = store.readRunEvents(ACTOR, 'run_w1a', { limit: 500 }).events.length
      const beforeRev = store.getCheckpoint(ACTOR, 'run_w1a')
      await coordinator.recover()
      expect(store.readRunEvents(ACTOR, 'run_w1a', { limit: 500 }).events.length).toBe(beforeEvents)
      expect(store.getCheckpoint(ACTOR, 'run_w1a')).toEqual(beforeRev)
    } finally {
      await coordinator.close()
      store.close()
    }
  })

  it('W1a-approver: restart without a waiting block approves online with the real test identity and dispatches exactly once', async () => {
    const path = tempDbPath('w1a-approver')
    const { operationIds, waitIds } = await produceWait(path, 'conv_w1a_ap', 'run_w1a_ap', 'W1AAP', 'approval')
    const store = openRuntimeStore(path)
    const rec: ScenarioRecord = { calls: [], kinds: { W1AAP: 'approval' } }
    const transport: TransportCount = { count: 0 }
    const coordinator = makeCoordinator(store, scenarioStream(rec), transport)
    try {
      // 真实 SQLite 关闭重开后的新协调器尚未 recover，不存在原等待块/执行 job
      expect(store.getRun(ACTOR, 'run_w1a_ap').status).toBe('waiting')
      expect(store.listWaits(ACTOR, 'run_w1a_ap').filter((wait) => wait.status === 'open')).toHaveLength(1)
      expect(coordinator.getTrace('run_w1a_ap')).toBeUndefined()
      const waitService = new WaitService({ store, registry: registry(), coordinator, now: () => new Date().toISOString() })
      const decided = await waitService.decide(IDENTITY, 'run_w1a_ap', waitIds[0]!, { decision: 'approve' })
      expect(decided.status).toBe(201)
      expect(decided.decision).toMatchObject({ action: 'approve', actorId: ACTOR })

      await waitFor(() => store.getRun(ACTOR, 'run_w1a_ap').status === 'completed')
      await coordinator.drain()
      const final = store.getRun(ACTOR, 'run_w1a_ap')
      expect(final).toMatchObject({ status: 'completed', answer: 'W1AAP-final' })
      // 审批通过、有真实身份：仅一次业务出站，Operation 成功且 outbound=true
      expect(store.getOperation(ACTOR, 'run_w1a_ap', operationIds[0]!)).toMatchObject({
        status: 'succeeded',
        outcome: { kind: 'succeeded', outbound: true },
      })
      expect(transport.count).toBe(1)
      expect(rec.calls).toEqual(['W1AAP'])
      expect(store.listWaits(ACTOR, 'run_w1a_ap')[0]!.status).toBe('approved')
      expect(terminalCount(store, 'run_w1a_ap')).toBe(1)
      expect(inputCount(store, 'conv_w1a_ap')).toBe(1)
      const entries = store.listConversationEntriesForActor(ACTOR, 'conv_w1a_ap', 0, 100).entries
      expect(entries.filter((entry) => entry.kind === 'tool_result')).toHaveLength(1)
      expect(entries.filter((entry) => entry.kind === 'assistant_message' && entry.text === 'W1AAP-final')).toHaveLength(1)
      expect(eventSeqsContiguous(store, 'run_w1a_ap')).toBe(true)
      const beforeEvents = store.readRunEvents(ACTOR, 'run_w1a_ap', { limit: 500 }).events.length
      const beforeCheckpoint = store.getCheckpoint(ACTOR, 'run_w1a_ap')
      const beforeTrace = coordinator.getTrace('run_w1a_ap')
      expect(beforeCheckpoint.phase).toBe('terminal')
      expect(beforeTrace?.driverRuns).toBe(1)

      // 终态后再次 recover：不重复派发、不重复写终态/答复
      await coordinator.recover()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(transport.count).toBe(1)
      expect(rec.calls).toEqual(['W1AAP'])
      expect(store.readRunEvents(ACTOR, 'run_w1a_ap', { limit: 500 }).events.length).toBe(beforeEvents)
      expect(store.readRunEvents(ACTOR, 'run_w1a_ap', { limit: 500 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
      expect(store.getCheckpoint(ACTOR, 'run_w1a_ap')).toEqual(beforeCheckpoint)
      expect(coordinator.getTrace('run_w1a_ap')?.driverRuns).toBe(1)
      expect(terminalCount(store, 'run_w1a_ap')).toBe(1)
      expect(
        store
          .listConversationEntriesForActor(ACTOR, 'conv_w1a_ap', 0, 100)
          .entries.filter((entry) => entry.kind === 'assistant_message' && entry.text === 'W1AAP-final')
      ).toHaveLength(1)
    } finally {
      await coordinator.close()
      store.close()
    }
  })

  it('W2: committed input submission continues once with recovery identity and fails closed without one', async () => {
    for (const mode of ['with-identity', 'production-equivalent'] as const) {
      const path = tempDbPath(`w2-${mode}`)
      const runId = `run_w2_${mode === 'with-identity' ? 'id' : 'prod'}`
      const tag = mode === 'with-identity' ? 'W2I' : 'W2P'
      const convId = `conv_${tag}`
      const { operationIds, waitIds } = await produceWait(path, convId, runId, tag, 'input')
      const submitted = openRuntimeStore(path)
      try {
        const before = submitted.getCheckpoint(ACTOR, runId)
        expect(before.phase).toBe('wait')
        submitted.submitWaitInput(ACTOR, runId, waitIds[0]!, {
          inputVersion: 1,
          values: { deviceId: 'dev-w2' },
          submissionId: `sub_${tag}`,
          submittedAt: new Date().toISOString(),
          operationStatus: 'ready',
          needsApproval: false,
          missing: [],
        })
        expect(submitted.getCheckpoint(ACTOR, runId).phase).toBe('reconcile')
        expect(submitted.getOperation(ACTOR, runId, operationIds[0]!).status).toBe('ready')
      } finally {
        submitted.close()
      }
      const store = openRuntimeStore(path)
      const rec: ScenarioRecord = { calls: [], kinds: { [tag]: 'input' } }
      const transport: TransportCount = { count: 0 }
      const coordinator = makeCoordinator(store, scenarioStream(rec), transport, {
        recoveryIdentity: mode === 'with-identity',
      })
      try {
        await coordinator.recover()
        const final = await coordinator.waitForRun(runId)
        expect(final).toMatchObject({ status: 'completed', answer: `${tag}-final` })
        expect(terminalCount(store, runId)).toBe(1)
        expect(inputCount(store, convId)).toBe(1)
        const entries = store.listConversationEntriesForActor(ACTOR, convId, 0, 100).entries
        expect(entries.filter((entry) => entry.kind === 'tool_result')).toHaveLength(1)
        if (mode === 'with-identity') {
          expect(transport.count).toBe(1)
          expect(store.getOperation(ACTOR, runId, operationIds[0]!)).toMatchObject({ status: 'succeeded', outcome: { outbound: true } })
        } else {
          // 无恢复身份：拒绝出站，仍以失败工具结果收口
          expect(transport.count).toBe(0)
          expect(store.getOperation(ACTOR, runId, operationIds[0]!)).toMatchObject({ status: 'failed', outcome: { outbound: false } })
        }
        const beforeEvents = store.readRunEvents(ACTOR, runId, { limit: 500 }).events.length
        await coordinator.recover()
        expect(store.readRunEvents(ACTOR, runId, { limit: 500 }).events.length).toBe(beforeEvents)
        expect(transport.count).toBe(mode === 'with-identity' ? 1 : 0)
      } finally {
        await coordinator.close()
        store.close()
      }
    }
  }, 30_000)

  it('W3: reject, expiry and cancel committed before restart each settle the same Run exactly once', async () => {
    // reject
    const rejectPath = tempDbPath('w3-reject')
    const rejectWait = await produceWait(rejectPath, 'conv_w3r', 'run_w3r', 'W3R', 'approval')
    const rejectSeed = openRuntimeStore(rejectPath)
    try {
      rejectSeed.decideWait(ACTOR, 'run_w3r', rejectWait.waitIds[0]!, { decisionId: 'dec_w3r', decidedAt: new Date().toISOString(), action: 'reject' })
      expect(rejectSeed.getCheckpoint(ACTOR, 'run_w3r').phase).toBe('reconcile')
    } finally {
      rejectSeed.close()
    }
    const rejectStore = openRuntimeStore(rejectPath)
    const rejectTransport: TransportCount = { count: 0 }
    const rejectRec: ScenarioRecord = { calls: [], kinds: { W3R: 'approval' } }
    const rejectCoord = makeCoordinator(rejectStore, scenarioStream(rejectRec), rejectTransport)
    try {
      await rejectCoord.recover()
      expect(await rejectCoord.waitForRun('run_w3r')).toMatchObject({ status: 'completed', answer: 'W3R-final' })
      expect(rejectTransport.count).toBe(0)
      expect(rejectStore.getOperation(ACTOR, 'run_w3r', rejectWait.operationIds[0]!)).toMatchObject({
        status: 'rejected',
        outcome: { outbound: false, kind: 'rejected' },
      })
      const entries = rejectStore.listConversationEntriesForActor(ACTOR, 'conv_w3r', 0, 100).entries
      expect(entries.filter((entry) => entry.kind === 'tool_result')).toHaveLength(1)
      expect(entries.find((entry) => entry.kind === 'tool_result')).toMatchObject({ status: 'rejected', isError: true })
      expect(terminalCount(rejectStore, 'run_w3r')).toBe(1)
    } finally {
      await rejectCoord.close()
      rejectStore.close()
    }

    // expiry (durable expires_at wins; late approval rejected)
    const expirePath = tempDbPath('w3-expire')
    const expireWait = await produceWait(expirePath, 'conv_w3x', 'run_w3x', 'W3X', 'approval', 1, { now: () => T0 })
    const expireStore = openRuntimeStore(expirePath)
    const expireTransport: TransportCount = { count: 0 }
    const expireRec: ScenarioRecord = { calls: [], kinds: { W3X: 'approval' } }
    const expireCoord = makeCoordinator(expireStore, scenarioStream(expireRec), expireTransport, { now: () => T_FUTURE })
    try {
      await expireCoord.recover()
      expect(await expireCoord.waitForRun('run_w3x')).toMatchObject({ status: 'completed', answer: 'W3X-final' })
      expect(expireStore.listWaits(ACTOR, 'run_w3x')[0]!.status).toBe('expired')
      expect(expireStore.getOperation(ACTOR, 'run_w3x', expireWait.operationIds[0]!)).toMatchObject({
        status: 'expired',
        outcome: { outbound: false, kind: 'expired' },
      })
      expect(expireTransport.count).toBe(0)
      expect(() =>
        expireStore.decideWait(ACTOR, 'run_w3x', expireWait.waitIds[0]!, { decisionId: 'dec_late', decidedAt: T_FUTURE, action: 'approve' })
      ).toThrowError(RuntimeStoreError)
      expect(terminalCount(expireStore, 'run_w3x')).toBe(1)
    } finally {
      await expireCoord.close()
      expireStore.close()
    }

    // cancel committed before restart
    const cancelPath = tempDbPath('w3-cancel')
    const cancelWait = await produceWait(cancelPath, 'conv_w3c', 'run_w3c', 'W3C', 'approval')
    const cancelSeed = openRuntimeStore(cancelPath)
    try {
      cancelSeed.requestCancel(ACTOR, 'run_w3c', new Date().toISOString())
      expect(cancelSeed.getCheckpoint(ACTOR, 'run_w3c').phase).toBe('reconcile')
    } finally {
      cancelSeed.close()
    }
    const cancelStore = openRuntimeStore(cancelPath)
    const cancelTransport: TransportCount = { count: 0 }
    const cancelRec: ScenarioRecord = { calls: [], kinds: { W3C: 'approval' } }
    const cancelCoord = makeCoordinator(cancelStore, scenarioStream(cancelRec), cancelTransport)
    try {
      await cancelCoord.recover()
      const final = await cancelCoord.waitForRun('run_w3c')
      expect(final.status).toBe('cancelled')
      expect(final.answer).toBeUndefined()
      expect(cancelStore.getCheckpoint(ACTOR, 'run_w3c').phase).toBe('terminal')
      expect(cancelStore.getOperation(ACTOR, 'run_w3c', cancelWait.operationIds[0]!)).toMatchObject({
        status: 'cancelled',
        outcome: { outbound: false, kind: 'cancelled' },
      })
      expect(cancelStore.listWaits(ACTOR, 'run_w3c')[0]!.status).toBe('cancelled')
      expect(cancelTransport.count).toBe(0)
      expect(cancelRec.calls).toEqual([])
      expect(cancelStore.listConversationEntriesForActor(ACTOR, 'conv_w3c', 0, 100).entries.filter((entry) => entry.kind === 'assistant_message')).toHaveLength(
        1
      )
      expect(terminalCount(cancelStore, 'run_w3c')).toBe(1)
      expect(cancelStore.getRun(ACTOR, 'run_w3c').failure).toBeUndefined()
    } finally {
      await cancelCoord.close()
      cancelStore.close()
    }
  }, 30_000)

  it('W4: multi-wait only reconciles after all waits resolve; input->approval keeps wait; replay repair opens missing wait', async () => {
    // (a) 两个审批等待：关一个不能派发整批，全部解除才继续
    const multiPath = tempDbPath('w4-multi')
    const store = openRuntimeStore(multiPath)
    store.createConversation(ACTOR, { id: 'conv_w4m', title: 'conv_w4m', createdAt: T0 })
    const rec: ScenarioRecord = { calls: [], kinds: { W4M: 'multiApproval' } }
    const transport: TransportCount = { count: 0 }
    const coordinator = makeCoordinator(store, scenarioStream(rec), transport)
    const submitted = coordinator.submit({ identity: IDENTITY, text: 'W4M run', conversationId: 'conv_w4m', runId: 'run_w4m', idempotencyKey: 'key_w4m' })
    submitted.created.catch(() => undefined)
    submitted.completed.catch(() => undefined)
    try {
      await submitted.created
      await waitFor(() => store.listWaits(ACTOR, 'run_w4m').filter((wait) => wait.status === 'open').length === 2)
      const waits = store.listWaits(ACTOR, 'run_w4m')
      const ops = store.listOperations(ACTOR, 'run_w4m')
      expect(rec.calls).toEqual(['W4M'])
      expect(store.getCheckpoint(ACTOR, 'run_w4m').phase).toBe('wait')
      const revBefore = store.getCheckpoint(ACTOR, 'run_w4m').revision
      store.decideWait(ACTOR, 'run_w4m', waits[0]!.id, { decisionId: 'dec_w4m_1', decidedAt: new Date().toISOString(), action: 'reject' })
      const partial = store.getCheckpoint(ACTOR, 'run_w4m')
      expect(partial.phase).toBe('wait')
      expect(partial.revision).toBeGreaterThan(revBefore)
      expect(store.getRun(ACTOR, 'run_w4m').status).toBe('waiting')
      expect(rec.calls).toEqual(['W4M'])
      await coordinator.recover()
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(rec.calls).toEqual(['W4M'])
      expect(transport.count).toBe(0)
      expect(
        store
          .listOperations(ACTOR, 'run_w4m')
          .map((operation) => operation.status)
          .sort()
      ).toEqual(['awaiting_approval', 'rejected'])
      // 第二个也拒绝：事务内无 open wait/awaiting 操作 => checkpoint 变 reconcile
      store.decideWait(ACTOR, 'run_w4m', waits[1]!.id, { decisionId: 'dec_w4m_2', decidedAt: new Date().toISOString(), action: 'reject' })
      expect(store.getCheckpoint(ACTOR, 'run_w4m').phase).toBe('reconcile')
      await coordinator.resumeRun('run_w4m')
      const finalMulti = await submitted.completed
      expect(finalMulti).toMatchObject({ status: 'completed', answer: 'W4M-final' })
      expect(rec.calls).toEqual(['W4M', 'W4M'])
      expect(transport.count).toBe(0)
      const multiResults = store.listConversationEntriesForActor(ACTOR, 'conv_w4m', 0, 100).entries.filter((entry) => entry.kind === 'tool_result')
      expect(multiResults).toHaveLength(2)
      expect(multiResults.every((entry) => entry.status === 'rejected')).toBe(true)
      expect(terminalCount(store, 'run_w4m')).toBe(1)
      expect(ops.length).toBe(2)
    } finally {
      await coordinator.close()
      store.close()
    }

    // (b) 输入后转新审批：保持 wait，不派发整批；拒绝后收口
    const flowPath = tempDbPath('w4-flow')
    const flowWait = await produceWait(flowPath, 'conv_w4n', 'run_w4n', 'W4N', 'flow')
    const flowStore = openRuntimeStore(flowPath)
    try {
      const before = flowStore.getCheckpoint(ACTOR, 'run_w4n')
      expect(before.phase).toBe('wait')
      const now = new Date().toISOString()
      const nextWait = {
        id: 'wait_w4n_next',
        runId: 'run_w4n',
        operationId: flowWait.operationIds[0]!,
        kind: 'approval' as const,
        createdAt: now,
        expiresAt: new Date(Date.parse(now) + 300_000).toISOString(),
        summary: '确认设备流程',
        argsRedacted: { deviceId: 'dev-flow' },
        card: 'create' as const,
      }
      const submittedInput = flowStore.submitWaitInput(ACTOR, 'run_w4n', flowWait.waitIds[0]!, {
        inputVersion: 1,
        values: { deviceId: 'dev-flow' },
        submissionId: 'sub_w4n',
        submittedAt: now,
        operationStatus: 'awaiting_approval',
        needsApproval: true,
        missing: [],
        nextWait,
      })
      expect(submittedInput.replayed).toBe(false)
      expect(submittedInput.waitOpened).toMatchObject({ id: 'wait_w4n_next', kind: 'approval', status: 'open' })
      expect(flowStore.getCheckpoint(ACTOR, 'run_w4n').phase).toBe('wait')
      expect(flowStore.getCheckpoint(ACTOR, 'run_w4n').revision).toBeGreaterThan(before.revision)
      expect(flowStore.getOperation(ACTOR, 'run_w4n', flowWait.operationIds[0]!).status).toBe('awaiting_approval')
      flowStore.decideWait(ACTOR, 'run_w4n', 'wait_w4n_next', { decisionId: 'dec_w4n', decidedAt: now, action: 'reject' })
      expect(flowStore.getCheckpoint(ACTOR, 'run_w4n').phase).toBe('reconcile')
    } finally {
      flowStore.close()
    }
    const flowOutStore = openRuntimeStore(flowPath)
    const flowRec: ScenarioRecord = { calls: [], kinds: { W4N: 'flow' } }
    const flowTransport: TransportCount = { count: 0 }
    const flowCoord = makeCoordinator(flowOutStore, scenarioStream(flowRec), flowTransport)
    try {
      await flowCoord.recover()
      expect(await flowCoord.waitForRun('run_w4n')).toMatchObject({ status: 'completed', answer: 'W4N-final' })
      expect(flowTransport.count).toBe(0)
      const results = flowOutStore.listConversationEntriesForActor(ACTOR, 'conv_w4n', 0, 100).entries.filter((entry) => entry.kind === 'tool_result')
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ status: 'rejected', isError: true })
      expect(terminalCount(flowOutStore, 'run_w4n')).toBe(1)
    } finally {
      await flowCoord.close()
      flowOutStore.close()
    }

    // (c) repairReplayedWaitInput：awaiting_approval 且缺 open wait 时按候选重放补建一次
    const repairPath = tempDbPath('w4-repair')
    const repairWait = await produceWait(repairPath, 'conv_w4r', 'run_w4r', 'W4R', 'flow')
    const repairStore = openRuntimeStore(repairPath)
    try {
      const now = new Date().toISOString()
      repairStore.submitWaitInput(ACTOR, 'run_w4r', repairWait.waitIds[0]!, {
        inputVersion: 1,
        values: { deviceId: 'dev-repair' },
        submissionId: 'sub_w4r',
        submittedAt: now,
        operationStatus: 'awaiting_approval',
        needsApproval: true,
        missing: [],
      })
      const before = repairStore.getCheckpoint(ACTOR, 'run_w4r')
      expect(before.phase).toBe('wait')
      const eventsBefore = repairStore.readRunEvents(ACTOR, 'run_w4r', { limit: 500 }).events.length
      const opened = repairStore.repairReplayedWaitInput(ACTOR, 'run_w4r', repairWait.waitIds[0]!, {
        at: now,
        wait: {
          id: 'wait_w4r_repaired',
          runId: 'run_w4r',
          operationId: repairWait.operationIds[0]!,
          kind: 'approval',
          createdAt: now,
          expiresAt: new Date(Date.parse(now) + 300_000).toISOString(),
          summary: '补建审批',
          argsRedacted: { deviceId: 'dev-repair' },
          card: 'create',
        },
      })
      expect(opened.waitOpened).toMatchObject({ id: 'wait_w4r_repaired', status: 'open' })
      expect(opened.operation).toMatchObject({ waitId: 'wait_w4r_repaired', status: 'awaiting_approval' })
      expect(repairStore.getCheckpoint(ACTOR, 'run_w4r').phase).toBe('wait')
      expect(repairStore.getCheckpoint(ACTOR, 'run_w4r').revision).toBe(before.revision + 1)
      expect(repairStore.readRunEvents(ACTOR, 'run_w4r', { limit: 500 }).events.length).toBe(eventsBefore + 2)
      // 幂等：已存在 open wait 时不重复补建、不推进 revision/事件
      const revAfter = repairStore.getCheckpoint(ACTOR, 'run_w4r')
      const second = repairStore.repairReplayedWaitInput(ACTOR, 'run_w4r', repairWait.waitIds[0]!, {
        at: now,
        wait: {
          id: 'wait_w4r_duplicate',
          runId: 'run_w4r',
          operationId: repairWait.operationIds[0]!,
          kind: 'approval',
          createdAt: now,
          expiresAt: new Date(Date.parse(now) + 300_000).toISOString(),
          summary: '重复补建',
          argsRedacted: { deviceId: 'dev-repair' },
          card: 'create',
        },
      })
      expect(second.waitOpened).toBeUndefined()
      expect(repairStore.getCheckpoint(ACTOR, 'run_w4r')).toEqual(revAfter)
      expect(repairStore.listWaits(ACTOR, 'run_w4r').filter((wait) => wait.status === 'open')).toHaveLength(1)
    } finally {
      repairStore.close()
    }
  }, 30_000)

  it('W5: new-row same-key replays are read-only (no revision/event growth) while preserving first-write facts', async () => {
    const path = tempDbPath('w5')
    const { operationIds, waitIds } = await produceWait(path, 'conv_w5', 'run_w5', 'W5', 'input')
    const store = openRuntimeStore(path)
    try {
      const before = store.getCheckpoint(ACTOR, 'run_w5')
      expect(before.phase).toBe('wait')
      const first = store.submitWaitInput(ACTOR, 'run_w5', waitIds[0]!, {
        inputVersion: 1,
        values: { deviceId: 'dev-w5' },
        idempotencyKey: operationIds[0]!,
        submissionId: 'sub_w5',
        submittedAt: new Date().toISOString(),
        operationStatus: 'ready',
        needsApproval: false,
        missing: [],
      })
      expect(first.replayed).toBe(false)
      expect(first.events.length).toBeGreaterThan(0)
      const afterFirst = store.getCheckpoint(ACTOR, 'run_w5')
      expect(afterFirst.phase).toBe('reconcile')
      expect(afterFirst.revision).toBeGreaterThan(before.revision)
      const eventsAfterFirst = store.readRunEvents(ACTOR, 'run_w5', { limit: 500 }).events.length
      const replay = store.submitWaitInput(ACTOR, 'run_w5', waitIds[0]!, {
        inputVersion: 1,
        values: { deviceId: 'dev-w5' },
        idempotencyKey: operationIds[0]!,
        submissionId: 'sub_w5_replay_ignored',
        submittedAt: '2026-12-23T06:00:00.000Z',
        operationStatus: 'ready',
        needsApproval: false,
        missing: [],
      })
      expect(replay.replayed).toBe(true)
      expect(replay.events).toEqual([])
      expect(replay.submission.id).toBe(first.submission.id)
      expect(store.getCheckpoint(ACTOR, 'run_w5')).toEqual(afterFirst)
      expect(store.readRunEvents(ACTOR, 'run_w5', { limit: 500 }).events.length).toBe(eventsAfterFirst)
      expect(store.listWaits(ACTOR, 'run_w5').filter((wait) => wait.status === 'submitted')).toHaveLength(1)
    } finally {
      store.close()
    }
    // decide replays (approval)
    const approvalPath = tempDbPath('w5-approval')
    const approvalWait = await produceWait(approvalPath, 'conv_w5d', 'run_w5d', 'W5D', 'approval')
    const approvalStore = openRuntimeStore(approvalPath)
    try {
      const first = approvalStore.decideWait(ACTOR, 'run_w5d', approvalWait.waitIds[0]!, {
        decisionId: 'dec_w5d',
        decidedAt: new Date().toISOString(),
        action: 'reject',
      })
      expect(first.replayed).toBe(false)
      const afterFirst = approvalStore.getCheckpoint(ACTOR, 'run_w5d')
      const eventCount = approvalStore.readRunEvents(ACTOR, 'run_w5d', { limit: 500 }).events.length
      const replay = approvalStore.decideWait(ACTOR, 'run_w5d', approvalWait.waitIds[0]!, {
        decisionId: 'dec_w5d_other',
        decidedAt: '2026-12-23T06:00:00.000Z',
        action: 'reject',
      })
      expect(replay.replayed).toBe(true)
      expect(replay.events).toEqual([])
      expect(replay.decision.id).toBe('dec_w5d')
      expect(approvalStore.getCheckpoint(ACTOR, 'run_w5d')).toEqual(afterFirst)
      expect(approvalStore.readRunEvents(ACTOR, 'run_w5d', { limit: 500 }).events.length).toBe(eventCount)
      expect(() =>
        approvalStore.decideWait(ACTOR, 'run_w5d', approvalWait.waitIds[0]!, {
          decisionId: 'dec_w5d_opposite',
          decidedAt: '2026-12-23T06:00:00.000Z',
          action: 'approve',
        })
      ).toThrowError(/already decided/)
    } finally {
      approvalStore.close()
    }
  })

  it('W6: unknown operation outcome still blocks terminal completion and allows only OPERATION_OUTCOME_UNKNOWN failure', () => {
    const path = tempDbPath('w6')
    const store = openRuntimeStore(path)
    try {
      store.createConversation(ACTOR, { id: 'conv_w6', title: 'conv_w6', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_w6', conversationId: 'conv_w6', createdAt: T0 })
      store.appendSessionEntry(ACTOR, { id: 'entry_w6_user', conversationId: 'conv_w6', createdAt: T0, runId: 'run_w6', kind: 'user_input', text: 'W6 run' })
      store.updateRunStatus(ACTOR, 'run_w6', { status: 'running', at: T0 })
      store.createOperation(ACTOR, {
        id: 'op_w6',
        runId: 'run_w6',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'w6' },
        argsSummary: { q: 'w6' },
        createdAt: T1,
      })
      store.claimOperation(ACTOR, 'run_w6', 'op_w6', T1)
      store.settleOperation(ACTOR, 'run_w6', 'op_w6', {
        at: T2,
        outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
      })
      expect(store.getCheckpoint(ACTOR, 'run_w6').phase).toBe('reconcile')
      expect(() => store.updateRunStatus(ACTOR, 'run_w6', { status: 'completed', at: T2, answer: 'nope' })).toThrowError(/unsolved unknown|unknown operation/i)
      expect(() =>
        store.updateRunStatus(ACTOR, 'run_w6', { status: 'failed', at: T2, failure: { code: 'INTERNAL', message: 'bad', retryable: false } })
      ).toThrowError(/unknown operation/i)
      const failed = store.updateRunStatus(ACTOR, 'run_w6', {
        status: 'failed',
        at: T2,
        failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'unresolved unknown operation outcome blocks completion', retryable: false },
      }).run
      expect(failed).toMatchObject({ status: 'failed', failure: { code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false } })
      expect(store.getCheckpoint(ACTOR, 'run_w6').phase).toBe('terminal')
    } finally {
      store.close()
    }
    // 同事务：resolveUnknownOperation 按事务后事实推进检查点（evidence-backed succeeded）
    const resolvePath = tempDbPath('w6-resolve')
    const resolveStore = openRuntimeStore(resolvePath)
    try {
      resolveStore.createConversation(ACTOR, { id: 'conv_w6r', title: 'conv_w6r', createdAt: T0 })
      resolveStore.createRun(ACTOR, { id: 'run_w6r', conversationId: 'conv_w6r', createdAt: T0 })
      resolveStore.appendSessionEntry(ACTOR, {
        id: 'entry_w6r_user',
        conversationId: 'conv_w6r',
        createdAt: T0,
        runId: 'run_w6r',
        kind: 'user_input',
        text: 'W6R run',
      })
      resolveStore.updateRunStatus(ACTOR, 'run_w6r', { status: 'running', at: T0 })
      resolveStore.createOperation(ACTOR, {
        id: 'op_w6r',
        runId: 'run_w6r',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'w6r' },
        argsSummary: { q: 'w6r' },
        createdAt: T1,
      })
      resolveStore.claimOperation(ACTOR, 'run_w6r', 'op_w6r', T1)
      resolveStore.settleOperation(ACTOR, 'run_w6r', 'op_w6r', {
        at: T2,
        outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
      })
      resolveStore.recordToolEvidence(ACTOR, {
        id: 'ev_w6r',
        runId: 'run_w6r',
        operationId: 'op_w6r',
        inputVersion: 1,
        kind: 'recovery',
        ok: true,
        outbound: true,
        summary: 'resolved',
        createdAt: '2026-12-23T05:00:03.000Z',
      })
      const before = resolveStore.getCheckpoint(ACTOR, 'run_w6r')
      const resolved = resolveStore.resolveUnknownOperation(ACTOR, 'run_w6r', 'op_w6r', {
        at: '2026-12-23T05:00:03.000Z',
        outcome: { kind: 'succeeded', outbound: true },
        evidenceId: 'ev_w6r',
      })
      expect(resolved.operation).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
      const after = resolveStore.getCheckpoint(ACTOR, 'run_w6r')
      expect(after.phase).toBe('reconcile')
      expect(after.revision).toBe(before.revision + 1)
      expect(resolveStore.updateRunStatus(ACTOR, 'run_w6r', { status: 'completed', at: '2026-12-23T05:00:04.000Z', answer: 'W6R-final' }).run).toMatchObject({
        status: 'completed',
        answer: 'W6R-final',
      })
      expect(resolveStore.getCheckpoint(ACTOR, 'run_w6r').phase).toBe('terminal')
    } finally {
      resolveStore.close()
    }
  })

  it('L1: legacy NULL-phase wait rejects online decide/submit/cancel/expire with zero writes; replays stay read-only', async () => {
    const path = tempDbPath('l1')
    const guardWait = await produceWait(path, 'conv_l1g', 'run_l1g', 'L1G', 'approval')
    // 单独会话中的输入等待（供 submitInput 守卫）
    const inputWait = await produceWait(path, 'conv_l1i', 'run_l1i', 'L1I', 'input')
    // 已决定/已取消重放
    const decidedWait = await produceWait(path, 'conv_l1d', 'run_l1d', 'L1D', 'approval')
    await produceWait(path, 'conv_l1c', 'run_l1c', 'L1C', 'approval')
    for (const runId of ['run_l1g', 'run_l1i']) downgradeRun(path, runId)
    const seed = openRuntimeStore(path)
    try {
      seed.decideWait(ACTOR, 'run_l1d', decidedWait.waitIds[0]!, { decisionId: 'dec_l1d', decidedAt: new Date().toISOString(), action: 'reject' })
      seed.requestCancel(ACTOR, 'run_l1c', new Date().toISOString())
    } finally {
      seed.close()
    }
    // 决定/取消提交也属于旧行，需重新降级以模拟全程旧生命周期
    for (const runId of ['run_l1d', 'run_l1c']) downgradeRun(path, runId)
    const before = snapshotAll(path)
    const spy: SpyCalls = { resume: [], recover: 0, submit: 0, submitIdempotent: 0 }
    const store = openRuntimeStore(path)
    const waitService = new WaitService({ store, registry: registry(), coordinator: spyCoordinator(spy), now: () => new Date().toISOString() })
    try {
      // 在线决定/提交/取消：现有 store 码映射到 409 run_finished
      await expect(waitService.decide(IDENTITY, 'run_l1g', guardWait.waitIds[0]!, { decision: 'reject' })).rejects.toMatchObject({
        code: 'run_finished',
        status: 409,
      })
      await expect(
        waitService.submitInput(IDENTITY, 'run_l1i', inputWait.waitIds[0]!, { inputVersion: 1, values: { deviceId: 'dev-l1' } })
      ).rejects.toMatchObject({ code: 'run_finished', status: 409 })
      await expect(waitService.cancel(IDENTITY, 'run_l1g')).rejects.toMatchObject({ code: 'run_finished', status: 409 })
      // 到期清扫：closeWait 抛 wait_not_open 被现有 catch 跳过，不计入过期
      const legacyWait = store.getWait(ACTOR, 'run_l1g', guardWait.waitIds[0]!)
      const afterExpiry = new Date(Date.parse(legacyWait.expiresAt) + 1000).toISOString()
      expect(await waitService.sweepExpired(afterExpiry)).toBe(0)
      expect(() => store.closeWait(ACTOR, 'run_l1g', guardWait.waitIds[0]!, { status: 'expired', at: afterExpiry })).toThrowError(
        expect.objectContaining({ code: 'wait_not_open' })
      )
      // 同键只读 replay
      const decidedReplay = await waitService.decide(IDENTITY, 'run_l1d', decidedWait.waitIds[0]!, { decision: 'reject' })
      expect(decidedReplay.status).toBe(200)
      const cancelReplay = await waitService.cancel(IDENTITY, 'run_l1c')
      expect(cancelReplay.status).toBe(202)
      expect(cancelReplay.body.runId).toBe('run_l1c')
      // 旧行仍活跃（A04-5 切换门槛）：phase NULL 且 Run 非终态
      const legacyActive = store.listCheckpointRuns().filter((row) => row.phase === null && ['queued', 'running', 'waiting'].includes(row.status))
      expect(legacyActive.length).toBeGreaterThanOrEqual(4)
      expect(spy).toEqual({ resume: [], recover: 0, submit: 0, submitIdempotent: 0 })
      expect(store.getCheckpoint(ACTOR, 'run_l1g')).toEqual({ phase: null, revision: 0 })
      expect(store.listWaits(ACTOR, 'run_l1g')[0]!.status).toBe('open')
      expect(store.getOperation(ACTOR, 'run_l1i', inputWait.operationIds[0]!).status).toBe('awaiting_input')
    } finally {
      store.close()
    }
    expect(snapshotAll(path)).toBe(before)
  }, 30_000)

  it('L2: legacy replay with co-located legacy dispatching + new pending run keeps full DB snapshot and calls zero coordinators; new-row replay still wakes', async () => {
    const path = tempDbPath('l2')
    // 旧行 submit replay 场景：input 已提交并记录 idempotency key
    const legacyInput = await produceWait(path, 'conv_l2_old', 'run_l2_old', 'L2O', 'input')
    const seed = openRuntimeStore(path)
    try {
      seed.submitWaitInput(ACTOR, 'run_l2_old', legacyInput.waitIds[0]!, {
        inputVersion: 1,
        values: { deviceId: 'dev-l2-old' },
        idempotencyKey: legacyInput.operationIds[0]!,
        submissionId: 'sub_l2_old',
        submittedAt: new Date().toISOString(),
        operationStatus: 'ready',
        needsApproval: false,
        missing: [],
      })
      // 同库旧 dispatching（有唯一 recovery 证据，等待本地对账）
      seed.createConversation(ACTOR, { id: 'conv_l2_disp', title: 'conv_l2_disp', createdAt: T0 })
      seed.createRun(ACTOR, { id: 'run_l2_disp', conversationId: 'conv_l2_disp', createdAt: T0 })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_l2_disp_user',
        conversationId: 'conv_l2_disp',
        createdAt: T0,
        runId: 'run_l2_disp',
        kind: 'user_input',
        text: 'L2D run',
      })
      seed.updateRunStatus(ACTOR, 'run_l2_disp', { status: 'running', at: T0 })
      seed.createOperation(ACTOR, {
        id: 'op_l2_disp',
        runId: 'run_l2_disp',
        toolCallId: 'call_l2_disp',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'l2' },
        argsSummary: { q: 'l2' },
        createdAt: T1,
      })
      seed.applyToolBatch(ACTOR, 'run_l2_disp', {
        entries: [
          {
            draft: {
              id: 'entry_l2_disp_asst',
              conversationId: 'conv_l2_disp',
              createdAt: T1,
              runId: 'run_l2_disp',
              kind: 'assistant_message',
              text: '',
              toolCalls: [
                { operationId: 'op_l2_disp', toolCallId: 'call_l2_disp', toolName: 'alarm.query', toolKind: 'business.query', arguments: { q: 'l2' } },
              ],
            },
          },
        ],
      })
      seed.claimOperation(ACTOR, 'run_l2_disp', 'op_l2_disp', T1)
      seed.recordToolEvidence(ACTOR, {
        id: 'ev_l2_disp',
        runId: 'run_l2_disp',
        operationId: 'op_l2_disp',
        inputVersion: 1,
        kind: 'recovery',
        ok: true,
        outbound: true,
        summary: 'l2-evidence',
        createdAt: T2,
      })
      // 另一新生命周期待恢复 Run（phase 非 NULL）
      seed.createConversation(ACTOR, { id: 'conv_l2_new', title: 'conv_l2_new', createdAt: T0 })
      seed.createRun(ACTOR, { id: 'run_l2_new', conversationId: 'conv_l2_new', createdAt: T0 })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_l2_new_user',
        conversationId: 'conv_l2_new',
        createdAt: T0,
        runId: 'run_l2_new',
        kind: 'user_input',
        text: 'L2N run',
      })
      seed.updateRunStatus(ACTOR, 'run_l2_new', { status: 'running', at: T0 })
    } finally {
      seed.close()
    }
    downgradeRun(path, 'run_l2_old')
    downgradeRun(path, 'run_l2_disp')

    const before = snapshotAll(path)
    const spy: SpyCalls = { resume: [], recover: 0, submit: 0, submitIdempotent: 0 }
    const store = openRuntimeStore(path)
    const waitService = new WaitService({ store, registry: registry(), coordinator: spyCoordinator(spy), now: () => new Date().toISOString() })
    try {
      const replay = await waitService.submitInput(
        IDENTITY,
        'run_l2_old',
        legacyInput.waitIds[0]!,
        {
          inputVersion: 1,
          values: { deviceId: 'dev-l2-old' },
        },
        legacyInput.operationIds[0]!
      )
      expect(replay.status).toBe(200)
      expect(replay.submission.id).toBe('sub_l2_old')
      expect(spy).toEqual({ resume: [], recover: 0, submit: 0, submitIdempotent: 0 })
      expect(store.getCheckpoint(ACTOR, 'run_l2_new').phase).toBe('reconcile')
      expect(store.getOperation(ACTOR, 'run_l2_disp', 'op_l2_disp').status).toBe('dispatching')
    } finally {
      store.close()
    }
    // 整库快照不变：无写入（含新待恢复 Run 未被驱动、旧 dispatching 未结算）
    expect(snapshotAll(path)).toBe(before)
    // 对照：新行 replay 仍保留原唤醒行为（resumeRun 被调用，repair/afterReplay 路径有效）
    const newPath = tempDbPath('l2-new')
    const newWait = await produceWait(newPath, 'conv_l2_n', 'run_l2_n', 'L2N', 'input')
    const newStore = openRuntimeStore(newPath)
    try {
      newStore.submitWaitInput(ACTOR, 'run_l2_n', newWait.waitIds[0]!, {
        inputVersion: 1,
        values: { deviceId: 'dev-l2-n' },
        idempotencyKey: newWait.operationIds[0]!,
        submissionId: 'sub_l2_n',
        submittedAt: new Date().toISOString(),
        operationStatus: 'ready',
        needsApproval: false,
        missing: [],
      })
      const newSpy: SpyCalls = { resume: [], recover: 0, submit: 0, submitIdempotent: 0 }
      const newWaitService = new WaitService({
        store: newStore,
        registry: registry(),
        coordinator: spyCoordinator(newSpy),
        now: () => new Date().toISOString(),
      })
      const replay = await newWaitService.submitInput(
        IDENTITY,
        'run_l2_n',
        newWait.waitIds[0]!,
        {
          inputVersion: 1,
          values: { deviceId: 'dev-l2-n' },
        },
        newWait.operationIds[0]!
      )
      expect(replay.status).toBe(200)
      expect(newSpy.resume).toEqual(['run_l2_n'])
    } finally {
      newStore.close()
    }
  }, 30_000)

  it('L3: legacy local reconciliation only settles evidence-backed dispatching; unknown/window2/active rows stay frozen and legacy active blocks remain', async () => {
    const path = tempDbPath('l3')
    // 旧 dispatching（有证据）与无证据、旧 unknown、旧 window2（running + 最终 assistant、无终态）
    const seed = openRuntimeStore(path)
    try {
      const makeBase = (runId: string, convId: string, withFinalAssistant = false): void => {
        seed.createConversation(ACTOR, { id: convId, title: convId, createdAt: T0 })
        seed.createRun(ACTOR, { id: runId, conversationId: convId, createdAt: T0 })
        seed.appendSessionEntry(ACTOR, { id: `entry_user_${runId}`, conversationId: convId, createdAt: T0, runId, kind: 'user_input', text: `${runId} run` })
        if (withFinalAssistant) {
          seed.appendSessionEntry(ACTOR, {
            id: `entry_final_${runId}`,
            conversationId: convId,
            createdAt: T1,
            runId,
            kind: 'assistant_message',
            text: 'legacy final answer before crash',
            toolCalls: [],
          })
        }
        seed.updateRunStatus(ACTOR, runId, { status: 'running', at: T0 })
      }
      const makeDispatching = (runId: string, convId: string): void => {
        makeBase(runId, convId)
        seed.createOperation(ACTOR, {
          id: `op_${runId}`,
          runId,
          toolCallId: `call_${runId}`,
          toolName: 'alarm.query',
          toolKind: 'business.query',
          riskLevel: 'R0',
          status: 'ready',
          argsRaw: { q: runId },
          argsSummary: { q: runId },
          createdAt: T1,
        })
        seed.applyToolBatch(ACTOR, runId, {
          entries: [
            {
              draft: {
                id: `entry_asst_${runId}`,
                conversationId: convId,
                createdAt: T1,
                runId,
                kind: 'assistant_message',
                text: '',
                toolCalls: [
                  { operationId: `op_${runId}`, toolCallId: `call_${runId}`, toolName: 'alarm.query', toolKind: 'business.query', arguments: { q: runId } },
                ],
              },
            },
          ],
        })
        seed.claimOperation(ACTOR, runId, `op_${runId}`, T1)
      }
      makeDispatching('run_l3_ev', 'conv_l3_ev')
      seed.recordToolEvidence(ACTOR, {
        id: 'ev_l3_ev',
        runId: 'run_l3_ev',
        operationId: 'op_run_l3_ev',
        inputVersion: 1,
        kind: 'recovery',
        ok: true,
        outbound: true,
        summary: 'l3-evidence',
        createdAt: T2,
      })
      makeDispatching('run_l3_noev', 'conv_l3_noev')
      makeDispatching('run_l3_unknown', 'conv_l3_unknown')
      seed.settleOperation(ACTOR, 'run_l3_unknown', 'op_run_l3_unknown', {
        at: T2,
        outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
      })
      // 添加旧 unknown 的审计/证据事实，必须只读保留
      seed.appendAudit(ACTOR, {
        id: 'audit_l3_unknown',
        runId: 'run_l3_unknown',
        operationId: 'op_run_l3_unknown',
        inputVersion: 1,
        attempt: 1,
        actorName: 'A04',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        outbound: true,
        ok: false,
        code: 'INTERNAL',
        reason: 'legacy audit kept',
        inputHash: 'legacy-input-hash',
        elapsedMs: 0,
        capset: 'legacy',
        capsetVersion: '1',
        createdAt: T2,
        at: T2,
      })
      seed.recordToolEvidence(ACTOR, {
        id: 'ev_l3_unknown',
        runId: 'run_l3_unknown',
        operationId: 'op_run_l3_unknown',
        inputVersion: 1,
        kind: 'result',
        ok: false,
        outbound: true,
        summary: 'legacy unknown evidence',
        createdAt: T2,
      })
      makeBase('run_l3_window2', 'conv_l3_window2', true)
      // 旧 ready op（无等待）：不可被领取或派发
      makeBase('run_l3_ready', 'conv_l3_ready')
      seed.createOperation(ACTOR, {
        id: 'op_run_l3_ready',
        runId: 'run_l3_ready',
        toolCallId: 'call_ready',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'ready' },
        argsSummary: { q: 'ready' },
        createdAt: T1,
      })
    } finally {
      seed.close()
    }
    for (const runId of ['run_l3_ev', 'run_l3_noev', 'run_l3_unknown', 'run_l3_window2', 'run_l3_ready']) downgradeRun(path, runId)
    const beforeSnapshot = JSON.parse(snapshotAll(path)) as Record<string, Array<Record<string, unknown>>>
    const beforeRuns = Object.fromEntries(
      ['run_l3_ev', 'run_l3_noev', 'run_l3_unknown', 'run_l3_window2', 'run_l3_ready'].map((runId) => [runId, rawRun(path, runId)])
    )
    const beforeEvents = beforeSnapshot.runtime_events!.length
    const beforeEntries = beforeSnapshot.runtime_session_entries!.length
    const store = openRuntimeStore(path)
    const rec: ScenarioRecord = { calls: [], kinds: { L3N: 'text' } }
    const transport: TransportCount = { count: 0 }
    const coordinator = makeCoordinator(store, scenarioStream(rec), transport)
    try {
      const evUpdatesBefore = store.readRunEvents(ACTOR, 'run_l3_ev', { limit: 200 }).events.filter((event) => event.type === 'operation.updated').length
      await coordinator.recover()
      await new Promise((resolve) => setTimeout(resolve, 80))
      // 证据 branch：仅改为 succeeded(outbound:true) + 同事务 operation.updated
      const settled = store.getOperation(ACTOR, 'run_l3_ev', 'op_run_l3_ev')
      expect(settled).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true, result: { summary: 'l3-evidence' } } })
      const afterEvRun = rawRun(path, 'run_l3_ev')
      expect({ ...afterEvRun, last_event_seq: beforeRuns['run_l3_ev']!.last_event_seq }).toEqual(beforeRuns['run_l3_ev'])
      expect(Number(afterEvRun.last_event_seq)).toBe(Number(beforeRuns['run_l3_ev']!.last_event_seq) + 1)
      // 无证据 branch：unknown(outbound:true, recovery_unconfirmed) 本地结算，Run 保持原状非终态
      expect(store.getOperation(ACTOR, 'run_l3_noev', 'op_run_l3_noev')).toMatchObject({
        status: 'unknown',
        outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
      })
      // 旧 unknown 操作/证据/审计只读保留
      expect(store.getOperation(ACTOR, 'run_l3_unknown', 'op_run_l3_unknown')).toMatchObject({
        status: 'unknown',
        outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
      })
      const afterSnapshot = JSON.parse(snapshotAll(path)) as Record<string, Array<Record<string, unknown>>>
      expect(afterSnapshot.runtime_tool_evidence!.find((row) => row.id === 'ev_l3_unknown')).toEqual(
        beforeSnapshot.runtime_tool_evidence!.find((row) => row.id === 'ev_l3_unknown')
      )
      expect(afterSnapshot.runtime_audit_log!.find((row) => row.id === 'audit_l3_unknown')).toEqual(
        beforeSnapshot.runtime_audit_log!.find((row) => row.id === 'audit_l3_unknown')
      )
      // 旧 unknown/window2/ready 的 Run 行不得新增列变化（除 last_event_seq 外完全不变）
      for (const runId of ['run_l3_unknown', 'run_l3_window2', 'run_l3_ready']) {
        expect(rawRun(path, runId)).toEqual(beforeRuns[runId])
      }
      // window2：不补 tool_result/answer/run.finished；ready 不领取；零模型/零业务出站
      const window2Entries = store.listConversationEntriesForActor(ACTOR, 'conv_l3_window2', 0, 100).entries
      expect(window2Entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
      expect(store.getRun(ACTOR, 'run_l3_window2').status).toBe('running')
      expect(store.getRun(ACTOR, 'run_l3_window2').answer).toBeUndefined()
      expect(store.getOperation(ACTOR, 'run_l3_ready', 'op_run_l3_ready').status).toBe('ready')
      expect(rec.calls).toEqual([])
      expect(transport.count).toBe(0)
      // 仅新增两条 operation.updated（ev/noev），无 run.finished/tool_result/其它写入
      const afterSnapshotFinal = JSON.parse(snapshotAll(path)) as Record<string, Array<Record<string, unknown>>>
      expect(afterSnapshotFinal.runtime_events!.length).toBe(beforeEvents + 2)
      expect(afterSnapshotFinal.runtime_session_entries!.length).toBe(beforeEntries)
      expect(store.readRunEvents(ACTOR, 'run_l3_ev', { limit: 200 }).events.filter((event) => event.type === 'operation.updated')).toHaveLength(
        evUpdatesBefore + 1
      )
      expect(store.readRunEvents(ACTOR, 'run_l3_ev', { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(0)
      // 重复恢复幂等：不再写
      const snapshotAfterFirst = snapshotAll(path)
      await coordinator.recover()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(snapshotAll(path)).toBe(snapshotAfterFirst)
      // 旧活跃遗留仍阻塞 A04-5 门槛
      const legacyActive = store.listCheckpointRuns().filter((row) => row.phase === null && ['queued', 'running', 'waiting'].includes(row.status))
      expect(legacyActive.map((row) => row.runId).sort()).toEqual(['run_l3_ev', 'run_l3_noev', 'run_l3_ready', 'run_l3_unknown', 'run_l3_window2'])
      // 旧 unknown 走 resolveUnknownOperation 在线写入被拒绝
      expect(() =>
        store.resolveUnknownOperation(ACTOR, 'run_l3_unknown', 'op_run_l3_unknown', {
          at: T_FUTURE,
          outcome: { kind: 'succeeded', outbound: true, result: { summary: 'nope' } },
          evidenceId: 'ev_l3_unknown',
        })
      ).toThrowError(expect.objectContaining({ code: 'run_finished' }))
    } finally {
      await coordinator.close()
      store.close()
    }
  }, 30_000)
})
