# selftest

`node:test` 离线守卫/行为自测（305 项既有行为 + P3 canonical alias/dist-gate/祖先 junction 负例 + P4 B-105 未定稿/未知终态网关回归 + S1 live R2 cleanup containment 负例 10 = 321 tests）。入口：`pnpm eval:selftest` / `pnpm run eval:selftest:tools`（`node --test "tools/eval/selftest/**/*.test.mjs"`，只匹配 `*.test.mjs`，不加载 `runner.live.mjs`）。

## build 前置（无 DIST_SKIP）

- `dist-gate.mjs` 的 `assertEvalDistReady()` 要求 `apps/server/dist/{index,main,testing}.js`、runtime/spec dist/schema 存在且 server/runtime/spec src 不晚于对应 dist。缺失/陈旧直接抛错使测试失败（提示 `请先运行 pnpm build`），不自动 build、不写 dist、不 skip。
- 需要 dist 的迁移用例在回调开头调用 `assertEvalDistReady()`；纯模块测试（judge/domain/fixture/stub/loopback/static guard 等）不依赖 dist。无 dist 的隔离 CLI lint/harness --plan 加载测试仍保留，且显式断言隔离树无 apps/packages/node_modules/dist。
- `dist-gate.test.mjs` 用临时假 root 测 missing/stale（server/runtime/spec 三类）硬失败，并验证仓库 build 后当前 dist 通过前置。

## 迁移测试（旧 `scripts/test/eval-*` → 新）

| 旧                          | 新                                                              |
| --------------------------- | --------------------------------------------------------------- |
| `eval-actions.test.mjs`     | `actions.test.mjs`                                              |
| `eval-baseline.test.mjs`    | `baseline.test.mjs`（函数 import 新 legacy，CLI 仍测试旧 shim） |
| `eval-case-v2.test.mjs`     | `case-v2.test.mjs`                                              |
| `eval-evidence-v2.test.mjs` | `evidence-v2.test.mjs`                                          |
| `eval-fixture-v2.test.mjs`  | `fixture-v2.test.mjs`                                           |
| `eval-gate.test.mjs`        | `gate.test.mjs`                                                 |
| `eval-harness.test.mjs`     | `harness.test.mjs`                                              |
| `eval-judge.test.mjs`       | `judge.test.mjs`                                                |
| `eval-l3-live.test.mjs`     | `l3-live.test.mjs`（含 canonical alias/path 测试）              |
| `eval-l3.test.mjs`          | `l3.test.mjs`                                                   |
| `eval-lint.test.mjs`        | `lint.test.mjs`                                                 |
| `eval-loopback.test.mjs`    | `loopback.test.mjs`（扫描 tools/eval 全工具链）                 |
| `eval-runner.test.mjs`      | `runner.test.mjs`（root scripts 新指向、无 OFFLINE 假绿）       |
| `eval-stub.test.mjs`        | `stub.test.mjs`                                                 |
| `eval-runner.live.mjs`      | `runner.live.mjs`（显式 live 独立入口，不匹配 `*.test.mjs`）    |

P2 已存在：`boundaries/boundary-guard`、`d2-adapter`、`legacy-failure-{gate,sanitizer,writer}`、`legacy-runner-failure-dump`。P3 新增 `dist-gate.test.mjs`；P4 在 `l3-live.test.mjs` 新增 B-105 未定稿/超时/未知或非终态 HTTP200 exchange 归类 `model.gateway_error` 回归（覆盖 null/undefined/空串/unknown/partial/function_call/其他非终态 × durationMs 0/17，及已知合法终态 0/17 正例）；新增 `runner-live-cleanup.test.mjs` 10 tests 与 selftest-only `live-failure-cleanup.mjs`（合法 sandbox 删除、failures-evil、错误形状、..、绝对/跨盘、root/sha/leaf junction 内外、注入 realpath 逃逸、spy 零 rm 调用）。

## fixtures

全部通用合成夹具位于 `fixtures/`：

- `fixtures/eval-case-v2/{cases/*.json,device-natural/routes.json}`：通用设备能力域合成 case/状态夹具；工作包编号/水务业务标签已泛化为通用合成设备/传感器/控制器/执行器描述（工具名 `device.list/device.add` 作为通用能力域名保留）。
- `fixtures/eval-harness-capset/{capset.json,bindings/*.json,tools/*.json}`：最小离线设备查询/新增能力集。
- `fixtures/fake-server-fails.mjs`：runner 失败路径探针子进程（不读写产品 dist）。

运行时不读取旧 `scripts/test/fixtures`；核心默认 fixture 路径由模块位置推导（`runtime/{harness,case-v2,l3-live}.mjs`）。外部业务资产不在此目录、不改 `capset-water`；真实 capset 需显式 env/参数。

## live 独立入口

`pnpm eval:selftest:live` 同时跑新 selftest + `runner.live.mjs`；live runner 只读取显式 `MODEL_BASE_URL/MODEL_API_KEY/MODEL_ID`，不加载隐式环境脚本。无模型变量时只有 live runner 用例显式 skip（离线运行不会触网/模型）；默认 `pnpm eval:selftest` 不包含它。live R2 仅在显式本地 `LODESTAR_EVAL_LEGACY_FAILURE_DUMP=1` 下写真实 repo `.local/task/evals/failures` 的安全 7 文件，并在 t.after 通过 `live-failure-cleanup.mjs` 安全清理本次目录（仅固定形状 `<sha>/<caseId>-<hex>` 的直接子目录、逐段 lstat + realpath containment，非法目标不调用 rm、不外抛）；其余 live 证据只经 `createLiveEvidenceWriter` 写 `.local/evidence/v41-eval-l3-live` 的 containment/脱敏/限额安全根。
