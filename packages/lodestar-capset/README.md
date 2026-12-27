# @eosway/lodestar-capset

编写能力集的开发套件：`defineTool` / `defineResolver`、契约校验与脚手架模板。

## 入口与职责（P02-50 Capset A1）

- 根入口 `@eosway/lodestar-capset` 是纯定义/编译/结构校验/严格输入输出验证/queryDefaults/enumLabels/dataScope/labels/registry（`ToolRegistry`、`ToolRegistryView`、`RegisteredTool` 与全部编译产物类型）入口，不读文件，不依赖 `@eosway/lodestar-runtime`、server、control 或 persistence。
- `@eosway/lodestar-capset/node` 是唯一的文件 I/O 入口，导出 `loadCapset` 与 `LoadCapsetOptions`；保留原目录装载、成员展开、optional 诊断、standalone verify 失败和错误 issues/source/reason/dataScopes 语义。加载仍由宿主（server/tooling）调用。
- 从 `@eosway/lodestar-runtime` / `@eosway/lodestar-runtime/node` 迁移旧 Capset 入口的调用方，见本包 CHANGELOG 的 breaking migration 表；旧入口不提供兼容 shim。
