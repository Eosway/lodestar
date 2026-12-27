/**
 * D2 薄适配层：唯一允许接触产品的 tools/eval 模块。
 * 只经公开入口：server 仅 testing 子路径（startInProcessRuntime），runtime 仅公开 root，capset 仅公开 root/node，
 * 不读取 server src、不相对 import dist、不调用 compose/openRuntimeStore 私有注入面。
 */
import { createFetchTransport } from '@eosway/lodestar-runtime'
import { loadCapset } from '@eosway/lodestar-capset/node'
import { startInProcessRuntime } from '@eosway/lodestar-server/testing'

/** 启动真实 in-process server；返回 D2 冻结窄 handle（baseUrl/port/dispatchingOperations/close）。 */
export async function startEvalRuntime(options) {
  return startInProcessRuntime(options)
}

/** 经 runtime 公开入口创建出站 fetch transport。 */
export function createEvalFetchTransport(options) {
  return createFetchTransport(options)
}

/** 经 capset/node 公开入口加载夹具 capset（schema 由 runtime harness 读 dist JSON 提供）。 */
export async function loadEvalCapset(options) {
  return loadCapset(options)
}
