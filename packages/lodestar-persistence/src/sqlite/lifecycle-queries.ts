import type {
  ModelContextBody,
  ModelContextBodyInput,
  PendingVerificationFact,
  PendingVerificationInput,
  RecoveryPage,
  RecoveryPageInput,
} from '@eosway/lodestar-control/persistence'
import { readModelContextBodyImpl, readPendingVerificationPageImpl, readRecoveryPageImpl, type LifecycleTxContext } from './lifecycle-transactions.js'

export interface LifecycleQueries {
  readModelContextBody(ctx: LifecycleTxContext, input: ModelContextBodyInput): ModelContextBody
  readRecoveryPage(ctx: LifecycleTxContext, input: RecoveryPageInput): RecoveryPage
  readPendingVerificationPage(ctx: LifecycleTxContext, input: PendingVerificationInput): readonly PendingVerificationFact[]
}

export const lifecycleQueries: LifecycleQueries = {
  readModelContextBody: readModelContextBodyImpl,
  readRecoveryPage: readRecoveryPageImpl,
  readPendingVerificationPage: readPendingVerificationPageImpl,
}
