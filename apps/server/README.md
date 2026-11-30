# @eosway/lodestar-server

可部署的服务外壳：模型装配、HTTP 路由与 SSE 推送。

## 模型连通性测试

必需三个参数：接口地址、密钥、模型名称。

```powershell
$env:MODEL_BASE_URL="https://your-gateway/v1"
$env:MODEL_API_KEY="sk-..."
$env:MODEL_ID="your-model"
pnpm --filter @eosway/lodestar-server run smoke
```

可选参数：

| 变量                                               | 用途                                                 | 默认                |
| -------------------------------------------------- | ---------------------------------------------------- | ------------------- |
| `MODEL_PROMPT`                                     | 提问内容                                             | 用一句话介绍你自己  |
| `MODEL_REASONING`                                  | 模型是否支持推理，`true` 时 pi 的 thinkingLevel 生效 | 关                  |
| `MODEL_CONTEXT_WINDOW`                             | 上下文窗口                                           | 128000              |
| `MODEL_MAX_TOKENS`                                 | 最大输出 token                                       | 8192                |
| `MODEL_COST_INPUT` / `MODEL_COST_OUTPUT`           | 每百万 token 单价                                    | 0（成本统计不可用） |
| `MODEL_COST_CACHE_READ` / `MODEL_COST_CACHE_WRITE` | 缓存读写单价                                         | 0                   |

单价不给时 `usage.cost.total` 恒为 0，成本治理无法生效。

## 契约

`/v1/chat/completions`（OpenAI 兼容，`stream: true`）即可，无需自定义协议。

## 分工

| 层                                 | 职责                                         |
| ---------------------------------- | -------------------------------------------- |
| `src/model.ts`                     | provider 注册、`Model` 构造、`StreamFn` 绑定 |
| 引擎（`@eosway/lodestar-runtime`） | 只接收 `StreamFn`，不关心模型来源            |

pi 的使用登记见 `fixtures/pi-surface/`。

## 启动服务

除模型参数外，还需要能力集目录和业务后端地址：

```powershell
$env:CAPSET_DIR="D:\path\to\water-alarm-capset"
$env:BACKEND_BASE_URL="https://your-backend"
$env:PORT="8080"
pnpm --filter @eosway/lodestar-server run start
```

能力集目录结构：

```text
capset.json
tools/*.json
bindings/*.json
```

`capset.json` 的 `capabilities` 是唯一暴露清单：未声明的工具、声明支持但没有工具、缺少同名绑定都会让启动直接失败，并打印文件名与 JSON 路径。
