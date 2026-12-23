# evidence

v2 证据 schema/writer/sanitizer/digest/summary/recover 策略。只允许 `evidence/**`、`domain/**` 相对 import 与 Node 标准库。

不 import `adapters`/产品源码/`runtime`/`cli`；本层不得降级既有脱敏、allowlist、路径 containment 或大小上限。
