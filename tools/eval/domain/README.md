# domain

纯内存规则层：case/fixture 模型、judge、统计/verdict。不得 import `fs`/`fs/promises`/`net`/`http`/`child_process` 等 I/O 模块、任何产品运行时、adapters、runtime、legacy 或证据 writer。

当前只允许包内 `domain/**` 相对 import 与 `node:util`、`node:crypto` 两个纯工具内置模块（后续若需扩充必须同步守卫并评审）。
