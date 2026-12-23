# cli

v2-only CLI（`index.mjs`），只负责 argv 解析、命令分发、退出码与 stdout/stderr。

- 命令：`--lint`（只接受 schemaVersion:2 case/fixture，非 v2 明确报错）、`cases-v2`、`harness`/`harness --plan`、`l3`、`l3-recover`。
- 依赖 `domain/`、`runtime/`、`adapters/`、`evidence/`；不 import 任何 legacy/shim，不放判分/状态机/脱敏逻辑。
- 旧 `--fast/--full/--legacy-failure-dump` 已退役：显式报错 exit2，不触模型/不写证据。`eval:fast`/`eval:full`/`eval:selftest:live` 不再存在；`eval:selftest` 仍为 D3 eval-selftest。
