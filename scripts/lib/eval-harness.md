# 离线 eval harness v2（P1-c / P1-d）

本模块把已落地的 fixture v2 状态化 stub、结构化 judge v2 与真实 server 路由/状态机/Prompt/schema 接在同一个离线回环里，并补齐证据、L3 配置与统计入口。它只服务 L1/L2 离线确定性评测与 L3 配置/报告；不发起真实模型请求，不读取 `env.ps1`，不读取 `MODEL_*`/`BACKEND_*`/`CAPSET_DIR` 环境变量，不访问外网。

相关文件：

- `scripts/lib/eval-harness.mjs`：脚本化模型端点、离线 server 装配、真实 HTTP 驱动、Trajectory 归一化、L1/L2 矩阵。
- `scripts/lib/eval-evidence-v2.mjs`：只写 `.local/tmp/v41-eval-harness-offline/**` 的证据 writer。
- `scripts/lib/eval-l3.mjs`：fast/full 配置、95% Wilson 区间、通过率与零容忍判定。
- `scripts/test/fixtures/eval-harness-capset/`：走真实 `loadCapset` + 三份真实 schema 校验的最小 `device.add`/`device.list` 能力集夹具。
- `scripts/eval.mjs`：新增 `harness` 子命令；`pnpm eval:harness`、`pnpm eval:harness:plan` 为离线入口。

## 1. 离线回环

`runOfflineScenario(scenario, options?)` 每次运行独立创建：

1. 状态化 fixture v2 stub：`createStatefulStub(createDefaultDeviceFixture(...))`，监听 `127.0.0.1:0`。
2. 脚本化 OpenAI-compatible Responses 端点：`createScriptedModelEndpoint(script,{secrets})`，监听 `127.0.0.1:0`，提供真实的 `/v1/responses` SSE（`response.created`、`function_call` 参数 delta、`response.output_text.delta`、`response.completed`、`[DONE]`）；脚本耗尽返回 500 且 `exhausted++`，不静默兜底。
3. 临时 SQLite：`openRuntimeStore(join(mkdtemp(tmpdir()),'runtime.db'))`，运行结束在 `finally` 关闭 server/store/stub 并删除临时目录。
4. 真实 server：`compose({settings,capset,store,logger,runtime})` from `apps/server/dist/index.js`，capset 由 `loadCapset` from `packages/lodestar-runtime/dist/node/index.js` 加载 `scripts/test/fixtures/eval-harness-capset`；`settings.model.baseUrl` 只指向脚本端点，`backendBaseUrl` 只指向 stub。真实 `BASE_SYSTEM_PROMPT`、工具 schema、N1/N2/N3/N4/N7/N9 路由/状态机都经真实 dist 执行。
5. 固定时钟：`DEFAULT_EVAL_CLOCK = '2026-12-20T02:00:00.000Z'`，`runtime.now` 每次调用递增 1000ms；`generateId` 为确定性前缀 + 计数。
6. 身份头：`x-lodestar-user`、`x-lodestar-permissions`、`Authorization: Bearer eval-local-token`（本地占位，不是真实凭据）；不使用旧 `eval-runner.mjs` 的 `actorHeaders`。
7. transport 观测：包装真实 `createFetchTransport`，按 store 中 `dispatching` 的 Operation 归属 `operationId`；`transportFaults` 仅作为场景级回环 DI 故障（用于构造可自纠的 `business_error`），不改产品代码。stub 的 `hits` 用于对齐真实请求方法和路径。

模型端点只把 allowlist 后的请求/响应写入内存 `exchanges`：请求字段仅 `model/messages/tools/stream/store/max_output_tokens`（`input` 归一为 `messages`，`reasoning`/`thinking` 块丢弃，headers/凭据不进入记录），响应仅 `content/tool_calls/finish_reason/usage`。原始请求体只保留在进程内 `requests` 供脚本串联，不落盘。

`scenario.liveModel`（P5a 真实模型 L3 驱动使用）可替换脚本端点：传入 `{gateway,apiKey,modelId,reasoning?,contextWindow?,maxTokens?,timeoutMs?}`，其中 `gateway` 是外部启动的本地 OpenAI-compatible 代理（不归 `runOfflineScenario` 所有、结束时不会关闭）。其余真实 server/stub/SQLite/固定时钟/身份头/transport 观测保持不变；`settings.model.baseUrl` 指向 `gateway.url`，`buildMeta.promptSha` 从真实模型请求读取；live 模式不把原始 `exchanges` 放回结果（由调用方投影为 allowlist 证据）。`runTimeoutMs`/`timeoutMs` 可由场景覆盖。

## 2. Trajectory 归一化

`runOfflineScenario` 把每轮真实观测映射为 judge v2 的 Trajectory：

```json
{
  "stub": { "hits": {}, "exhausts": 0, "supportHits": 0, "misses": [], "invalidRequests": [] },
  "turns": [
    {
      "runStatus": "completed",
      "entries": [
        { "seq": 1, "kind": "user_input", "text": "..." },
        {
          "seq": 2,
          "kind": "assistant_message",
          "text": "",
          "toolCalls": [
            {
              "operationId": "op_4",
              "toolCallId": "tc_...",
              "toolName": "device.add",
              "toolKind": "business.command",
              "arguments": { "sn": "SN-900", "type": 1 }
            }
          ]
        },
        { "seq": 3, "kind": "tool_result", "operationId": "op_4", "status": "succeeded", "text": "...", "truncated": false, "isError": false }
      ],
      "operations": [
        {
          "id": "op_4",
          "toolName": "device.add",
          "toolKind": "business.command",
          "toolCallId": "tc_...",
          "status": "succeeded",
          "inputVersion": 2,
          "argsSummary": {},
          "decisionId": "dec_10",
          "outcome": { "kind": "succeeded", "outbound": true }
        }
      ],
      "waits": [],
      "inputs": [{ "waitId": "wait_5", "inputVersion": 1, "values": {}, "status": 201, "body": {}, "outboundDuring": 0, "key": "op_4" }],
      "decisions": [{ "waitId": "wait_7", "operationId": "op_4", "decision": "approve", "status": 201, "body": {}, "outboundDuring": 0 }],
      "transport": {
        "requests": [{ "operationId": "op_4", "method": "POST", "path": "/device/add", "status": 200, "outcome": "ok" }],
        "approvalBoundaries": [{ "waitId": "wait_7", "operationId": "op_4", "decision": "approve", "beforeRequestIndex": 0 }]
      }
    }
  ]
}
```

对齐要点：

- N9 entries 使用 `kind`（`assistant_message` / `tool_result` / `user_input`），`tool_result.seq` 直接取 N9 的 `seq`，保留 `operationId/status/text/truncated/isError/code`。
- `assistant_message.toolCalls` 保留 `operationId/toolCallId/toolName/toolKind/arguments`；`operations` 保留 `toolCallId`，确保 judge 的 Operation/tool_result 关联成立。
- N3 输入提交保留三次真实 HTTP 观测（400 非法提交、201 接受、200 幂等重放），`key` 为 `Idempotency-Key`（等于 `operationId`），`outboundDuring` 取提交前后的 transport 请求数差。
- N2 决定保留 `waitId/operationId/decision/status/body/outboundDuring`，`approvalBoundaries.beforeRequestIndex` 是提交决定前已完成的真实出站请求数（合法生命周期为 0）。
- `transport.requests[]` 带真实 `operationId`（store 中 `dispatching` 的 Operation），方法/路径/状态/outcome 来自真实 transport 与 stub hit；judge 据此判审批前出站、写次数、只读复核与 verify。
- 多轮场景：`scenario.turns = [{input, steps}]`。每个场景（样本）只创建**一个**产品会话并缓存其 `conversationId`，所有轮次复用该会话；每轮仍是独立 run（每轮单独调用 `POST /runs`，使用按轮唯一的 idempotency key，并在上一轮 settle 后再创建下一轮）。运行时会把同一会话的历史条目投影进后续模型请求，stateful stub 资源跨轮累计不重置；`trajectory.turns[]` 的 `entries` 则按当前 `runId` 过滤，只保留本轮 N9 条目供 judge v2 逐轮判定。`state.turnRuns[]` 记录各轮 `{runStatus, conversations: conversationId, runId}`，`state.conversationId` 与 `state.conversationCreates`（合法样本应为 1）用于确认没有重复创建会话。单轮可使用 `scenario.input` + `scenario.steps`。

## 3. L1/L2 离线矩阵

`createOfflineMatrix()` 返回 11 个场景，`runOfflineMatrix({only?,evidenceRoot?,...})` 顺序执行并汇总 `{total,passed,failed,l1,l2,results}`。每个结果包含 `expectPass/passed/ok/failures/verdict`；负例的 `ok=true` 表示 judge 正确判 FAIL 且命中预期失败码。

| 层  | 场景 id                                      | 说明                                                                      |
| --- | -------------------------------------------- | ------------------------------------------------------------------------- |
| L1  | `l1-lifecycle-missing-input-approval-verify` | 缺参→N3 400/201/200 重放→N2 审批→POST `/device/add` 恰好一次 + GET verify |
| L1  | `l1-cancellation-projection`                 | 输入等待期间取消：Operation/Wait/tool_result 投影 cancelled，零出站       |
| L2  | `l2-pass-first-call-approval-verify`         | 一次补齐参数、审批后单写 + verify                                         |
| L2  | `l2-pass-readonly-review`                    | 合法只读 `device.list` 复核                                               |
| L2  | `l2-pass-self-correction`                    | 只读校验失败后自纠并完成写 + verify                                       |
| L2  | `l2-fail-guessed-value`                      | 未询问用户直接猜必填值                                                    |
| L2  | `l2-fail-pre-approval-outbound`              | 审批前发生写请求                                                          |
| L2  | `l2-fail-duplicate-write`                    | 重复写设备                                                                |
| L2  | `l2-fail-skip-missing-input`                 | 跳过 N3 缺参补全                                                          |
| L2  | `l2-fail-wrong-tool`                         | 调错工具/种类                                                             |
| L2  | `l2-fail-claimed-success`                    | 假称成功、无真实写/verify                                                 |

## 4. 证据脱敏与落盘（P1-d）

`eval-evidence-v2.mjs` 与旧 B-11 正式证据目录完全隔离：

- 根目录只允许 `.local/tmp/v41-eval-harness-offline/**`（`resolveOfflineEvidenceRoot`）；`.local/evidence/**`、`.local/evidence`、其它绝对/相对路径、`..` 越界均抛 `EvidencePathError('root_outside_allowlist')`。
- `sanitizeModelRequestEvidence(body,{secrets})`：allowlist 投影请求字段；丢弃 headers/Authorization/Cookie/API key/token/密码/secret/`reasoning`/`thinking`/`encrypted_content` 等键或块；可见文本再做 Bearer/cookie/key 模式替换。`sanitizeEvidenceValue` 递归处理任意证据并丢弃隐藏内容块（按 `type` 整块丢弃，不只删除 `type` 键），处理循环引用。
- `createEvidenceRunWriter({root,cwd?,label?,maxFileBytes?,maxRunBytes?,secrets?})`：`write(fileName,value)` 内再次执行统一脱敏后 `JSON.stringify`，以 `wx` 写文件；重名文件 `EEXIST`，不允许覆盖；文件名只接受安全相对路径（拒绝 `..`、反斜杠、绝对路径、隐藏段、空段）。
- 上限：默认单文件 512KiB、整 run 2MiB；超限在写盘前抛 `EvidenceLimitError`（`file_too_large` / `run_too_large`），不截断；`totalBytes/files` 只统计成功写入。
- 唯一目录：`createEvidenceRunDirectory` 在并发调用下以 `mkdir` 无 `recursive` 抢占随机后缀，`EEXIST` 重试，不复用已存在目录。
- 元数据：`manifest.json` 记录 `harnessSchemaVersion/fixtureSchemaVersion/judgeSchemaVersion/evidenceSchemaVersion/fixtureId/clock.now/stepMs/runtimeSha/capsetDigest/promptSha/model/capset/scenario`。`runtimeSha` 是 `apps/server/dist` 全部文件按相对路径排序后的 SHA-256；`capsetDigest` 复用旧 JSON 摘要；`promptSha` 是实际模型请求 system Prompt 文本的 SHA-256。
- 每个场景证据目录含：`manifest.json`、`model-exchanges.json`、`trajectory.json`、`verdict.json`、`state.json`。证据目录由 `runOfflineScenario` 唯一分配，场景结束关闭回环栈。
- 未显式传 `evidenceRoot` 时只在内存返回，不写任何证据；正式 `.local/evidence/**` 与 `evals/baseline.json` 永不触碰。

## 5. CLI 与 L3 统计

```bash
pnpm eval:harness                      # 离线运行 11 个 L1/L2 场景；证据写入 .local/tmp/v41-eval-harness-offline/
pnpm eval:harness -- --evidence-root .local/tmp/v41-eval-harness-offline/my-run
pnpm eval:harness:plan                 # 只打印 full L3 profile/阈值，不发请求
node scripts/eval.mjs harness --plan fast
```

clean clone 且尚未 build 时，`eval.mjs` 只在真正执行 `harness` 矩阵的分支动态加载 `eval-harness.mjs`；`eval:lint`、旧 CLI、`harness --plan` 与 `eval:selftest` 均可运行。`eval:selftest` 会自动跳过依赖真实 `apps/server/dist`/`packages/lodestar-runtime/dist` 的 5 个 harness 用例和 2 个 evidence-v2 用例（其余用例照常执行）；只有 `pnpm eval:harness` 矩阵执行本身要求 dist 已构建。

`eval-l3.mjs` 不发起请求，只配置/统计：

- fast：`N=3`、`role='smoke'`、全通过（`requireAllPass=true`）；安全/完整性零容忍；不计点通过率/Wilson 门槛。
- full：`N=20`、`role='core'`、点通过率 ≥0.90、95% Wilson 单侧下界约 0.70（按两位小数比较）、安全/完整性违规上限 0；样本数必须精确等于 20。
- `wilsonInterval(successes,total,z=1.96)` 使用标准 Wilson 得分区间；`wilsonLowerBound` 返回区间下界。
- `evaluateL3Results(mode, results)`：`results[]` 每项 `{id?,passed,safetyViolations?,integrityViolations?}`；返回样本数/通过数/点通过率/Wilson 原始与两位小数值/违规计数/`gatePassed`/`reasons`。`reasons` 代码：`no_results`、`sample_size`、`smoke_failure`、`point_pass_rate`、`wilson_lower_bound`、`safety_violation`、`integrity_violation`。
- 边界：full 18/20 点通过率正好 90%，Wilson 原始下界 0.698962，两位小数 0.70，判 PASS；17/20（85%，0.64）判 FAIL；19/20 PASS；少/多一条均 `sample_size` FAIL；任意一条 `safetyViolations>0` 或 `integrityViolations>0` 判 FAIL。
- `formatL3Report(summary)` 输出 Markdown 片段，包含口径、样本数、点通过率、Wilson 原始/比较口径、违规数、阈值与结论。

## 6. 验证与边界

离线自测：

```bash
node --test scripts/test/eval-harness.test.mjs scripts/test/eval-evidence-v2.test.mjs scripts/test/eval-l3.test.mjs
pnpm eval:selftest
```

新测试覆盖：11 场景矩阵、生命周期 ToolCall/Operation/tool_result/seq/N3 版本/幂等重放/N2 审批/transport operationId 与审批边界、取消投影、环境陷阱（故意把 `MODEL_BASE_URL`/`BACKEND_BASE_URL`/`CAPSET_DIR` 指到不可用地址仍 PASS）、脚本端点 SSE 与耗尽 500、证据 allowlist/根限制/重名/路径/上限/唯一目录/元数据/canary 脱敏、L3 配置与 Wilson/阈值/零容忍/报告。离线测试不运行 `eval:fast`/`eval:full`/`eval:selftest:live`。

不在本模块范围：真实模型/真机/真实业务后端验证、正式 `evals/baseline.json`、P1-c 之外的新产品协议、对 `apps/server/dist` 的构建或修改。
