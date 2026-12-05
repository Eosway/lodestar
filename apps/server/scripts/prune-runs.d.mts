/** 类型声明只为让 `test/` 下的用例能 `import` 这个 .mjs（`apps/server/tsconfig.test.json` 开着 `strict`）。 */

export interface PruneDatabaseLocation {
  readonly absolute: string
  readonly configured: string
  readonly cwd: string
}

export interface PruneLayout {
  readonly defaultPath: string
  readonly location: (configured: string) => PruneDatabaseLocation
  readonly banner: (location: PruneDatabaseLocation) => readonly string[]
}

export interface PrunePlan {
  readonly runs: number
  readonly events: number
  readonly byStatus: Readonly<Record<string, number>>
  readonly activeRuns: readonly { readonly id: string; readonly status: string }[]
}

export interface PruneStore {
  prunePlan(cutoff: string, options: { includeActive: boolean }): Promise<PrunePlan>
  prune(cutoff: string, options: { includeActive: boolean }): Promise<{ archivedRuns: number; deletedEvents: number }>
  close(): void
}

export interface PruneMainOptions {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
  readonly openStore: (databasePath: string) => PruneStore
  readonly layout: PruneLayout
  readonly stdout?: { write(chunk: string): unknown }
  readonly stderr?: { write(chunk: string): unknown }
}

export declare function main(options: PruneMainOptions): Promise<number>

export declare function createSqliteStoreOpener(stderr: { write(chunk: string): unknown }): Promise<(databasePath: string) => PruneStore>
