/** 类型声明只为让 `test/` 下的用例能 `import` 这个 .mjs（`apps/server/tsconfig.test.json` 开着 `strict`）。 */

/** 与「参数错」(1)、「有非终态 run 未确认」(2) 区分开。 */
export declare const PRUNE_LOCKED_EXIT: number

export declare function describeLockFailure(error: unknown): { readonly exitCode: number; readonly message: string } | undefined
