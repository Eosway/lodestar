# pi 使用台账

本目录由 `@eosway/lodestar-runtime` 自行管理，记录本包对 `@earendil-works/pi-*` 的全部使用。

- `pi-surface.json` —— 机器清单：符号、落点、状态、上游导出快照
- `ledger.ts` —— 纯契约检查：边界、落点、禁止符号、导出 diff
- `test/contract/pi-surface.test.ts` —— vitest contract project 入口

运行方式：

```bash
pnpm --filter @eosway/lodestar-runtime run test:contract:source
```

## 1. 边界契约

三条，不得突破：

1. **pi 只负责循环。** 模型调用、多轮工具调用、事件流交给 pi。
2. **治理只在一处。** 权限、状态、粒度、核验、审计全部在 `runTool` 内完成，pi 侧不承载任何策略。
3. **不注册 hooks。** `beforeToolCall` / `afterToolCall` / `convertToLlm` / `transformContext` 一律不用。

为什么：钩子可以被宿主替换，策略一旦放进去就会出现「有的规则在钩子里、有的在 `runTool`」的双通道，绕过路径随之产生。`runTool` 是唯一入口，测试也围绕它写。

## 2. 归属

目前**只有本包**依赖 pi。`lodestar-spec`、`lodestar-core`、`lodestar-capset` 均无 pi 依赖，且校验脚本会阻止它们引入。

如果将来其他包需要 pi，应建立自己的 `fixtures/<name>/` 清单，而不是共用本目录的清单——但**检查器共用**：`@eosway/lodestar-server` 就是这么做的（自有 `apps/server/fixtures/pi-surface/pi-surface.json`，以相对路径引用本目录的 `ledger.ts`）。`fixtures/` 不进 `dist`、不随包发布，跨包相对 import 是有意的。

## 3. 依赖锁定

| 包                              | 版本  | 角色               | 写法     |
| ------------------------------- | ----- | ------------------ | -------- |
| `@earendil-works/pi-agent-core` | 1.8.0 | 多轮循环与工具调用 | 精确版本 |
| `@earendil-works/pi-ai`         | 1.8.0 | 模型接入与流式输出 | 精确版本 |

两个包都标注为实验性、迭代快，因此不使用 `^`。

## 4. 符号清单

| 包              | 符号           | 形态     | 状态   | 用途                          |
| --------------- | -------------- | -------- | ------ | ----------------------------- |
| `pi-agent-core` | `Agent`        | class    | 使用中 | 驱动多轮工具调用循环          |
| `pi-agent-core` | `AgentTool`    | type     | 使用中 | pi 侧的工具描述形状           |
| `pi-agent-core` | `StreamFn`     | type     | 使用中 | 模型流函数签名                |
| `pi-ai`         | `Model`        | type     | 使用中 | 模型描述对象                  |
| `pi-ai`         | `Api`          | type     | 使用中 | 模型 API 泛型参数             |
| `pi-ai`         | `createModels` | function | 计划中 | 构建模型集合                  |
| `pi-ai`         | `Models`       | type     | 计划中 | 模型集合类型                  |
| `pi-agent-core` | `AgentEvent`   | type     | 计划中 | 循环事件，转换为运行时事件    |
| `pi-durable`    | `Harness`      | class    | 计划中 | 持久任务与崩溃恢复（Phase 2） |

完整字段（含影响面与可替换性）见 `pi-surface.json`。

## 5. 禁止使用

| 符号               | 用途         | 为什么禁止                               |
| ------------------ | ------------ | ---------------------------------------- |
| `beforeToolCall`   | 调用前钩子   | 会把策略拆到两处，造成绕过路径           |
| `afterToolCall`    | 结果改写钩子 | 同上；审计必须在 `runTool` 内写          |
| `convertToLlm`     | 消息转换     | 当前无自定义消息类型，引入即增加心智负担 |
| `transformContext` | 上下文裁剪   | 压缩属于 Phase 2，届时单独评估           |

需要使用时，先改本目录的两份文件，再改代码——不允许先改代码。

## 6. 落点文件

| 文件                       | 允许的 pi 用法                      |
| -------------------------- | ----------------------------------- |
| `src/loop/create-agent.ts` | `Agent`、`StreamFn`、`Model`、`Api` |
| `src/loop/tool-adapter.ts` | `AgentTool`                         |
| `test/loop.test.ts`        | 测试替身，仅构造假对象              |

除上述文件外，本包任何位置 import `@earendil-works/*` 都会被 contract test 拒绝。

## 7. 上游升级流程

```bash
# 1. 改 package.json 中的精确版本
# 2. 重新安装
pnpm install

# 3. 跑契约测试
pnpm --filter @eosway/lodestar-runtime run test:contract:source

# 4. 跑测试
pnpm --filter @eosway/lodestar-runtime run test:unit
pnpm --filter @eosway/lodestar-runtime run test:contract:source
pnpm --filter @eosway/lodestar-runtime run test:integration
```

契约测试失败时报告 problems；`新增运行时导出` 只作为 notes，不导致失败：

| 输出              | 含义             | 处理                                                         |
| ----------------- | ---------------- | ------------------------------------------------------------ |
| `新增运行时导出`  | 上游提供了新能力 | 评估是否需要，决定是否登记为 planned                         |
| `移除运行时导出`  | 上游删除了 API   | 必须处理，否则视为失败                                       |
| `版本 X → Y`      | 版本与台账不一致 | 更新 `pi-surface.json` 的 `version` 与 `knownRuntimeExports` |
| `越界引用 pi`     | 出现了新的落点   | 要么挪进允许文件，要么更新 `allowedFiles`                    |
| `其他包引入了 pi` | 依赖泄漏到别的包 | 撤回，或由那个包建立自己的台账                               |
| `出现禁止符号`    | 用了被禁的钩子   | 撤回，或先改台账                                             |

## 8. 机器清单字段

| 字段                             | 说明                                           |
| -------------------------------- | ---------------------------------------------- |
| `owner`                          | 台账归属包                                     |
| `packages[].version`             | 台账记录的上游版本，与实际安装版本不一致即报错 |
| `packages[].knownRuntimeExports` | 登记时的运行时导出快照，用于升级时做 diff      |
| `boundary.allowedFiles`          | 生产代码中允许出现 pi 的文件（包内相对路径）   |
| `boundary.allowedTestFiles`      | 测试中允许构造 pi 替身的文件                   |
| `symbols[].status`               | `used` / `planned` / `forbidden`               |
| `symbols[].usedAt`               | 使用该符号的文件，`used` 状态必填              |
| `symbols[].impact`               | 上游变更时的影响面                             |
| `symbols[].replaceable`          | 换成自研实现的成本                             |

## 9. 新增 pi 能力时的步骤

1. 在 `symbols` 里加一条，状态先写 `planned`；
2. 实现后改为 `used`，补 `usedAt`；
3. 如果引入新的落点文件，加进 `boundary.allowedFiles`；
4. 跑 `test:contract`。

顺序不能反：**先登记，后使用**。
