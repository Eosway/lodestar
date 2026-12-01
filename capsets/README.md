# 能力集

本目录只承载**约定说明**，不承载任何行业资产。

## 为什么不放资产

能力集是客户与行业的私有资产：包含真实接口地址、字段名、权限串与业务规则。它们保存在独立的私有仓库里，不随内核仓库公开。

因此：

- 本仓库不包含 `capset.json`、`tools/`、`bindings/` 等资产文件；
- 不使用 submodule：公开仓库的 `.gitmodules` 会写出私有仓地址与提交 SHA，外部既无法克隆，又能看到私有仓的存在与版本；
- 资产在部署时挂载，由 `CAPSET_DIR` 指向具体能力集目录。

## 资产仓库的目录约定

私有资产仓库内部按「行业 → 能力集」组织：

```text
<asset-repo>/            例如 capset-water
├── README.md
└── <capset>/            例如 alarm
    ├── capset.json
    ├── tools/*.json
    └── bindings/*.json
```

一个能力集是自包含的交付单元：清单、工具契约、接口绑定三件套齐全才能装载。

## 挂载

```bash
CAPSET_DIR=/path/to/<asset-repo>/<capset>
```

`CAPSET_DIR` 必须指向能力集目录本身（含 `capset.json`），而不是资产仓库根目录。当前内核一个进程只装载一个能力集。

## 离线校验

```bash
node scripts/validate-capset.mjs /path/to/<asset-repo>/<capset>
```

该命令只做 JSON 契约与交叉校验，不连接后端，也不需要模型配置。

## 约束

- 资产不声明对 `@eosway/lodestar-*` 的 npm 依赖，从模块解析层面就 import 不到内核。
- 工具契约描述业务语义，接口地址与参数映射只写在 `bindings/`。
- 已声明但暂不具备的能力写进 `capabilities.missing`，并注明卡在 backend / gateway / frontend。
