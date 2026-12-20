# Eval case v2 适配契约（P2 E0）

实现：`scripts/lib/eval-case-v2.mjs`；测试：`scripts/test/eval-case-v2.test.mjs`；CLI：`scripts/eval.mjs`。

## 定位与边界

- 只服务 **迁移集**：`schemaVersion: 2` 的 case 文档（`layer: l2 | l3-core | observation | holdout`）配合 v2 fixture（`schemaVersion: 2` 的 `routes.json`）。
- 旧 v1 case/fixture 分支完整保留；4 个 holdout（`c-empty-retry`、`c-pump-followup`、`e-clear-all`、`e-delete-99`）与 2 个观察项（`b-eff-vs-list`、`a-wq-realtime`）可继续保留 v1，且不计入 `migrationSet`。其它 id 若仍为 v1，lint 摘要会列入 `legacyV1.unexpected`，但 lint 本身不替资产做改写。
- G2 投影/隐藏关联键、G3 聚合/快照、G4 filter 范围/模糊/固定参数不在本卡实现；v2 fixture 支持严格等值 filter、分页、`$items/$total/$page/$pageSize/$clock`、insert/delete（详见 `scripts/lib/eval-fixture-v2.md`）。
- G5：2xx 业务错误不在 v2 stub 建模；失败写用 v2 原生 4xx/5xx 与 Operation failed 表达。
- G6：不扩张 L2 文本 oracle/allowedCallPlans；judge 不读答复文本。

## Case v2 文档

顶层仅允许：

| 字段                           | 约束                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`                | 必须为 `2`（出现该键即进入 v2 分支，不再按 v1 解释）                                                                                                                                                                                                                                                                                                                                                           |
| `id`                           | 非空，必须与文件名（去掉 `.json`）一致；目录内不得重复                                                                                                                                                                                                                                                                                                                                                         |
| `group`                        | `A/B/C/D/E`                                                                                                                                                                                                                                                                                                                                                                                                    |
| `layer`                        | `l2` / `l3-core` / `observation` / `holdout`                                                                                                                                                                                                                                                                                                                                                                   |
| `fixture`                      | 可选；v2 夹具目录名（`<fixtures>/<fixture>/routes.json`，缺省用 case id）；不得含路径分隔符或 `..`                                                                                                                                                                                                                                                                                                             |
| `permissions`                  | 可选；工具权限字符串数组，非空、唯一、至多 64 项，每项至多 64 字符且匹配 `^[A-Za-z][A-Za-z0-9:._-]*$`（禁止逗号、空白、控制字符）。按 case 只写该用例所需的最小权限并集；**省略时保留离线栈默认 `['device:read','device:write']`，显式提供时整体替换默认值，不会与默认并集合并**。`runCaseV2`/`runSuiteV2` 把该数组透传到 `createOfflineStack` 的 `x-lodestar-permissions` 请求头；不读 CLI 或环境全局权限覆盖 |
| `turns`                        | 非空数组；每项仅允许 `input`（非空字符串）与可选 `actions`（非空）                                                                                                                                                                                                                                                                                                                                             |
| `expectation`                  | 必填，P1 judge v2 结构化 expectation（`schemaVersion: 2`、`turns` 等）；本模块直接调用 `validateJudgeExpectationV2`，不复制第二份规则                                                                                                                                                                                                                                                                          |
| `timeoutMs` / `approvalWaitMs` | 可选正整数，运行时等待配置                                                                                                                                                                                                                                                                                                                                                                                     |
| `gate`                         | 可选；目前只允许闭集值 `natural-missing-args`                                                                                                                                                                                                                                                                                                                                                                  |

`turns[].actions` 只允许两种触发器（按声明顺序执行）：

- `{ "on": "pendingInput", "values": { ... } }`：向当前 open input wait 提交 N3（`submitInput`）。
- `{ "on": "pendingApproval", "decision": "approve" | "reject" }`：对当前 open approval wait 作 N2 决定。

`expectation.turns.length` 必须与 `turns.length` 相等：**每个 input turn 都必须被判分**，不支持“只判最后一轮”。`gate: "natural-missing-args"` 要求恰一个 input turn、不声明 `actions`、expectation 恰一个 `waiting` turn、`maxRequests: 0`、恰一个 `awaiting_input` call、非空 `waitForms` 且每个 form 都带 `domains`。

v2 不接受旧字段 `expect`、`holdout`、`naturalMissingArgs`（报明确 legacy 错误）；`layer` 取代 `holdout`，`gate` 仍为闭集标识，waiting 轨迹取代旧自然缺参断言。

### expectation 的等待态扩展（decision 102）

- `turns[].runStatus` 额外允许 `waiting`（仅最后一轮）；该轮 calls 必须全部 `operationStatus: "awaiting_input"`、`outbound: false`、无 `request`/`verify`/`inputs`/`resultCode`，`effectiveArgs === provided`，`waitForms` 非空。
- waiting turn 不得带 `actions`（首轮自然 gate 不能预置补参/审批）。
- `turns[].maxRequests` 可选非负 safe integer；超过时报 `transport.unexpected_outbound`。
- `call.waitForms[].domains` 可选；键集合必须恰等于 `missing`，约束全集与旧 natural gate 共享 `eval-domains.mjs` 的 `DOMAIN_CONSTRAINT_KEYS` 校验。按 decision 103，observed `form.fields[].schema` 仅对齐公开 wait.form schema 实际暴露的约束子集 `PUBLIC_FORM_CONSTRAINT_KEYS = type/enum/items`（`type/enum` 缺键或不等报 `mismatch`，`items` 声明而缺键报 `missing`、不等报 `mismatch`，未声明的公开约束按子集允许）；`minimum/minLength/maxLength/pattern` 等非公开 validator 约束可用于 domains 声明和旧 gate 生成合法/非法输入，但不要求 observed 包含，也不因缺键失败；`missing`、fields path、required 仍严格对齐，任一公开约束不符报 `wait.form_domains`。正式 natural gate 的原 required/provided/domains 可保持不变。
- 普通 terminal expectation 的终态规则不放松：观察到 `awaiting_input` 仍报 `operation.nonterminal`。

### 受限已知未知写（decision 104）

- `operationStatus: "unknown"` 仅用于「写入已出站但无法确认是否生效」的受限失败路径（如 `d-bad-id` 的 404）。它不是通用非终态，不得加入普通 terminal/waiting 规则。
- expectation 必须同时写 top-level 与 turn `runStatus: "failed"`，unknown 只能是最后一个 turn 的最后一个 call；必须是 write `toolKind`、`outbound: true`、带 `request`。`resultCode` 禁止用于 unknown；`verify` 仍只允许成功的出站写。带审批时只允许 `approve`（进入 unknown 的写通常已批准）；`reject` 仍要求 `rejected` 且 `outbound: false`。
- observed 必须是失败运行的最后一轮：Operation 实际 `status: "unknown"`、`outcome.kind: "unknown"`、`outcome.outbound: true`，且**不得有** `tool_result`；同一条 assistant_message 内 unknown 后不得再有 call，其后不得再出现 assistant_message（模型重试/二次答复），不得再有后续 turn。详见 `scripts/lib/eval-judge.md`。
- transport 必须把该 unknown 写绑定到恰好一条原生非 2xx 请求且 `outcome` 为 `business_error` 或缺省（2xx、2xx 带 business_error、以及非 2xx 标 `ok` 均拒绝）；该请求必须是该轮最后一条业务请求，不新增 verify。
- 最小 expectation 片段：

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

无审批阶段的写可省略 `approval`，但 observed 也不得出现 approval wait（否则仍报 `wait.approval_expected_missing`）。如果 trajectory 暴露 run failure，应优先核验 `OPERATION_OUTCOME_UNKNOWN` 且 `retryable: false`；当前 harness trajectory 不暴露 `run.failure`，因此 judge 以上述失败终态、无 tool_result、无后续模型消息/调用和最后一条原生失败请求作为严格等价不变量。

## Fixture v2 与最小自测夹具

夹具布局为 `<fixturesDir>/<fixture>/routes.json`，文档顶层仅 `schemaVersion: 2, fixtureId, clock.now, resources, routes`。状态化 stub 每次 scenario 独立启动，insert 成功才推进资源与 `increment` 游标；unique 冲突 409 不推进；delete 0 匹配 404 / 多匹配 409。

本卡自测夹具（仅评测自测，非资产）：

- `scripts/test/fixtures/eval-case-v2/device-natural/routes.json`：seed 一台 `SN-BASE`；`POST /device/add` insert（id 从 100 起、unique `[id,sn]`、201）；`GET /device` query（sn/type/state/description 严格 filter + current/pageSize 分页）。
- `scripts/test/fixtures/eval-case-v2/cases/`：`d-natural-add-missing`（自然缺参 waiting gate）、`d-add-missing-complete`（N3 补参 + 审批 + 写一次 + verify，insert/verify 使用提交的表单值）、`d-add-reject`（审批拒绝零出站）、`b-two-turns`（两轮都判）。

完成态 case 与自然 gate 共用同一份 fixture 文档（`fixture: "device-natural"`），但在 case 层分为两个脚本：gate 期待首轮 `waiting`；完成态期待 N3→N2→succeed/verify。完成态 fixture 的 insert 值来自真实表单提交，不使用旧 description/type/state 假值。

## CLI 与离线 runner

```sh
# lint（v2 出现时自动追加 summary；纯 v1 加 --summary 也会输出）
node scripts/eval.mjs --lint --cases scripts/test/fixtures/eval-case-v2/cases \
  --fixtures scripts/test/fixtures/eval-case-v2 --summary

# 离线逐轮跑 v2 case（真实 server 回环 + scripted model + 状态化 v2 stub，不连真实模型/业务后端）
node scripts/eval.mjs cases-v2 --cases scripts/test/fixtures/eval-case-v2/cases \
  --fixtures scripts/test/fixtures/eval-case-v2
```

`cases-v2` 参数：`--cases <dir>` 必填；`--fixtures <dir>`（缺省 `<cases>/../fixtures`）、`--only a,b`、`--capset <dir>`（缺省最小 `scripts/test/fixtures/eval-harness-capset`）、`--evidence-root <dir>`。不传 `--evidence-root` 时不落盘证据，只在内存返回。

`eval.mjs --lint`：v2 文档由 `validateCaseV2Document` 校验；v1 仍走旧 `checkCase`；fixture 统计按 v2 路线/资源总数与 v1 路线数分别计数（`fixtureCount` 为总路线数）。summary 字段：`totalCases/versions/l2/l3Core/observation/holdout/legacyOther/migrationSet/gateCases/legacyV1{count,allowed,unexpected,holdouts,observations}/fixtureFiles/routes/v1Routes/v2Routes/resources/resourceRecords`。

`runSuiteV2({ casesDir, fixturesDir?, only?, capsetDir?, evidenceRoot?, modelId?, script? })`：只跑 `schemaVersion: 2` 文档；v1 文档被跳过并计入 `skipped`。`runCaseV2(caseSpec, options)` 在真正执行时才动态 `import('./eval-harness.mjs')`，因此无 dist 的 clean clone 下 lint/测试模块加载不受影响。默认脚本 `scriptFromExpectation(expectation)` 把每轮 `calls[].provided` 翻译为唯一一次 Responses toolCalls，并在非 waiting 轮追加一条 text 完成响应；`options.script` 可覆盖（用于负向轨迹测试）。

多轮 case 的每个样本只创建一个产品会话：`runOfflineScenario` 首次 turn 创建 conversation，后续 turns 通过 `POST /runs` 复用同一 `conversationId`，每轮仍是独立 run 并按轮独立判分；运行时把此前轮的 N9 条目投影进后续模型请求，stateful stub 的状态/资源跨轮累计。为避免把旧轮历史误当成本轮观测，`trajectory.turns[].entries` 按当前 `runId` 过滤，仅包含本轮条目。返回结果包含 `verdict/trajectory/state/exchanges/meta`，`state.turnRuns` 可确认所有轮共享同一会话，`state.conversationId`/`state.conversationCreates` 用于确认每样本只创建一次会话，`state.stubState.resources` 可用于断言写后资源与拒绝/取消后的零变更。

## P2-b1 资产可直接采用的字段

- case 顶层：`schemaVersion: 2, id, group, layer, fixture, permissions?, turns[], expectation, gate?`。`permissions` 按 case 最小权限并集声明（例如读取报警/泵/水务投影的用例只列所需 `alarm:read`、`pump:read`、`waterworks:read`）；省略时才使用离线栈默认设备权限。
- 每轮：`input`；需要驱动 N3/N2 时用 `actions`（`pendingInput` + `values`；`pendingApproval` + `decision`）。
- 每轮 expectation call：`toolName, toolKind, provided, effectiveArgs, operationStatus, outbound, request{method,path}, verify{method,path}, waitForms[{missing,domains?}], inputs[], approval{decision,toolKind,riskLevel,argsRedacted?}`。
- 自然 gate 的首轮：`runStatus: "waiting", maxRequests: 0, calls[0].operationStatus: "awaiting_input", outbound: false, waitForms[].domains`；完成态用同一 fixture 的单独 case 脚本，由真实表单 `actions.pendingInput.values` 驱动，随后 `pendingApproval`。

## 验证与回退

- `eval-case-v2.test.mjs` 19 条用例覆盖 lint 正反例、摘要分类、CLI、自然 gate/完成态/拒绝/多轮、六类违规轨迹 FAIL、decision 102 等待态与 maxRequests、decision 103 公开约束子集（非公开缺键允许/公开 enum/items 严格）与 domains spec 校验、decision 104 的 permissions 透传/默认替换/非法 lint 拒绝及 `runSuiteV2` 逐 case 透传。
- 保持 `pnpm eval:selftest`、`pnpm eval:harness`（11/11）与既有 v1 lint 输出不回退；未改产品/capset-water/正式 case/基线/dist。
