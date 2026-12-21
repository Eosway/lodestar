# 服务外壳的 pi 台账

本目录由 `@eosway/lodestar-server` 自行管理，记录服务层对 `@earendil-works/pi-*` 的使用。

引擎侧的台账在 `packages/lodestar-runtime/fixtures/pi-surface/`。两者的关系是：**清单各自一份，检查器共用一份**——两个包对同一个上游的依赖面不同，`knownRuntimeExports` 快照不能共用；但校验逻辑只有一份，本目录的 `test/contract/pi-surface.test.ts` 以相对路径引用引擎侧的 `ledger.ts`。`fixtures/` 不进 `dist`、不随包发布，跨包相对 import 是有意的。

## 分工

| 层              | 用 pi 的什么                           | 文件           |
| --------------- | -------------------------------------- | -------------- |
| 引擎（runtime） | 接口：`Agent`、`AgentTool`、`StreamFn` | `src/loop/*`   |
| 服务（server）  | 实现：provider、`Model` 构造           | `src/model.ts` |

引擎只认 `StreamFn` 这个契约，不知道模型从哪来；服务负责把它装配出来。

## 允许的落点

| 文件                  | 允许的 pi 用法                                               |
| --------------------- | ------------------------------------------------------------ |
| `src/model.ts`        | `createModels`、`openaiProvider`、`Model`、`Api`、`StreamFn` |
| `src/agent-runner.ts` | `StreamFn`、`Api`、`Model`（均只作类型，用于 runner 选项）   |
| `src/dev/smoke.ts`    | `Context`（仅用于连通性测试）                                |

## 模型装配的边界

`createModelService` 只做三件事：注册 provider、组装 `Model`、绑定 `streamFn`。

它**不**做：解析自然语言、选工具、判断权限、做降级链、读环境变量。密钥与地址由调用方传入。

## 升级流程

```bash
pnpm install
pnpm --filter @eosway/lodestar-server run test:contract:source
```

校验项与引擎侧一致：越界引用、禁止符号、落点缺失、上游导出移除、版本漂移。

## 与引擎台账的约定

两侧各自维护 `knownRuntimeExports` 快照。上游升级时两边都会报「版本 X → Y」，需要分别更新——这是有意为之：两个包对同一个上游的依赖面不同，不能共用一份快照。

## 先登记，后使用

新增 pi 用法时：先在 `pi-surface.json` 的 `symbols` 里登记，再写代码。`test:contract` 会验证登记与落点是否一致。
