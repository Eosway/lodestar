# cli

只负责 argv/env 解析、命令分发、退出码与 stdout/stderr（唯一接触 `process`/`console` 的层）。

- 可依赖 `domain/`、`runtime/`、`adapters/`、`evidence/` 与 `cli/**`。
- `legacy/v1/**` 只能从 `cli/legacy/**` 下的 legacy 命令路径引入；v2 命令不得间接或直接引用 legacy。
- 不在此层放判分、状态机或脱敏逻辑。
