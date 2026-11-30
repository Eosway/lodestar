# @eosway/lodestar-server

可部署的服务外壳：模型装配、HTTP 路由与 SSE 推送。

## 模型连通性测试

只需三个参数：接口地址、密钥、模型名称。

```powershell
$env:MODEL_BASE_URL="https://your-gateway/v1"
$env:MODEL_API_KEY="sk-..."
$env:MODEL_ID="your-model"
pnpm --filter @eosway/lodestar-server run smoke
```

可选 `MODEL_PROMPT` 指定提问，默认「用一句话介绍你自己」。

输出包含：模型 id、实际地址、流式回答、`stopReason` 与 `usage`。

## 契约

`/v1/chat/completions`（OpenAI 兼容，`stream: true`）即可，无需自定义协议。

## 分工

| 层                                 | 职责                                         |
| ---------------------------------- | -------------------------------------------- |
| `src/model.ts`                     | provider 注册、`Model` 构造、`StreamFn` 绑定 |
| 引擎（`@eosway/lodestar-runtime`） | 只接收 `StreamFn`，不关心模型来源            |

pi 的使用登记见 `fixtures/pi-surface/`。
