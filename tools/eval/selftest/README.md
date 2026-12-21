# selftest

`node:test` 自测与静态边界守卫。用 `node --test tools/eval/selftest/*.test.mjs` 或 `pnpm run eval:selftest:tools` 运行；不触真实模型/外网。D2 adapter 用例需要先 `pnpm build` 生成 `apps/server/dist/testing.js` 与 runtime 公开 dist。

- `boundaries.test.mjs`：扫描 `tools/eval` 下全部可执行 JS/TS 扩展、包清单、根发布/tarball 配置、产品反向依赖、legacy failure dump 开关隔离；反例覆盖模板 `${...}` 递归代码、成员/间接 createRequire/require/getBuiltinModule/eval/Function/constructor 绕过。
- `legacy-failure-gate.test.mjs`：R1 默认/假值/CI 硬禁/flag 解析。
- `legacy-failure-sanitizer.test.mjs`：R6 键归一、隐藏块、文本 canary、PII、循环/BigInt/深度宽度预算。
- `legacy-failure-writer.test.mjs`：R9 安全 writer（强制 gate、默认/CI 无写、sandbox 显式开启、canary、路径/保留名、symlink/junction、限额、跨边界 secret server.log/stub path、1M 字符有界窗口、原子清理、不覆盖/并发）。
- `d2-adapter.test.mjs`：真实 D2 `startInProcessRuntime` 启动/窄冻结 handle/读数/reject 非法参数/幂等 close。
- `legacy-runner-failure-dump.test.mjs`：旧 runner 失败出口默认/假开关/CI 不探测 fs不写；显式启用只写 gated 安全 7 文件且 canary 不落盘。
