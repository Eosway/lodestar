# selftest

`node:test` 离线 v2 守卫/行为自测；入口 `pnpm eval:selftest`（`node --test "tools/eval/selftest/**/*.test.mjs"`）。v0.4.3 已移除旧 v1 runner/gate/stub/baseline/failure-dump 专属测试与 `runner.live.mjs`；当前仅保留 v2 行为与安全锚点：case-v2、fixture-v2、evidence-v2、harness、judge、l3、l3-live（含 migrated G4/G9/G5）、loopback、boundaries、cli、wait-form-context。

## build 前置

`dist-gate.mjs assertEvalDistReady()` 要求 server/runtime/spec dist 存在且不早于 src；缺失/陈旧硬失败并提示 `pnpm build`，不自动 build、不 skip。默认离线测试不触真实模型/外网；真实 L3 live 仅显式 `eval:l3:*`（需 `MODEL_*`）。

## fixtures

- `fixtures/eval-case-v2/**`：v2 合成 cases/capset。
- `fixtures/eval-harness-capset/**`：离线 harness 最小 capset。
- `fixtures/eval-wait-form-context/**`：v43b wait-form receipt capset/cases。
- `fixtures/README.md`：通用合成夹具说明。业务夹具在外部 `capset-water/evals`，v2-only。

旧 `actions/baseline/gate/lint/runner/stub/legacy-failure-*` 测试已随旧 v1 功能删除；共享 helper import 已迁到 canonical `evidence/shared`、`runtime/loopback`、`runtime/recording-gateway`、`runtime/shared`、`runtime/stub-v2`；无旧 fallback。`boundary-guard` 只保留 v2 层/产品/动态加载/H1/产品边界守卫。
