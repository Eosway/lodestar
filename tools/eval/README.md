# Lodestar eval（内部评测工具链）

`@eosway/lodestar-eval` 是 Lodestar 的私有、内部、不发布的 Node ESM 包，承载离线评测 CLI、判分、回环驱动与证据策略。它不提供常驻服务，不进入 npm 发布或 tarball 六包链，也不允许被任何产品包依赖。

## P2 状态

- 已接入 workspace（`tools/*`）：`private: true`、`type: "module"`，仅依赖 `@eosway/lodestar-server` / `@eosway/lodestar-runtime` / `@eosway/lodestar-spec` 三个 `workspace:*` 包；不定义 `test` / `build` / `test:unit` / `test:contract` / `sweep` 等会被根 `pnpm -r --if-present` 递归执行的脚本。
- JS-only，无 `tsconfig.test.json`、无 `test/`；自测放 `selftest/`，显式入口 `pnpm run eval:selftest:tools`（`node --test "tools/eval/selftest/**/*.test.mjs"`）。其中 D2 adapter 测试需 P0 `pnpm build` 生成的 `apps/server/dist/testing.js`；旧 `pnpm eval:selftest` 仍跑 `scripts/test/**` 作行为对照。
- P2 已迁入 v2 内核、D2 adapter、legacy/v1（冻结）与 CLI；旧 `scripts/eval.mjs`、`scripts/eval-baseline.mjs`、`scripts/lib/eval-*.mjs` 只是薄 re-export/CLI 转发 shim。根 `eval:*` 仍指向旧 shim，P4 再切换。
- 旧 failure dump 直接写路径已删除：旧 runner 仅经 `legacy/v1/failure-dump-gate.mjs`（默认/CI 禁用）+ 安全 writer 写盘；默认失败不探测 fs、不建目录、不改变判分/退出码。仍需 security-review delta 最终核验。

## 目录与依赖方向

```text
cli/         新旧兼容 CLI 入口（cli/index.mjs）；具体命令在 cli/legacy/index.mjs
domain/      domains、judge(v2)、l3 统计、fixture-v2 校验（纯内存）
runtime/     回环 harness、loopback、stub-v2、case-v2 executor、recording gateway、l3-live
adapters/    d2-runtime：唯一接触产品公开入口的薄适配层
evidence/    evidence-v2、shared 脱敏/摘要/路径守卫
legacy/v1/   冻结 v1：runner/gate/stub/baseline/旧证据 writer 与默认禁用失败 writer
selftest/    node:test 守卫、D2/runner 集成测试与合成夹具
```

机器守卫（`selftest/boundary-guard.mjs` / `boundaries.test.mjs`）：

1. `domain` 纯内存：只允许 `domain/**` 与 `node:util`/`node:crypto`。
2. `evidence` 只允许 `evidence/**`、`domain/**` 与 Node 标准库；禁止 legacy/adapters/runtime/cli/产品。
3. `runtime` 只允许 `runtime/domain/evidence/adapters`；**不得 import legacy/v1 或产品包**。
4. `adapters` 是唯一可 import 产品的位置：仅公开 root/子路径与 `@eosway/lodestar-server/testing`，禁止 server 根入口、`/src`、`/dist` 子路径与自引用；`d2-runtime.mjs` 只用 `startInProcessRuntime`、runtime 公开 `createFetchTransport/loadCapset`。
5. `legacy/v1` 冻结自持，只可向下依赖共享 `domain/runtime/evidence`；**v2 核心（runtime/evidence/domain/adapters/cli 非 legacy 路径）不得 import legacy**；`legacy/v1` 只能被 `cli/legacy/**` 引入。
6. 所有层禁止相对产品 `apps|packages` 路径、包外相对 import、绝对/file URL；H1 模板 `${...}` 插值递归、成员 createRequire/require、getBuiltinModule、间接 eval/Function/constructor、非字面量动态入口一律 fail-closed；扫描全部可执行 JS/TS 扩展（跳过 node_modules）。
7. `legacy/v1/failure-writer.mjs` 是失败留证唯一 writer；调用前必须取得真实 gate 的 enabled 结果。

## 命令

```sh
pnpm build
pnpm run eval:selftest:tools
pnpm eval:selftest
node tools/eval/cli/index.mjs --help
```

真实模型/L3 live 仍不在本波离线验证范围；P3 处理旧 selftest/fixtures 迁移、DIST_SKIP/macOS realpath；P4 切换根 `eval:*`、最终安全复核/验收。
