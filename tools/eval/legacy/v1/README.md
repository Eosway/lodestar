# legacy/v1

冻结的旧版 v1 实现最终只迁入此目录（旧 lint/fast/full/judge-v1/gate-v1/stub-v1/baseline-v1/旧证据策略与失败留证 writer）。仅允许 `legacy/v1/**` 相对 import 与 Node 标准库；不得被 v2 核心、evidence、runtime、adapters、domain 或非 `cli/legacy/**` 路径 import。

## failure writer 状态（P1a，按 security-review 100）

- `failure-dump-gate.mjs`：默认禁用；只认 `env.LODESTAR_EVAL_LEGACY_FAILURE_DUMP === '1'` 或 CLI 精确 boolean `--legacy-failure-dump`；始终检查 env 的 CI/厂商变量并硬禁 `disabled_ci`（`isCI:true` 只能额外收紧，`isCI:false` 不能绕过真实 CI）；不接触文件系统。
- `failure-sanitizer.mjs`：failure 专用 allowlist 兜底脱敏（键归一/隐藏块/显式 secrets/文本模式/PII/高熵/深度节点与字符串预算），不改 v2 evidence sanitizer。
- `failure-projection.mjs`：raw facts → 仅安全元数据的 strict allowlist 投影。
- `failure-writer.mjs`：仅 `legacy/v1` 独占；**强制接收并使用 `gate` 结果**（未传/disabled 不写、不触 fs；生产入口不再自行读 env/argv）；生产根固定 `<repoRoot>/.local/task/evals/failures`，测试才可用 `createLegacyFailureWriterForTest({ sandboxRoot })`；固定 7 文件、新目录独占、`wx`+`0600`、逐段 lstat/realpath containment、限额与失败清理；`server.log` 在受限重叠窗口内**先脱敏后取尾部**（不 join/复制全量日志），stub path/key 先脱敏后按 `maxPathChars` 裁剪；`capture` 永不抛。
- 默认/CI/离线路径不写盘；该新 writer 尚未接入旧 runner/CLI（P1b/P2 接线）。旧 `scripts/lib/eval-runner.mjs` 的直接写路径在 P2 前仍未封口。
