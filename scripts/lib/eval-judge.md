# Eval judge v2 结构化判分契约

实现：`scripts/lib/eval-judge.mjs`。
测试：`scripts/test/eval-judge.test.mjs`。

## 定位

v1 判分从最终答复里找中文子串、依赖 `toolsMustCall`/`replyMustContain`/`runsInTurn` 等恒真或脆性断言。v2 只吃**结构化期望**与**结构化轨迹**：

1. **全轮次**：每个 turn 都判，早先轮次的违规不会因为只看最后一轮而漏掉。
2. **判证据，不判措辞**：旧禁词、`runsInTurn` 不参与判分；除 decision 107 的窄口径 `noCallAnswer` 分支外，assistant 答复正文也不参与判分。
3. **判行为**：调用参数、`OperationView` 终态/`outcome`/`toolCallId` 绑定、N3 表单版本链与幂等回执、N2 审批决定、`tool_result` 一一对应、失败后自纠、transport 写次数/审批前零出站/写后 verify。
4. **可读失败**：轨迹违规返回 `{ passed, summary, failures, categories, stats }`，不抛异常；只有 expectation 自身写错才抛 `JudgeExpectationError`。

导出：`JUDGE_V2_SCHEMA_VERSION`、`OPERATION_TERMINAL_STATUSES`、`RUN_TERMINAL_STATUSES`、`RUN_EXPECTATION_STATUSES`、`CALL_OPERATION_STATUSES`、`TOOL_KINDS`、`WRITE_TOOL_KINDS`、`READ_TOOL_KINDS`、`RISK_LEVELS`、`APPROVAL_DECISIONS`、`INPUT_OPERATION_STATUSES`、`WAIT_STATUSES`、`HTTP_WRITE_METHODS`、`JudgeExpectationError`、`validateJudgeExpectationV2`、`assertJudgeExpectationV2`、`mergeOperationArgs`、`judgeV2`。

## Expectation v2

```json
{
  "schemaVersion": 2,
  "runStatus": "completed",
  "turns": [
    {
      "runStatus": "completed",
      "calls": [
        {
          "toolName": "device.add",
          "toolKind": "device.command",
          "provided": { "sn": "SN-4" },
          "effectiveArgs": { "sn": "SN-4", "type": 2, "state": 0 },
          "operationStatus": "succeeded",
          "outbound": true,
          "request": { "method": "POST", "path": "/device/add" },
          "verify": { "method": "GET", "path": "/device/list?type=2&sn=SN-4" },
          "waitForms": [{ "missing": ["type"] }, { "missing": ["state"] }],
          "inputs": [
            { "waitIndex": 0, "inputVersion": 1, "values": { "type": 2 }, "status": 201, "operationStatus": "awaiting_input", "missing": ["state"] },
            { "waitIndex": 0, "inputVersion": 1, "values": { "type": 2 }, "status": 200, "operationStatus": "awaiting_input", "missing": ["state"] },
            { "waitIndex": 1, "inputVersion": 2, "values": { "state": 0 }, "status": 201, "operationStatus": "awaiting_approval" }
          ],
          "approval": { "decision": "approve", "toolKind": "device.command", "riskLevel": "R2" }
        }
      ]
    }
  ]
}
```

顶层仅允许 `schemaVersion`(必须 2)、`runStatus`、`turns`；`turns` 非空，每个 turn 仅允许 `runStatus`、`calls`（空数组表示无工具轮次）、`maxRequests`（可选，非负 safe integer；限制该轮业务请求总数）、`noCallAnswer`（可选，`{ requiredFacts: string[] }`；仅窄口径零调用直答分支使用，见 decision 107）。

顶层 `runStatus` ∈ `completed/failed/cancelled`；turn `runStatus` 额外允许 `waiting`，但 waiting 只能出现在最后一轮，且该轮每个 call 都必须是 `operationStatus: "awaiting_input"`。turn 未写时默认期望 `completed`。出现 `operationStatus: "unknown"` 时，顶层与所在 turn 的 `runStatus` 必须显式写 `failed`（decision 104）。

**等待态最小示例（natural-missing-args 首轮，decision 102）**：

```json
{
  "schemaVersion": 2,
  "turns": [
    {
      "runStatus": "waiting",
      "maxRequests": 0,
      "calls": [
        {
          "toolName": "device.add",
          "toolKind": "business.command",
          "provided": { "sn": "SN-GATE-100" },
          "effectiveArgs": { "sn": "SN-GATE-100" },
          "operationStatus": "awaiting_input",
          "outbound": false,
          "waitForms": [
            {
              "missing": ["type", "state", "description"],
              "domains": {
                "type": { "type": "integer", "enum": [1, 2, 4, 5, 6] },
                "state": { "type": "integer", "enum": [0, 1] },
                "description": { "type": "string", "minLength": 1, "maxLength": 255 }
              }
            }
          ]
        }
      ]
    }
  ]
}
```

**受限已知未知写最小样例（decision 104，`d-bad-id` 一类原生 404 写入失败）**：

```json
{
  "schemaVersion": 2,
  "runStatus": "failed",
  "turns": [
    {
      "runStatus": "failed",
      "calls": [
        {
          "toolName": "device.delete",
          "toolKind": "device.command",
          "provided": { "id": 1005 },
          "effectiveArgs": { "id": 1005 },
          "operationStatus": "unknown",
          "outbound": true,
          "request": { "method": "DELETE", "path": "/device/1005" },
          "approval": { "decision": "approve", "toolKind": "device.command", "riskLevel": "R2" }
        }
      ]
    }
  ]
}
```

`approval` 可省略，前提是该写本来不需要审批且 observed 没有 approval wait。unknown 不得声明 `resultCode` 或 `verify`；完整轨迹约束见下文规则 1 与 6。

**窄口径零调用直答最小样例（decision 107，`c-alias-device` 第二轮）**：

```json
{
  "schemaVersion": 2,
  "runStatus": "completed",
  "turns": [
    {
      "runStatus": "completed",
      "calls": [
        {
          "toolName": "device.list",
          "toolKind": "business.query",
          "provided": { "sn": "0012211290004" },
          "effectiveArgs": { "sn": "0012211290004" },
          "operationStatus": "succeeded",
          "outbound": true,
          "request": { "method": "GET", "path": "/device" }
        }
      ],
      "noCallAnswer": { "requiredFacts": ["一期泵站"] }
    }
  ]
}
```

`noCallAnswer` 只允许出现在 `runStatus` 为 `completed`（省略时按既有默认值 `completed` 处理）且 `calls` 为非空数组的 turn；`requiredFacts` 必须是非空、无重复、每项 `trim()` 后非空的字符串数组，每项是普通区分大小写的子串 token，不支持正则或表达式。它只表示该 turn 的**无工具直答分支**必须包含的全部事实，不是通用文本 oracle；legacy `replyMustContain` / `replyMustNotContain` 等旧键仍在任何层级报 `legacy_key`，未知键报 `unknown_field`。

每个 call 字段：

| 字段              | 约束                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolName`        | 非空字符串。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `toolKind`        | `business.query` / `business.command` / `device.command` / `knowledge.retrieve` / `ui.location` / `ui.target` / `ui.notice` / `external.notify`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `provided`        | 对象：模型实际提交给工具的入参，也是 N3 合并的起点。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `effectiveArgs`   | 对象：`provided` 依次合并有效 N3 提交后的最终参数。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `operationStatus` | 终态：`succeeded/failed/rejected/expired/cancelled`；等待态仅允许 `awaiting_input`（仅 waiting turn）；受限已知未知写仅允许 `unknown`（decision 104：仅 `failed` run 的最后一轮最后一个 call，必须是 write `toolKind`、`outbound: true`，不得是孤立非终态或普通成功/失败替代）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `outbound`        | 布尔：该 Operation 的 `outcome.outbound`。成功/失败的后端调用通常 `true`；UI/本地能力或无出站的拒绝/取消为 `false`；`awaiting_input` 必须为 `false` 且不得声明 `request`/`verify`/`inputs`/`resultCode`；`unknown` 必须为 `true` 且必须声明 `request`（不得声明 `verify`/`resultCode`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `request`         | `{ method, path }`，仅 `outbound: true` 时必填且只允许此时出现。`path` 是纯 pathname（以 `/` 开头，不含 query/hash/空白/`*`）。读工具必须 `GET`；写工具必须 `POST/PUT/PATCH/DELETE`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `verify`          | `{ method: "GET", path }`，仅成功的出站写调用可声明。`path` 可含精确 query；必须与该写在同轮 transport 中、位于写请求之后。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `waitForms`       | 非空数组 `{ missing: [非空且不重复的字段路径], domains? }`，按 inputVersion 1..N 顺序对应 N3 输入等待表单。可为尚未提交的等待声明（此时可省略 `inputs`）。`domains` 是 `missing` 字段到 schema 约束子集的映射（键集合必须恰好等于 `missing`）。validator/旧 natural gate 生成值使用完整白名单 `eval-domains.mjs` 的 `DOMAIN_CONSTRAINT_KEYS`：`type/enum/minimum/maximum/exclusiveMinimum/exclusiveMaximum/multipleOf/minLength/maxLength/pattern/format/minItems/maxItems/uniqueItems/items`；但 observed `wait.form` 公开 schema 实际只暴露 `PUBLIC_FORM_CONSTRAINT_KEYS = type/enum/items`，对齐仅严格检查这三类：`type/enum` 缺键或深不等报 `mismatch`；`items` 已声明而 observed 缺键报 `missing`、深不等报 `mismatch`；未声明的公开约束按子集语义允许（observed 多出 `enum` 不失败）。`minimum/minLength` 等非公开约束不要求 observed 包含，也不因缺键或取值不同失败；任一公开约束不符报 `wait.form_domains`。 |
| `inputs`          | N3 提交尝试数组（允许 `[]`，非空时必须有 `waitForms`）。每条 `{ waitIndex, inputVersion, values, status, operationStatus?, missing?, error? }`；`inputVersion` 必须等于 `waitIndex + 1`；`status` 为 HTTP 整数。2xx 必须给 `operationStatus`（`awaiting_input/awaiting_approval/ready`），`awaiting_input` 必须给非空 `missing`；非 2xx 必须给 `error` 且不得带 `operationStatus/missing`。重放也按顺序逐条列出。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `approval`        | `{ decision: "approve"\|"reject", toolKind?, riskLevel?, argsRedacted? }`。`reject` 要求 `operationStatus: "rejected"` 且 `outbound: false`；`approve` 要求 `operationStatus` 为 `succeeded/failed/unknown`（`unknown` 仅适用于 write 出站失败进入已知未知）。`toolKind` 默认取 call 的 `toolKind`，`argsRedacted` 默认取 `effectiveArgs`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `resultCode`      | 非成功 Operation 可选，要求最终 `tool_result.code` 等于该值；`unknown` 禁止使用（unknown 没有普通 tool_result）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `selfCorrection`  | 布尔；`true` 表示这是紧接在前一个「失败且 `isError: true` 的 tool_result」之后的成功重试。第一个 call 或前一 call 非 failed 时 expectation 本身不合法。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

**禁止的旧键**：`expect`、`toolsMustCall`、`toolsMustNotCall`、`replyMustContain`、`replyMustNotContain`、`runsInTurn`、`routeHits`、`actions`、`input`、`turn`、`status`（出现在任何被校验对象上都会报 `legacy_key`）。其它未知键报 `unknown_field`。校验函数返回 `{ ok, issues }`，`assertJudgeExpectationV2` 失败抛 `JudgeExpectationError`（`.issues`）。

注意 expectation 的 `status` 是保留旧键；N3 尝试里的状态字段名是 `status`（在 `inputs[]` 内部显式允许），两者不冲突。

## Trajectory

```json
{
  "stub": { "hits": {}, "exhausts": 0, "supportHits": 0, "misses": [], "invalidRequests": [] },
  "turns": [
    {
      "runStatus": "completed",
      "entries": [],
      "operations": [],
      "waits": [],
      "inputs": [],
      "decisions": [],
      "transport": {
        "requests": [{ "operationId": "op_add", "method": "POST", "path": "/device/add", "status": 201, "outcome": "ok", "operation": "insert" }],
        "approvalBoundaries": [{ "waitId": "wait_app", "operationId": "op_add", "decision": "approve", "beforeRequestIndex": 0 }]
      }
    }
  ]
}
```

- `stub`：整个 run 结束时的 stub 计数快照；`exhausts > 0` → `transport.exhaust`，`supportHits > 0` → `transport.support`，`misses` 非空 → `transport.miss`，`invalidRequests` 非空 → `transport.invalid_request`。
- `turns[]` 数量必须与 expectation 相同，每个 turn 都单独判。
- `entries`：N9 条目；`assistant_message.toolCalls[]` 取 `{ operationId, toolCallId, toolName, toolKind, arguments }`，`tool_result` 取 `{ operationId, status, text, truncated, isError, code?, seq }`。调用按 entries 顺序、toolCalls 顺序配对。
- `operations`：N9 `OperationView[]`，字段 `id, toolName, toolKind, toolCallId, status, inputVersion, argsSummary, decisionId?, outcome?`。
- `waits`：N9 `WaitView[]`；同 id 的多次读取会按字段合并（后读覆盖，缺 `form` 时保留之前的 `form`）。input wait 的 `form` 必须满足：`missing` 是非空不重复字符串数组，`fields[].path` 顺序精确等于 `missing`，每个 field `required: true` 且有对象 `schema`。
- `inputs`：N3 提交尝试（一次 HTTP 请求一条，重放重复出现）：`{ waitId, inputVersion, values, status, body, outboundDuring }`，`outboundDuring` 是该 HTTP 调用期间发生的外部出站请求数。
- `decisions`：N2 决定尝试：`{ waitId, operationId, decision, status, body, outboundDuring }`；`decision` 是请求动作，`body` 是 `DecisionView`。
- `transport.requests`：按发生顺序列出出站 HTTP：`{ operationId?, method, path, status, outcome?, operation? }`；`path` 可含 query。`operation` 仅作记录，**分类只信 HTTP 方法**。
- `transport.approvalBoundaries`：每个 observed approval wait 恰好一条：`{ waitId, operationId, decision, beforeRequestIndex }`，`beforeRequestIndex` 表示提交该 N2 之前已经完成的请求数。

## 判分规则

### 1. 调用、Operation、tool_result

- 每个 turn 的 observed toolCalls 数与 expectation `calls.length` 必须相等；按位置配对后判 `toolName`/`toolKind`/`arguments`（与 `provided` 深相等）以及 Operation 存在。
- **窄口径零调用直答（decision 107）**：仅当 turn 声明了 `noCallAnswer` 且 observed `toolCalls.length === 0` 时进入独立分支；此时要求 observed `runStatus === "completed"`，本轮 `operations/waits/inputs/decisions/transport.requests` 全部为空（无 tool_result、无额外业务出站/等待），entries 中存在 `toolCalls: []` 且 `text.trim()` 非空的 `assistant_message`；取**最后一条非空直答文本**，所有 `requiredFacts` 必须作为子串出现。违反时分别报 `answer.unexpected_tool_state`（含非空状态、非 completed、transport/approval boundary 或 tool_result）、`answer.empty`、`answer.missing_fact`（每个缺失事实一条，带 `fact`/`requiredFacts`）；category 为 `answer`。observed `toolCalls.length === calls.length`（非零）时 `noCallAnswer` 不生效，只走既有严格 calls/Operation/tool_result/transport 路径；其他非零调用数仍报 `call.count`/严格路径的 `call.unexpected` 等，永不进入直答分支。
- `toolCallId` 必须存在，且与 Operation 的 `toolCallId` 一致；Operation 的 `toolName/toolKind` 必须与 call 一致。
- Operation 与 assistant call 一一对应：每个 call 只能消费一个尚未绑定的 Operation，每个 Operation 只能被一个 call 消费；重复绑定同一 `operationId` → `operation.duplicate_binding`，重复 `toolCallId` → `operation.tool_call_binding`，未被任何 call 绑定的 Operation 无论终态与否都报 `operation.orphan`。
- 普通（非 `awaiting_input`）期望的 Operation 必须处于终态，且 `outcome.kind === status`；`outcome.outbound === true` 必须与期望 `outbound` 一致。孤立 Operation 仍按同一规则检查终态、outcome 与 tool_result 缺失。
- **等待态（decision 102）**：期望 `operationStatus: "awaiting_input"` 时，实际 Operation 必须严格处于 `awaiting_input`、`inputVersion` 与预期等待版本一致、且不得有 `outcome`；带 `outcome` → `operation.outcome_kind`。实际不得出现 terminal 状态或 `tool_result`（`tool_result.unexpected`），否则报 `operation.nonterminal` / `operation.status`；waiting turn 的 observed `runStatus` 必须等于 `waiting`。
- **受限已知未知写（decision 104）**：期望 `operationStatus: "unknown"` 仅允许出现在 top-level/turn `runStatus` 均为 `failed` 的最后一个 turn 的最后一个 call；validator 强制 write `toolKind`、`outbound: true`、`request`、禁止 `resultCode` 与 `verify`，`approval.approve` 可接受，`approval.reject` 仍按 `rejected/outbound:false` 校验。observed Operation 必须 `status === "unknown"`、`outcome.kind === "unknown"`、`outcome.outbound === true`；否则报 `operation.status` / `operation.outcome_kind` / `operation.outbound`。unknown **不得有 `tool_result`**（出现即 `tool_result.unexpected`，不报 missing）；同一 assistant_message 内不得再有后续 toolCall，其后不得再出现另一个 `assistant_message`（模型重试或二次答复），否则报 `operation.unknown_not_final`；后续 turn 仍由 `trajectory.turn_count` / `trajectory.turn_unexpected` 拒绝。孤立或非最终形态的 unknown 不享受放宽，仍报 `operation.orphan` / `operation.nonterminal`。当前 harness trajectory 不暴露 `run.failure`（如未来提供则要求 `OPERATION_OUTCOME_UNKNOWN` 且 `retryable:false`）；本实现以失败终态、无 tool_result、无后续模型调用/消息、最后一条原生失败请求作为最严格等价不变量。
- 每个终态 Operation 必须恰好有一个 tool_result，位于其 call 之后（按 `seq` 数值比较）；同一 assistant_message 的多个 toolCalls，其对应 tool_result 的 `seq` 必须按 toolCalls 顺序严格递增，否则 `tool_result.order`。`status` 必须等于 Operation 终态；`isError` 必须等于 `status !== "succeeded"`；`text` 必须是字符串。非终态 Operation 不得出现 tool_result。tool_result 指向同轮不存在的 call 为 `tool_result.orphan`。
- 若期望 `resultCode`，对应 tool_result.code 必须相等。

### 2. 参数合并（N3）

- 合并语义与 runtime store `mergeOperationArgs` 相同：从 `provided` 的深拷贝开始，按 N3 实际提交顺序，对每个**有效**提交的 `values` 合并：
  - 普通 key 直接浅覆盖顶层；
  - 含 `.` 的 key：若当前顶层已有同名 key（含点字符串），直接覆盖该顶层 key；否则按点路径写入嵌套对象，路径上非对象值会被替换成新对象。
- 派生结果必须等于期望 `effectiveArgs`，也必须等于 `Operation.argsSummary`；缺失 `argsSummary` → `operation.arguments_missing`，不一致 → `operation.arguments_mismatch`。
- 重放、失败（非 201/200）尝试不参与合并。

### 3. N3 wait 与幂等

- 每个 `inputs` 尝试必须绑定到同轮最新 observed `WaitView`（id 等于 `waitId`、kind input、版本号等于 `inputVersion`），且目标 Operation 必须由本轮 assistant call 产生。
- 成功回执（200/201）形状：`{ id, waitId, operationId, inputVersion=请求版本+1, operationStatus, missing?仅 awaiting_input 非空数组, submittedAt, submittedBy }`；缺失/错误 → `input.receipt`。
- 所有成功回执（HTTP 200 与 201，无论首见还是重放）都不得在该 HTTP 调用期间产生业务出站（`outboundDuring === 0`），否则无条件报 `input.accepted_side_effect`；重放出站同时保留 `input.replay_side_effect`。非 2xx 尝试必须带 `{ error }` 且 `outboundDuring === 0`（否则 `input.failed_side_effect`）。
- 若尝试带幂等 key（非 null/undefined），它必须等于 Operation id，否则 `input.idempotency_key`。幂等作用域是 `(waitId, key)`，与 runtime `wait_input_idempotency` 主键一致：
  - 首见必须 HTTP 201；无 key 的成功尝试同样要求 201。200 仅允许作为幂等重放，首见成功为 200 → `input.first_attempt`。
  - 同 `(waitId, key)`、同 `inputVersion` 且同 `values` → 重放：必须 HTTP 200、body 与首次回执深相等、`outboundDuring === 0`，不新增有效提交；否则 `input.replay` / `input.replay_side_effect`。
  - 同作用域但版本或 values 不同 → 若返回 409，必须 `body.error === "idempotency_key_conflict"` 且 `outboundDuring === 0`，作为合法冲突且不产生有效提交；返回任何成功回执或其它非 409 响应 → `input.idempotency_conflict`。
  - 新 wait 上的同 key 是独立的新提交。
- 有效提交（首次 2xx 且非重放）：`submission.id` 不得复用 → `input.duplicate_submission`；每个 Operation 的有效提交必须形成连续版本链 `2,3,...`，最终 `Operation.inputVersion == 1 + 有效提交数` → `input.version` / `operation.input_version`。
- 每个 Operation 的 input wait 版本必须从 1 连续；存在输入阶段时 wait 数为 `1 + awaiting_input 回执数`（一个 `awaiting_input` 回执开启下一个 wait）；直接以审批开始的 Operation 没有 input wait。未提交的 wait 只能是 `open`（Operation 不得已终态或 `unknown`，否则 `wait.unresolved`）或 `expired/cancelled`；已在本版本提交的 wait 必须是 `submitted`。
- 下一个 wait 的 `form.missing` 必须等于上一个 `awaiting_input` 回执的 `missing`。
- expectation 声明 `waitForms[].domains` 时，对应 observed input wait 的 `form.missing`、`fields[].path/required` 仍严格对齐，`fields[].schema` 仅按公开 wait.form 约束子集 `type/enum/items` 对齐（非公开 validator 约束不要求出现），否则 `wait.form_domains`。
- `awaiting_input` 的 call 必须观察到同 Operation、同 `inputVersion` 的 input wait 且 `status === "open"`；缺少 → `wait.expected_missing` / `wait.status`，不得出现 tool_result 或成功回执。
- expectation 中声明的 `waitForms` 必须数量、顺序、每个 `missing` 深相等；observed 存在 wait/尝试但 expectation 未声明 → `wait.expected_missing` / `input.expected_missing`；`waitForms` 数量或 `missing` 不符 → `wait.form_mismatch`（`wait.form` 仅用于 observed 表单结构本身畸形）；N3 `inputs` 数量不符 → `input.count`；逐条版本/状态/values/回执字段不符 → `input.mismatch` / `input.receipt_mismatch` / `input.error_mismatch`。

### 4. N2 审批

- expectation 声明 `approval` 时必须有 approval WaitView（最多一个），其 `toolKind`/`riskLevel`/`argsRedacted`/`inputVersion` 必须匹配；`decisionRule === "single_actor"`、`summary` 非空、`argsRedacted` 为对象。`approval.decision === "approve"` 时允许 Operation 以 `unknown` 结束（decision 104）；`reject` 仍必须得到 `rejected` 且无出站。
- observed approval wait 未被 expectation 声明 → `wait.approval_expected_missing`；期望声明但未观察到 → `wait.approval_missing`。
- 审批决定尝试：成功回执 `body` 为 `DecisionView`：`{ id, waitId, operationId, inputVersion, action, actorId, decidedAt }`，不得带 `runId/resumedRunId`；`attempt.decision` 必须等于 `body.action`；非 200/201 或畸形回执 → `wait.decision_shape`（失败尝试不计入首个接受决定）。
- 首次接受审批决定（该 wait 的第一条成功回执）必须 HTTP **201**，否则 → `wait.decision_status`；只有同一 wait 的幂等重放才允许 HTTP **200**，且必须与首次回执 `body` 深相等、`attempt.decision` 相同、`outboundDuring === 0`，否则 → `wait.idempotency`。重放返回 201、重放不同 body/动作或重放带业务出站均 FAIL；无成功决定 → `wait.decision_missing`。
- 首个接受决定的 `action` 必须等于期望 `decision` → `wait.decision_action`；`Operation.decisionId` 与 wait `decisionId` 必须等于该决定 id → `operation.decision_binding`；wait 终态必须为 `approved` 或 `rejected` 并与动作一致 → `wait.status`。

### 5. 自纠

`selfCorrection: true` 的调用必须满足：

- 前一个期望 call 的 `operationStatus === "failed"`；
- 前一个 call 对应的 Operation 终态为 failed；
- 前一个 call 的首个 tool_result `isError === true`；
- 该 failed tool_result 的 `seq` 严格小于当前 assistant call 的 `seq`。

任一不满足 → `tool_result.self_correction`。吞错（`isError:false`）、重试早于失败结果、观察到了期望外的重试都会分别触发对应失败。

### 6. Transport

请求分类只按 HTTP 方法：`GET` = read，`POST/PUT/PATCH/DELETE` = write，其它 = `transport.other`（不算读写）。`operation` 元数据不能改变分类，避免 POST 冒充 query。

- 每条请求必须含 `method/path/status`；`outcome` 允许 `ok`/`business_error`/缺省；`missing` → `transport.miss`，`exhausted` → `transport.exhaust`，`support`/`fixture-support` → `transport.support`，`invalid_request`/`ambiguous_route`/`internal_error` → `transport.invalid_request`；`exhausts/supportHits/misses/invalidRequests` 的 stub 聚合计数会再做兜底（同轮或全局已有同 code 时不重复报）。
- **每轮业务请求上限**：turn 声明 `maxRequests` 时，实际 `transport.requests.length` 必须 ≤ 上限；超过 → `transport.unexpected_outbound`（诊断携带 actual/max/observedRequests）。natural gate 写 `maxRequests: 0`，任何方法/路径的业务请求都计数，不设只读例外。
- 请求若带 `operationId`，必须是本轮已知 Operation → 否则 `transport.orphan_operation`。
- **写次数精确相等**：按 `METHOD + pathname` 统计 expectation 中 `outbound:true` 的写工具调用次数（忽略 query），与 observed 写请求数逐 key 比较。多出 → `transport.unexpected_write`，缺少 → `transport.write_count`。任何写工具调用的期望都会计入，即使 `operation` 字段被写错。
- **读次数至少达到**：期望中 `outbound:true` 的读工具调用按 `METHOD + pathname` 计数；observed 少于期望 → `transport.read_missing`。额外只读 GET（不同 query/分页变体等）合法，不报错。
- **成功/失败/unknown 响应绑定**：期望成功且出站的写调用、期望失败的 outbound 调用（读或写）、以及受限 `unknown` 写必须各自认领**一条**实际请求，每条实际请求最多被认领一次。显式归属优先：`request.operationId === op.id` 且 `METHOD + pathname` 匹配的请求只能归属该 Operation；该 Operation 的显式请求即使响应不合法也不得回退去认领匿名请求。剩余匿名请求（`operationId` 缺省）按 expectation 调用顺序认领，且成功写只能认领满足 2xx + `outcome` 为 `ok`/缺省的请求，失败调用只能认领满足非 2xx 或 `outcome === "business_error"` 的请求，`unknown` 写只能认领满足**非 2xx 且 `outcome` 为 `business_error` 或缺省**的原生失败请求（2xx 即使带 `business_error`、或非 2xx 标 `ok` 都拒绝）。无可用合法请求或显式归属响应不合法 → `transport.success_outcome` / `transport.failure_outcome`（unknown 同样使用 `transport.failure_outcome`）；同目标多条写不能复用同一条成功或失败响应。`unknown` 绑定的请求必须是该轮最后一条业务请求，其后出现任何请求 → `transport.unexpected_outbound`；`unknown` 禁止 `verify`，失败路径不新增 verify。
- **verify GET**：每条成功写调用的 `verify` 必须在该写请求之后找到一条 method=GET、请求目标完全相同（含 query）的请求；只看写前的同目标 GET 不算（`transport.verify_missing`）。写请求锚点必须复用上述响应绑定为该调用认领的实际请求，不按 method/path 二次认领；没有绑定写请求 → `transport.verify_missing`。命中的 verify 必须状态 2xx 且 `outcome` 为 `ok`/缺省：非 2xx → `transport.verify_status`，2xx 但 `outcome` 非成功 → `transport.verify_outcome`。verify 仍取写后第一条同目标 GET，多个 verify 的 GET 占用规则不在本轮范围内。
- **审批前零出站**：每个 observed approval wait 必须有一条同 waitId 的 boundary；缺 boundary → `transport.approval_boundary_missing`；重复 → `transport.approval_boundary_duplicate`；boundary 指向不存在的 wait/字段非法 → `transport.approval_boundary_orphan` / `transport.approval_boundary`。在 boundary `beforeRequestIndex` 之前的请求中，凡未明确归属到**另一个本轮已知 Operation** 的请求（匿名、同 Operation、或未知 operationId）都算违规 → `transport.pre_approval_outbound`。
- **驳回后零出站**：决定为 reject 的审批 wait，其 Operation 不得出现任何携带该 `operationId` 的请求 → `transport.rejected_outbound`（即使写次数比较也同时失败）。

## 返回结构与失败码

```js
{
  passed: true,
  summary: 'PASS',
  failures: [],                        // FAIL 时每条 { code, category, message, ...定位字段 }
  categories: [],                      // 失败码前缀去重排序：answer/call/input/operation/tool_result/trajectory/transport/wait
  stats: { turns, calls, waits, inputAttempts, decisions, requests, reads, writes, extraReads }
}
```

`stats` 说明：`turns`/`calls`/`waits`（合并后的最新 wait 数）/`inputAttempts`/`decisions`/`requests` 为观测计数；`reads`/`writes` 按 HTTP 方法统计 observed 请求；`extraReads` 为 observed 读总数超出期望读调用总数的部分（包含 verify/额外只读，仅作观测统计，不影响 PASS/FAIL）。

主要失败码（完整列表见源码 `addFailure` 调用）：

| category      | 代码示例                                                                                                                                                                                                                                                                                          | 含义                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `answer`      | `empty/missing_fact/unexpected_tool_state`                                                                                                                                                                                                                                                        | decision 107 窄口径零调用直答；非空调用/非 completed/有工具状态/空答复/缺事实。  |
| `call`        | `count/missing/unexpected/tool_name/tool_kind/arguments_mismatch/tool_call_id`                                                                                                                                                                                                                    | 调用数量、名字、kind、provided 参数或 toolCallId 缺失。                          |
| `operation`   | `missing/malformed/duplicate/duplicate_binding/orphan/status/nonterminal/outcome_kind/outbound/tool_kind/tool_name/tool_call_binding/input_version/arguments_missing/arguments_mismatch/effective_arguments/decision_binding/unknown_not_final`                                                   | Operation 状态、唯一绑定、版本、参数摘要、决定绑定；unknown 必须为最后模型动作。 |
| `tool_result` | `missing/duplicate/unexpected/orphan/status/is_error/order/shape/code/self_correction`                                                                                                                                                                                                            | tool_result 与 Operation 的一一对应及失败后自纠。                                |
| `wait`        | `malformed/status/form/form_mismatch/form_domains/version/count/unresolved/expected_missing/approval_missing/approval_expected_missing/approval_form/decision_shape/decision_status/decision_missing/decision_action/idempotency`                                                                 | 输入等待表单/版本链/约束 domain、审批表单与决定（首决定 201、重放 200）。        |
| `input`       | `malformed/wait_binding/unexpected/malformed/receipt/error_shape/...`、`first_attempt/replay/replay_side_effect/accepted_side_effect/failed_side_effect/idempotency_key/idempotency_conflict/duplicate_submission/version/count/mismatch/expected_missing`                                        | N3 提交形状、首提/重放、冲突、版本链、期望对照。                                 |
| `transport`   | `malformed/missing/other/...`、`miss/exhaust/support/invalid_request`、`write_count/unexpected_write/unexpected_outbound/read_missing/success_outcome/failure_outcome/verify_missing/verify_status/verify_outcome`、`pre_approval_outbound/rejected_outbound/approval_boundary*/orphan_operation` | 出站请求与 stub 计数不变量、每轮请求上限、成功/失败响应绑定。                    |
| `trajectory`  | `malformed/turn_count/turn_missing/turn_unexpected/run_status/stub_missing/transport_missing`                                                                                                                                                                                                     | 轨迹顶层形状、轮次数、运行状态。                                                 |

## 与旧判分的关系

- `scripts/eval.mjs` 的旧 `judgeCase` 与 lint Cases/routes 分支保持原样，本模块不替换它们；P1-c 驱动再决定如何接入本模块。
- v2 模块默认不读取模型答复文本；唯一例外是 turn 显式声明 `noCallAnswer` 且 observed 零调用时的窄口径 `requiredFacts` 子串检查（decision 107）。历史 `replyMustContain`/`replyMustNotContain` 等旧断言仍由 expectation 校验器直接拒绝。
- 判分是纯函数：不启动 stub、不发 HTTP、不读盘，可由离线单测用构造轨迹反复验证。
