# Lodestar eval（内部评测工具链）

`@eosway/lodestar-eval` 是 Lodestar 的私有、内部、不发布的 Node ESM 包，只承载离线评测 CLI、判分、回环驱动与证据策略。它不提供常驻服务，不进入 npm 发布或 tarball 六包链，也不允许被任何产品包依赖。

## P1a 边界

- `package.json`：`private: true`、`type: "module"`；**不定义** `test` / `build` / `test:unit` / `test:contract` / `sweep` 等会被根 `pnpm -r --if-present` 递归执行的脚本。
- 本阶段只建骨架、守卫与 legacy writer 接口；不加入 workspace、不写 lockfile、不改根脚本或旧 `scripts/**`。依赖与转发在 P1b/P2 另行落卡。
- JS-only，无 `tsconfig.test.json`；自测放 `selftest/`，直接用 `node --test tools/eval/selftest/*.test.mjs` 运行，不依赖 workspace 链接或产品构建。

## 目录与依赖方向

```text
cli/       argv/env 解析、命令分发、退出码、stdout/stderr
domain/    纯内存规则：case/fixture 模型、judge、统计、verdict
runtime/   回环 harness、脚本化模型/网关、HTTP/SSE 编排、端口
adapters/  唯一允许接触产品公开入口 / @eosway/lodestar-server/testing / HTTP 的薄适配层
evidence/  v2 证据策略、脱敏、摘要与写盘边界
legacy/v1/ 冻结的 v1 实现；legacy 失败留证 writer 只归这里
selftest/  node:test 守卫、自测与通用合成夹具
```

允许的依赖方向与硬约束（`selftest/boundaries.test.mjs` 用机器守卫）：

1. `cli → cli/domain/runtime/adapters/evidence/legacy`；`legacy/v1` 只能被 `cli/legacy/**` 的 legacy 命令路径 import，普通 v2 命令不得 import legacy。
2. `runtime → domain/evidence/adapters/runtime`；不得 import `cli`、`legacy`、`selftest`，也不得直接 import 产品包。
3. `adapters` 是唯一允许 import 产品的位置：只允许产品公开入口与 `@eosway/lodestar-server/testing`，不补 server 根入口，不允许 `/src`、`/dist` 子路径；产品代码不得依赖或 import `@eosway/lodestar-eval`。
4. `domain` 是纯内存层：不 import `fs`/`net`/`child_process` 等 I/O 或被禁止的运行时，只允许包内 `domain/**` 与纯工具 `node:util`/`node:crypto`；也不得 import legacy 或证据 writer。
5. `evidence` 不 import legacy、adapters、产品源码或 runtime/cli；仅允许 `evidence/**`、`domain/**` 与 Node 标准库。
6. `selftest` 通过相对路径测试包内模块与 Node 标准库；不得 import 产品 `src`，不得用 workspace 链接或真实模型/外网。
7. 任何层都禁止 `apps/server/src/**`、产品 `src`/`dist` 的相对路径 import，禁止解析到包外的相对 import，禁止非字面量动态 `import(...)`/`require(...)` 绕过静态扫描。
8. `legacy/v1/failure-writer.mjs` 是失败留证的唯一归属；v2 核心、evidence、runtime、adapters、domain 均不得 import 它。默认禁用；是否落盘只由显式本地 legacy 开关与调用参数决定。

## 命令

```sh
node --test tools/eval/selftest/*.test.mjs
```

当前为 P1a（含 H1/S1/M1/M2/M3 修复）：私有包骨架、静态/隔离守卫（覆盖全部可执行 JS/TS 扩展；模板 `${...}` 递归扫描；成员/间接动态加载 fail-closed）与 `legacy/v1` 失败留证 writer（默认禁用；强制要求 enabled gate 结果；日志/路径先脱敏后有界截断）。`legacy/v1/` 之外的 v2 内核、CLI 命令与旧脚本转发仍待 P1b/P2；旧的 `scripts/lib/eval-runner.mjs` 直接写路径在 P2 封口前仍是未关闭风险。
