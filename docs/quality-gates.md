# 质量门禁

> 本页是 D3 固定门禁与发布门禁的 canonical 展示清单。机器事实源为 `scripts/d3-gates.manifest.json`；受控区块由 `node scripts/check-d3-gates.mjs --write` 生成，`node scripts/check-d3-gates.mjs`（以及 `pnpm typecheck`）逐项校验。请勿手改受控区块。

## Verifier D3 gates

固定九条，顺序不可乱。`pnpm build` 必须先于 `pnpm test:contract`、`pnpm test:integration`、`pnpm run eval:selftest`；`pnpm test` 不在固定门禁清单内。卡面可追加命令（如发版前的 `pnpm test:tarball`），不得删减。

<!-- d3-gates:verifier:start -->

1. `pnpm typecheck`
2. `pnpm lint`
3. `pnpm format:check`
4. `pnpm test:unit`
5. `pnpm build`
6. `pnpm test:contract`
7. `pnpm test:integration`
8. `node scripts/check-wire-codes.mjs`
9. `pnpm run eval:selftest`

<!-- d3-gates:verifier:end -->

## Release gates

发布门禁九项，缺一项不发；与 `.github/workflows/release.yml` 一致，不含 `eval:selftest`/L3。发布准备以 verifier 回执为准。

<!-- d3-gates:release:start -->

1. `pnpm run typecheck`
2. `pnpm run lint`
3. `pnpm run format:check`
4. `pnpm run test:unit`
5. `pnpm run build`
6. `pnpm run test:contract`
7. `pnpm run test:integration`
8. `node scripts/check-wire-codes.mjs`
9. `pnpm run test:tarball`

<!-- d3-gates:release:end -->

## D3 覆盖边界

- D3 的测试相关步骤覆盖七包在 `scripts/d3-gates.manifest.json` 中登记的非空默认层（unit、contract-source、contract-artifact、integration；**并非每包四层均有**）以及 `eval:selftest`；D3 通过只表示这九条命令在候选提交上通过，不等于仓库所有测试层/外部项通过。
- `pnpm run test:examples`（vue examples）保持显式层，不进 D3 九条；是否未来纳入按独立决策修改 manifest/模板/golden/CI。
- explicit external 不在 D3：server external 原先的静态安全投影测试已迁入默认 `test:integration`；当前 explicit external 仅剩 spec 的真实 `capset-water` 资产条件 skip 组（依赖真实外部资产，缺资产时条件 skip，不得计作通过；真实资产证据需专门环境/卡；不将静态用例计入门禁）。
- v0.4.3 起旧 v1 live runner 与 `eval:selftest:live` 已移除；真实 L3 仅由显式 `pnpm eval:l3:fast`（需 `MODEL_*` 与 fresh dist）或人工 `full` 执行，不在默认 D3；真实模型/外网不在 D3。
- 需要默认覆盖的安全/行为不变量应放入上述默认层；外置项须由 owner 明确风险接受或另立卡纳入专门 CI，不得用 D3 绿代替。真实 `capset-water` 资产组残余与 conditions 保留，不宣称全覆盖。

## 本地聚合与修改

- 本地开发聚合 `pnpm run test` = `test:unit → build → test:contract → test:integration`（不含 eval），不是固定门禁或发版门禁的替代。
- 修改 D3/发布步骤：编辑 `scripts/d3-gates.manifest.json`，运行 `node scripts/check-d3-gates.mjs --write` 重新生成两份 workflow 与本页受控区块；同步更新 `scripts/test/d3-gates.test.mjs` 的独立 golden 并提交评审。
