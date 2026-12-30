# Eosway Lodestar｜航标

> 黎明航道，以标定向；译言为事，循规而行

Eosway Lodestar 是面向传统管理系统的**非侵入式自然语言任务代理执行层**。  
它承接用户自然语言描述，解析并映射为标准化业务任务，在调用下游业务系统前完成权限范围判定、审批确权、高危动作拦截；调用后执行结果核验，全程生成可追溯审计纪事。

Lodestar 定位是治理与翻译层，而非业务底座：业务规则、数据模型、原有页面保持不变。人工操作、批量导入、Lodestar Agent 共用统一业务 API，保证行为一致性；移除 Lodestar 不会破坏原有系统。

> **0.4.3 首发范围**：部署使用 `LODESTAR_WRITE_TOOLS=off`，只开放查询类工具，仅支持新库或无未决写的当前 v3 库；设备新增/删除等远端业务写、写入审批与写后回查不启用。Lodestar 本地治理数据库仍会记录任务状态、审计与回执。

## 仓库结构

| 目录                        | 包名                       | 说明                                           |
| --------------------------- | -------------------------- | ---------------------------------------------- |
| `packages/lodestar-spec`    | `@eosway/lodestar-spec`    | 契约层：schema / 类型 / 事件 / 错误码，零依赖  |
| `packages/lodestar-core`    | `@eosway/lodestar-core`    | 纯规则层：语义、授权、组合、状态迁移、审计模型 |
| `packages/lodestar-runtime` | `@eosway/lodestar-runtime` | 有状态执行引擎：生命周期、工具总线、模型调用   |
| `packages/lodestar-capset`  | `@eosway/lodestar-capset`  | 能力集开发套件                                 |
| `packages/lodestar-client`  | `@eosway/lodestar-client`  | 框架无关的协议客户端                           |
| `packages/lodestar-vue`     | `@eosway/lodestar-vue`     | Vue 3 composables + headless 小组件            |
| `packages/lodestar-cli`     | `@eosway/lodestar-cli`     | 命令行工具                                     |
| `apps/server`               | `@eosway/lodestar`         | 可部署的服务外壳                               |

## 开发环境

- `pnpm@12`
- Node ≥ 22.19
- `typescript ^6`
- `vite ^8` / `vitest ^5`

## 质量门禁

D3 固定门禁与发布门禁以 [docs/quality-gates.md](./docs/quality-gates.md) 为准（机器事实源：`scripts/d3-gates.manifest.json`，由 `node scripts/check-d3-gates.mjs` / `pnpm typecheck` 自动校验）。其他开发命令见根 `package.json` 的 `scripts`。

本地聚合：`pnpm run test` = `test:unit → build → test:contract → test:integration`（不含 eval；固定门禁与发版清单以 canonical 文档为准）。

## 文档

| 位置                                                                   | 内容                   |
| ---------------------------------------------------------------------- | ---------------------- |
| [`docs/README.md`](./docs/README.md)                                   | 文档导航               |
| [`docs/product/overview.md`](./docs/product/overview.md)               | 产品定位与适用边界     |
| [`docs/product/capabilities.md`](./docs/product/capabilities.md)       | 能做到什么、做不到什么 |
| [`docs/product/getting-started.md`](./docs/product/getting-started.md) | 接入前置条件与典型交互 |
| [`docs/product/governance.md`](./docs/product/governance.md)           | 使用中的治理体验       |

## License

[Apache-2.0](./LICENSE). Free for use, modification, distribution.

_**Commercial licenses available for OEM, white-label, dedicated support and redistribution. Contact us for commercial terms.**_
