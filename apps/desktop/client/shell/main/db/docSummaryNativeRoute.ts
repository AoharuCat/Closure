// Installed at the process root to avoid the config → indexer → gateway cycle.
// These references are caller context; the native host adjudicates their authority.
import type {
  PiNativeEnhancedGoalConsumer,
  PiNativeEnhancedGoalRunResult,
  PiNativeOneShotInput,
  ResolvedModel,
} from '@closure/shared-contracts';

/** Private index snapshots, retained verbatim for qualified cold restoration. */
export type DocSummaryIndexBaseline = {
  readonly projection: string;
  readonly vectors: string;
  readonly relations?: string;
  readonly document?: string;
};

/** File/index identity, never a SourceRef or an execution grant. */
export type DocSummaryTarget = {
  readonly version: 1;
  readonly filePath: string;
  readonly relativePath: string;
  readonly fileSha256: string;
  readonly bodySha256: string;
  readonly assemblyHash: string;
  readonly baselineSha256: string;
  readonly baseline: DocSummaryIndexBaseline;
  /** Exact original file/source witness, including its physical locator. */
  readonly source: string;
} & (
  | { readonly kind: 'setting-md'; readonly projectId: string; readonly settingId: string }
  | { readonly kind: 'craft-md'; readonly craftId: string; readonly sourceKind: 'bundled' | 'user' }
);

/** data is exactly {summary:string}; the host owns generation and authority. */
export type DocSummaryIndexPublication = Pick<
  PiNativeEnhancedGoalConsumer,
  'publish' | 'validatePublished' | 'reconcilePublication' | 'preparePublishedRevision'
> & {
  assertCurrent(): void | Promise<void>;
};

export type DocSummaryNativeContext = {
  readonly projectPath: string;
  /** Exact original turn reference. The router must refuse until its host can
   *  adjudicate this reference; a session/plan pair alone can retarget a turn. */
  readonly originalRequestId: string;
  readonly origin: NonNullable<PiNativeOneShotInput['origin']> & {
    readonly sessionId: string;
    readonly requireNativeParent: true;
  };
  readonly runPlan: NonNullable<PiNativeOneShotInput['runPlan']>;
  readonly abortSignal: AbortSignal;
  readonly maxOutputTokens?: number;
  /** Frozen host capture declaration only; this flag grants no authority. */
  readonly enhancedArmed?: boolean;
};

export type DocSummaryNativeRouter = (
  input: DocSummaryNativeContext & {
    /** Stable setting/craft document key, separate from its body revision. */
    docKey: string;
    model: ResolvedModel;
    body: string;
    target: DocSummaryTarget;
    indexPublication: DocSummaryIndexPublication;
    /** An actual same-body generated summary, reused as the initial candidate. */
    cachedText?: string;
  },
) => Promise<
  | { readonly kind: 'candidate'; readonly text: string }
  | { readonly kind: 'enhanced'; readonly result: PiNativeEnhancedGoalRunResult }
  | undefined
>;

let router: DocSummaryNativeRouter | undefined;

export function setDocSummaryNativeRouter(next: DocSummaryNativeRouter | undefined): void {
  router = next;
}

export function getDocSummaryNativeRouter(): DocSummaryNativeRouter | undefined {
  return router;
}
