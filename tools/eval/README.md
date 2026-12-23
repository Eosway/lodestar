# Lodestar eval（内部 v2-only 评测工具链）

`@eosway/lodestar-eval` 是私有、内部、不发布的 Node ESM 包，只承载 v2 离线/实时评测、CLI、判分、回环驱动与证据策略；不进入 npm 发布/tarball 六包链，产品包不得依赖它。旧 v1 runner/gate/stub/baseline/failure dump、旧 CLI 分支与旧 `scripts/eval*` shim 已在 v0.4.3 移除，不保留兼容。

## 结构

```text
cli/          v2-only CLI（index.mjs）：--lint / cases-v2 / harness / l3 / l3-recover
domain/       纯内存 domains、judge(v2)、l3 统计、fixture-v2 校验
runtime/      harness、loopback、stub-v2、case-v2 executor、recording gateway、l3-live
adapters/     d2-runtime：唯一接触产品公开入口的薄适配层
evidence/     evidence-v2、shared 脱敏/摘要/路径守卫
selftest/     node:test 离线 v2 守卫/行为自测
```

`runtime/{case-v2,loopback,recording-gateway,shared,stub-v2}`、`evidence/shared`、`domain/fixture-v2` 是 canonical 共享模块；没有 legacy fallback。`pnpm eval:selftest` 要求 fresh dist（`dist-gate.mjs` 缺失/陈旧硬失败，不 build/不 skip）。

## 命令

```sh
pnpm build
pnpm eval:selftest                 # D3 第9条，仅 v2 selftests
pnpm eval:lint                     # 只接受 v2 cases/fixtures
pnpm eval:harness                  # v2 离线回环矩阵
pnpm eval:harness:plan             # 只打印 L3 profile，不联网
pnpm eval:l3:fast                  # 显式真实模型 L3，需 MODEL_* 与 fresh dist
node tools/eval/cli/index.mjs l3-recover --evidence <rawDir>
```

`MODEL_BASE_URL/MODEL_API_KEY/MODEL_ID` 只从显式环境读取；不读取隐式 env 文件；`eval:selftest` 不触真实模型/外网。资产夹具在独立 `capset-water/evals`，v2-only lint 不接受旧 v1 case/fixture。

## 层守卫

`selftest/boundary-guard.mjs`/`boundaries.test.mjs` 保留：domain 纯内存（util/crypto）；evidence 仅 evidence/domain/Node；runtime 仅 runtime/domain/evidence/adapters；adapters 唯一可 import 产品公开入口；产品包不得依赖 eval；禁止相对产品路径/包外相对 import/绝对/file URL、动态加载/H1 模板逃逸；manifest private/ESM/无递归脚本；tarball/release 不含 eval。legacy/v1 层与旧 failure-dump env/flag 规则随旧功能移除，其余规则不放宽。
