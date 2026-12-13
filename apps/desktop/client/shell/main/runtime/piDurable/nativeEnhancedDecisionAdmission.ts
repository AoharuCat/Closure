import type {
  DecisionRequest,
  PiBudgetCostEnvelope,
  PiAuthorityBinding,
  PiNativeOperationRef,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type { FrozenDecisionSelection } from './nativeEnhancedCapture';
import type { NativeModelBudgetReceipt } from './nativeModelBudget';

/** A physical judgment is a readonly step of the original native operation. */
export interface NativeEnhancedDecisionContext {
  readonly operationId: string;
  readonly budgetRef: string;
  readonly cancelGeneration: number;
  readonly signal: AbortSignal;
}

export interface NativeEnhancedDecisionAdmissionInput {
  readonly request: DecisionRequest;
  readonly context: NativeEnhancedDecisionContext;
  readonly payloadSha256: string;
  readonly envelope: PiBudgetCostEnvelope;
  readonly selectionIdentity: string;
  readonly billingReceipt?: NativeModelBudgetReceipt;
}

/** Main-only original issued by the native host; never accepted from IPC/model data. */
export interface NativeEnhancedDecisionOriginal {
  readonly operation: PiNativeOperationRef;
  readonly conversationId: string;
  readonly originalRequestId: string;
  readonly nativeTaskId?: string;
  /** Exact committed normal or live-tool assistant selected by the host, when post-generation. */
  readonly assistantEntryId?: number;
  readonly expectedAuthority: PiAuthorityBinding;
  readonly block: PiRunBudgetBindingBlock;
  readonly selection: FrozenDecisionSelection;
  readonly purpose: DecisionRequest['purpose'];
  readonly continuation?: {
    readonly ref: import('@closure/shared-contracts').PiNativeEnhancedGoalRef;
    readonly actionId: string;
  };
  /** Reopens source, original goal and frozen model registration inside reservation. */
  readonly qualify: (
    tx: BetterSqliteTransactionContext,
    input: NativeEnhancedDecisionAdmissionInput,
  ) => void;
}

/** Identity is separate from limits. Legacy token ceilings stay observational;
 * only an explicitly captured multiUnit block enables combined hard caps. */
export function nativeEnhancedDecisionOperationId(block: PiRunBudgetBindingBlock): string {
  return block.multiUnit?.operationId ?? block.budgetRef;
}
