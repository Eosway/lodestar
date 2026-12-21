# Lodestar eval（内部评测工具链）

`@eosway/lodestar-eval` 是 Lodestar 的私有、内部、不发布的 Node ESM 包，承载离线评测 CLI、判分、回环驱动与证据策略。它不提供常驻服务，不进入 npm 发布或 tarball 六包链，也不允许被任何产品包依赖。

## P3 状态

- 已接入 workspace（`tools/*`）：`private: true`、`type: "module"`，依赖 `@eosway/lodestar-runtime` / `@eosway/lodestar-server` / `@eosway/lodestar-spec` 三个 `workspace:*`；无 `test`/`build`/`sweep` 递归 scripts、无 `tsconfig.test.json`。
- **selftest 已全部迁到 `tools/eval/selftest/**/*.test.mjs`**（305 项既有行为/安全 + P3 新增 canonical alias/dist-gate/祖先 junction 负例 = 310）；根 `pnpm eval:selftest` 指向新目录，旧 `scripts/test/eval-*` 已删除，旧 `scripts/eval.mjs`/`scripts/eval-baseline.mjs`/`scripts/lib/eval-*.mjs` 仍为薄 shim（P4 最终切换/清理）。
- **build 前置硬失败，无静默 skip**：需要 dist 的用例调用 `selftest/dist-gate.mjs`，缺 `apps/server/dist/{index,main,testing}.js`、runtime/spec dist 或 server/runtime/spec src 比 dist 新时直接非零失败并提示 `请先运行 pnpm build`；不自动 build、不写 dist、不 skip。`pnpm build` 后运行 `pnpm eval:selftest`（或显式一键 `pnpm eval:selftest:with-build`，它先 build 再 eval:selftest，不改变 `eval:selftest` 自身语义）。`eval:selftest:tools` 保留为新目录同目标别名。
- `eval:selftest:live` 是新 selftest + `tools/eval/selftest/runner.live.mjs` 的显式独立入口：不读任何隐式环境脚本，只从显式 `MODEL_BASE_URL/MODEL_API_KEY/MODEL_ID` 读取；缺少模型三件套时只有 live runner 的用例显式 skip，默认 `eval:selftest` 不加载它、不触真实模型/外网/凭据。旧 `LODESTAR_EVAL_SELFTEST_OFFLINE` 假绿分支已删除。
- P2 已迁入 v2 内核、D2 adapter、legacy/v1（冻结）与 CLI；旧 failure dump 直写已删除，默认/CI 失败 0 探测/0 写，仅显式本地 gate + 安全 writer；P2 的 H1/G1/M1/O-1 已放行（103/123 delta）。根 `eval:lint/fast/full/l3*/harness*` 仍走旧 shim（P4 再切新 CLI）；旧 eval 的硬编码 `D:\Code...`/env.ps1 提示已移除，缺少模型/资产清晰报错。
- `tools/eval` 核心默认 fixture 路径均从模块位置推导，不依 cwd、不指向旧 `scripts/test`：通用合成夹具在 `tools/eval/selftest/fixtures/`（`eval-harness-capset` 设备查询/新增能力集与 `eval-case-v2` 合成案例/状态夹具）；旧业务工作包编号/水务设备标签已泛化为通用传感器/控制器/执行器描述，不改外部资产仓。真实 capset 可通过 `LODESTAR_EVAL_CAPSET` 或 CLI/options 显式提供。

## 目录与依赖方向

```text
cli/         新旧兼容 CLI 入口（cli/index.mjs）；具体命令在 cli/legacy/index.mjs
domain/      domains、judge(v2)、l3 统计、fixture-v2 校验（纯内存）
runtime/     回环 harness、loopback、stub-v2、case-v2 executor、recording gateway、l3-live、路径规范化
adapters/    d2-runtime：唯一接触产品公开入口的薄适配层
evidence/    evidence-v2、shared 脱敏/摘要/路径守卫
legacy/v1/   冻结 v1：runner/gate/stub/baseline/旧证据 writer 与默认禁用失败 writer
selftest/    node:test 守卫/迁移自测、dist-gate、D2/runner/failure 集成与 fixtures/
```

机器守卫（`selftest/boundary-guard.mjs` / `boundaries.test.mjs`）：

1. `domain` 纯内存：只允许 `domain/**` 与 `node:util`/`node:crypto`。
2. `evidence` 只允许 `evidence/**`、`domain/**` 与 Node 标准库；禁止 legacy/adapters/runtime/cli/产品。
3. `runtime` 只允许 `runtime/domain/evidence/adapters`；不得 import legacy/v1 或产品包。
4. `adapters` 唯一可 import 产品：仅公开 root/子路径与 `@eosway/lodestar-server/testing`，禁止 server 根入口、`/src`、`/dist`、自引用。
5. `legacy/v1` 只可依赖 legacy 自身或精确共享白名单（`domain/{domains,fixture-v2}`、`runtime/{loopback,stub-v2,recording-gateway,shared}`、`evidence/shared`）；v2 核心不得 import legacy；legacy 只可从 `cli/legacy/**` 引入。
6. 所有层禁止相对产品路径、包外相对 import、绝对/file URL；H1 模板插值/成员动态加载 fail-closed 未放宽；扫描全部可执行 JS/TS 扩展（跳过 node_modules）。
7. legacy failure writer 唯一，必须经真实 host CI 合并且 enabled 的 gate。

## 命令

```sh
pnpm build
pnpm eval:selftest
pnpm run eval:selftest:with-build   # 显式先 build 再 selftest
pnpm run eval:selftest:tools        # 同目标别名
pnpm eval:selftest:live             # 显式 live runner；无 MODEL_* 时 live 用例 skip，不触网
node tools/eval/cli/index.mjs --help
```

真实模型/L3 live 仍不在离线验证范围；P4 处理根 `eval:*` 全切新 CLI、旧 shim 清理、最终安全复核/verifier。macOS 实机 CI 属 Phase 5，本包提供 OS 无关 canonical containment 与 junction 对称路径分支测试，不宣称 macOS CI 已绿。
