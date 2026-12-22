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

## 本地聚合与修改

- 本地开发聚合 `pnpm run test` = `test:unit → build → test:contract → test:integration`（不含 eval），不是固定门禁或发版门禁的替代。
- 修改 D3/发布步骤：编辑 `scripts/d3-gates.manifest.json`，运行 `node scripts/check-d3-gates.mjs --write` 重新生成两份 workflow 与本页受控区块；同步更新 `scripts/test/d3-gates.test.mjs` 的独立 golden 并提交评审。
