# @eosway/lodestar-runtime

有状态执行引擎：任务生命周期、工具总线、模型调用、持久化衔接、审批节点驱动与失败恢复。

## 确认：挂起接缝（`ApprovalRequester`）

runtime **不再等人**。需要确认的工具（`confirmation.required: true`）在没有随调令牌时分两条路：

- 宿主给了 `RuntimeContext.approvalRequester`：把这次调用的要素交给 `ApprovalRequester.request()`（`ApprovalDraft`：调用 id、工具、风险等级、入参 JSON、入参摘要、`expiresAt`），然后**结束本轮**。这次调用不记 `function_call_output`、不出 `tool.end`——它压根没执行。宿主在 `request` 里落一条 `approval_status='pending'` 的 `function_call` 条目并 abort 本轮，人在下一轮批准后另起一轮、带着令牌重放同一次调用。
- 没给接缝：立刻失败 `CONFIRMATION_REQUIRED`，不许多问一句。

有令牌时只做验签：缺密钥按 `CONFIRMATION_INVALID` / `CONFIRMATION_SECRET_MISSING` 收口（空串与纯空白算未配置），验签不过按 `CONFIRMATION_INVALID` / `CONFIRMATION_TOKEN_<REASON>`，过期按 `CONFIRMATION_EXPIRED` / `CONFIRMATION_TOKEN_EXPIRED`（`details` 带 `exp`）。`waitMs` 这个字段还在契约里，但它现在是恒 0 的——等待那一段已经不在这层了。

`ApprovalDraft.expiresAt` 由 manifest 的 `confirmation.ttlSeconds` 推出，不写时取 120 秒（`DEFAULT_APPROVAL_TTL_MS`，runtime 内部常量）。

## 写类禁止并行（决策 52）

同一 run 内已有未结算的写调用时，新的写调用直接失败：`PRECONDITION_FAILED` / `WRITE_IN_FLIGHT`，`details` 带 `holderTool`、`holderStepIndex` 与一句 `hint`。读类不受影响，并行读是常态。

- **被拒的调用照样吃预算。** `maxToolCalls` 计的是「发起次数」而不是「执行次数」：一次 8 笔的扇出里 7 笔被写槽拒掉，第 9 笔仍会拿到 `STEP_LIMIT`。这是刻意的——预算是防模型无节制地发起，如果被拒的不计数，它就能用拒绝换免费的重试。被拒的步号不会被回退或复用。
- **槽位以 ctx 对象身份记账**：同一个 run 的所有调用必须传同一个 `RuntimeContext`。`{ ...ctx }` 会得到另一把锁，并行写检查静默失效。
- 占槽发生在授权、组合、入参校验**之后**、确认闸门**之前**：被授权或入参挡下的写不占槽，被拒的写也不该先去排一张确认卡。

## `endpointLabel` / `bindingLabel` 是诊断文案

这两个函数产出的是**给人看的一致写法**（装载错误与启动日志共用同一份），不是对外契约的一部分：换一种写法（比如把 `→` 改成 `->`）不算破坏性变更。

它们从包根导出，是因为服务端（`apps/server`）是仓内消费者、需要与 runtime 用同一条字面量；不是因为它们值得被外部依赖。外部代码请自己拼文案，不要解析这两个函数的输出。

## Capset ownership migration (P02-50 Capset A1)

Capset authoring definitions, compilation/validation, labels/dataScope, registry and the disk loader no longer belong to this package:

- Use `@eosway/lodestar-capset` for `CapsetLoadError`, `ToolRegistry`, `ToolRegistryView`, `RegisteredTool`, `bindingLabel`, `endpointLabel`, `compileCapset`, `compileIndex`, `dataScopeReport`, `validateManifest` and the compilation/validation types.
- Use `@eosway/lodestar-capset/node` for `loadCapset` / `LoadCapsetOptions`; `@eosway/lodestar-runtime/node` and its exports are removed without a compatibility alias.
- `RuntimeContext.registry` is narrowed to `ToolRegistryView` (read-only `get`/`has`/`names`/`values`/`manifests`); registration stays in the Capset compilation/assembly phase.
- The shared pure path rules (`PLACEHOLDER`, `PathParamMissError`, `placeholdersOf`, `fillPath`) now live in `@eosway/lodestar-core`; this package still re-exports the same four execution APIs from its root, preserving existing runtime callers.
- `bindingRevision` computation stays in the server assembly with byte-identical output. Existing runtime execution/audit/proof/SSE/HTTP behaviour and the 15 governance routes (N1–N15) are unchanged.
- See this package's CHANGELOG for the full breaking migration table; old runtime Capset imports are not forwarded.
