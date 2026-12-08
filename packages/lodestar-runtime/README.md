# @eosway/lodestar-runtime

有状态执行引擎：任务生命周期、工具总线、模型调用、持久化衔接、审批节点驱动与失败恢复。

## 确认闸门（`ConfirmationGate`）

需要确认的工具（`confirmation.required: true`）在没有随调令牌时，runtime 会把这次调用的要素交给 `ConfirmationGate.request()`，等一个 `ConfirmationReply`。

**实现方的义务：必须在 `expiresAt` 之前 resolve，或响应 `input.signal`。** 两条至少做到一条，这不是建议——`expiresAt` 与 `signal` 一起构成「这次等待有边界」的契约：

- `input.expiresAt`：ISO 时刻，由 manifest 的 `confirmation.ttlSeconds` 推来；资产不写时取运行期默认 120 秒（`DEFAULT_CONFIRMATION_WAIT_MS`；服务端用的是同一个常量）。它是给界面倒计时的提示，也是 runtime 兜底的锚。
- `input.signal`：与本次调用同源的 `AbortSignal`。调用被取消时必须尽快答复（通常直接返回 `{ kind: 'cancelled' }`），不要继续挂着一个不会有人回答的等待。

runtime 侧还有一层兜底：`signal` 中止按 `cancelled` 收口、到 `expiresAt` 按 `expired` 收口，所以一个不理 signal、也不按时答复的实现**不会**让 run 永久挂住。但兜底是防线不是许可——靠它收口意味着界面上那张确认卡永远没人来关。

gate 抛错时，这次调用按 `INTERNAL` / `CONFIRMATION_GATE_FAILED` 失败，工具结果里只带固定短码 `GATE_FAILED`：内部串（例如数据库锁信息）会流进事件、审计与模型上下文，所以它不进结果，由实现方自己记到服务端日志。

## 写类禁止并行（决策 52）

同一 run 内已有未结算的写调用时，新的写调用直接失败：`PRECONDITION_FAILED` / `WRITE_IN_FLIGHT`，`details` 带 `holderTool`、`holderStepIndex` 与一句 `hint`。读类不受影响，并行读是常态。

- **被拒的调用照样吃预算。** `maxToolCalls` 计的是「发起次数」而不是「执行次数」：一次 8 笔的扇出里 7 笔被写槽拒掉，第 9 笔仍会拿到 `STEP_LIMIT`。这是刻意的——预算是防模型无节制地发起，如果被拒的不计数，它就能用拒绝换免费的重试。被拒的步号不会被回退或复用。
- **槽位以 ctx 对象身份记账**：同一个 run 的所有调用必须传同一个 `RuntimeContext`。`{ ...ctx }` 会得到另一把锁，并行写检查静默失效。
- 占槽发生在授权、组合、入参校验**之后**、确认闸门**之前**：被授权或入参挡下的写不占槽，被拒的写也不该先去排一张确认卡。

## `endpointLabel` / `bindingLabel` 是诊断文案

这两个函数产出的是**给人看的一致写法**（装载错误与启动日志共用同一份），不是对外契约的一部分：换一种写法（比如把 `→` 改成 `->`）不算破坏性变更。

它们从包根导出，是因为服务端（`apps/server`）是仓内消费者、需要与 runtime 用同一条字面量；不是因为它们值得被外部依赖。外部代码请自己拼文案，不要解析这两个函数的输出。
