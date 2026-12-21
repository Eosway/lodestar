# Eosway Lodestar｜航标

> 黎明航道，以标定向；译言为事，循规而行

Eosway Lodestar 是面向传统管理系统的**非侵入式自然语言任务代理执行层**。  
它承接用户自然语言描述，解析并映射为标准化业务任务，在调用下游业务系统前完成权限范围判定、审批确权、高危动作拦截；调用后执行结果核验，全程生成可追溯审计纪事。

Lodestar 定位是治理与翻译层，而非业务底座：业务规则、数据模型、原有页面保持不变。人工操作、批量导入、Lodestar Agent 共用统一业务 API，保证行为一致性；移除 Lodestar 不会破坏原有系统。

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

## Workspace 命令

```bash
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run test:unit
pnpm run build
pnpm run test:contract
pnpm run test:integration
pnpm run check:wire-codes
pnpm run test # 本地显式聚合：test:unit → build → test:contract → test:integration（不含 eval）
pnpm run eval:selftest # 默认离线自测，需先 build
pnpm run test:tarball # 仅发版追加的六包打包 smoke
pnpm run sweep
pnpm run format
```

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
