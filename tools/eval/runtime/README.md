# runtime

回环 harness、脚本化模型/网关、进程/HTTP/SSE 编排与 loopback 端口。

- 允许方向：`runtime → domain/evidence/adapters/runtime`。
- 不直接 import 产品包或相对产品 `src`/`dist`；产品访问一律经 `adapters/`。
- 不 import `cli`、`legacy`、`selftest`；不得在默认路径触发真实外网/真实模型/凭据读取。
