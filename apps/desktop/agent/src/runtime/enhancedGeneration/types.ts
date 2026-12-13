/** Host-owned requirements. No natural-language interpreter or provider lives here. */
export type EnhancedJson =
  | null
  | boolean
  | number
  | string
  | readonly EnhancedJson[]
  | { readonly [key: string]: EnhancedJson };
export type EnhancedData = { readonly [key: string]: EnhancedJson };
export type EnhancedPath = readonly (string | number)[];
export type EnhancedDataType = 'string' | 'number' | 'boolean' | 'object' | 'array';

export interface EnhancedSource {
  readonly id: string;
  readonly revision: string;
  readonly hash: string;
}
export interface EnhancedSourceAnchor extends EnhancedSource {
  /** Exact host locator (field, span, or receipt key), never sent to the solver. */
  readonly locator: string;
}
export interface EnhancedMaterial extends EnhancedSource {
  /** Neutral scoped handle, not an OS path or a task-bearing filename. */
  readonly id: string;
}
export type EnhancedPredicate =
  | { readonly kind: 'type'; readonly path: EnhancedPath; readonly type: EnhancedDataType }
  | { readonly kind: 'equals'; readonly path: EnhancedPath; readonly value: EnhancedJson }
  | {
      readonly kind: 'length';
      readonly path: EnhancedPath;
      readonly unit: 'codepoints' | 'items';
      readonly min?: number;
      readonly max?: number;
    }
  | {
      readonly kind: 'keys';
      readonly path: EnhancedPath;
      readonly keys: readonly string[];
      readonly exact: boolean;
    }
  | {
      readonly kind: 'semantic';
      readonly predicate: string;
      readonly revision: string;
      readonly operands: EnhancedData;
      readonly materialIds: readonly string[];
    };
export type EnhancedExpression =
  | { readonly op: 'assertion'; readonly id: string }
  | { readonly op: 'all' | 'any'; readonly args: readonly EnhancedExpression[] }
  | { readonly op: 'not'; readonly arg: EnhancedExpression }
  | {
      readonly op: 'implies';
      readonly condition: EnhancedExpression;
      readonly then: EnhancedExpression;
    };
export interface EnhancedRequirementIR {
  readonly version: 'closure-requirements/1';
  readonly revision: string;
  readonly sources: readonly EnhancedSource[];
  /** Full effective-requirement inventory, established by the host against original sources. */
  readonly requirements: readonly {
    readonly id: string;
    readonly interpretation: 'structured' | 'semantic';
    readonly anchors: readonly EnhancedSourceAnchor[];
  }[];
  readonly fields: readonly { readonly name: string; readonly type: EnhancedDataType }[];
  readonly assertions: readonly {
    readonly id: string;
    readonly requirementIds: readonly string[];
    readonly anchors: readonly EnhancedSourceAnchor[];
    readonly predicate: EnhancedPredicate;
  }[];
  readonly expression: EnhancedExpression;
  readonly materials: readonly EnhancedMaterial[];
}
export interface EnhancedIRBinding {
  readonly irHash: string;
  readonly sourceSetHash: string;
}
/** Issued by an independent host check, not by solver output or the IR proposer. */
export interface EnhancedFidelityAcceptance extends EnhancedIRBinding {
  readonly accepted: boolean;
  readonly revision: string;
}
export interface EnhancedAssertionsView {
  readonly version: 'closure-assertions/1';
  readonly fields: EnhancedRequirementIR['fields'];
  readonly assertions: readonly { readonly id: string; readonly predicate: EnhancedPredicate }[];
  readonly expression: EnhancedExpression;
}
export interface EnhancedCompiledProgram extends EnhancedIRBinding {
  readonly version: 'closure-compiled/1';
  readonly ir: EnhancedRequirementIR;
  readonly fidelity: EnhancedFidelityAcceptance;
  readonly materialSetHash: string;
  readonly assertions: EnhancedAssertionsView;
  readonly blankData: EnhancedData;
}
export type EnhancedCompileResult =
  | { readonly ok: true; readonly program: EnhancedCompiledProgram }
  | {
      readonly ok: false;
      readonly reason: {
        readonly kind: 'compilation';
        readonly code: string;
        readonly detail: string;
      };
    };
export interface EnhancedScope {
  readonly operationId: string;
  readonly requestId: string;
  readonly signal: AbortSignal;
}
export interface EnhancedCandidate {
  readonly id: string;
  readonly revision: number;
  readonly hash: string;
  readonly data: EnhancedData;
}
export interface EnhancedInputBinding extends EnhancedIRBinding {
  readonly evaluationId: string;
  readonly operationId: string;
  readonly requestId: string;
  readonly candidateId: string;
  readonly candidateRevision: number;
  readonly candidateHash: string;
  readonly validatorHash: string;
  readonly dependencyHash: string;
  readonly materialSetHash: string;
}
export interface EnhancedEvaluation {
  readonly completed: boolean;
  readonly binding: EnhancedInputBinding;
}
export interface EnhancedEvaluationInput {
  readonly scope: EnhancedScope;
  readonly binding: EnhancedInputBinding;
  readonly candidate: EnhancedCandidate;
  readonly ir: EnhancedRequirementIR;
}
export interface EnhancedQualifiedEvaluator<T> {
  readonly revision: string;
  readonly qualificationRef: string;
  readonly evaluate: (input: T) => Promise<EnhancedEvaluation>;
}
export interface EnhancedValidatorDependencies {
  /** Checks the actual frozen sources/materials/dependencies, including before final return. */
  readonly inputs: EnhancedQualifiedEvaluator<EnhancedEvaluationInput>;
  readonly semantic?: EnhancedQualifiedEvaluator<
    EnhancedEvaluationInput & {
      readonly assertionId: string;
      readonly predicate: Extract<EnhancedPredicate, { kind: 'semantic' }>;
    }
  >;
  /** Independently compares the candidate with the original host goal, not just the AST. */
  readonly goal: EnhancedQualifiedEvaluator<EnhancedEvaluationInput>;
}
export interface EnhancedAssertionFailure {
  readonly assertionId: string;
  readonly code: string;
  readonly path?: EnhancedPath;
}
export type EnhancedStopReason =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'budget-paused'; readonly dimension: string }
  | { readonly kind: 'evaluator-fault'; readonly code: string; readonly cause?: unknown }
  | { readonly kind: 'host-fault'; readonly step: string; readonly cause?: unknown }
  | { readonly kind: 'no-progress'; readonly reason?: string; readonly cause?: unknown }
  | { readonly kind: 'publication-uncertain'; readonly cause?: unknown }
  | { readonly kind: 'yield'; readonly code: 'step-limit' };
export type EnhancedValidation =
  | {
      readonly completed: boolean;
      readonly binding: EnhancedInputBinding;
      readonly failures: readonly EnhancedAssertionFailure[];
      readonly fault?: never;
    }
  | {
      readonly completed: false;
      readonly binding: EnhancedInputBinding;
      readonly failures: readonly [];
      readonly fault: EnhancedStopReason;
    };
export interface EnhancedValidator {
  readonly hash: string;
  readonly binding: EnhancedValidatorBinding;
  readonly assertions: EnhancedAssertionsView;
  readonly blankData: EnhancedData;
  readonly materials: readonly EnhancedMaterial[];
  readonly validate: (
    scope: EnhancedScope,
    candidate: EnhancedCandidate,
    final?: boolean,
  ) => Promise<EnhancedValidation>;
}
export interface EnhancedValidatorBinding extends EnhancedIRBinding {
  readonly validatorHash: string;
  readonly dependencyHash: string;
  readonly materialSetHash: string;
}
export type EnhancedGateDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: Extract<EnhancedStopReason, { kind: 'cancelled' | 'budget-paused' }>;
    };
export type EnhancedHostGate = (input: {
  readonly scope: EnhancedScope;
  readonly step: string;
}) => Promise<EnhancedGateDecision>;
export interface EnhancedMaterialRead {
  readonly scope: EnhancedScope;
  readonly material: EnhancedMaterial;
  readonly start: number;
  /** Omit to discover/read the remaining scoped material. Result always gives its actual range. */
  readonly end?: number;
}
export interface EnhancedMaterialSlice {
  readonly material: EnhancedMaterial;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}
export interface EnhancedSolverView {
  readonly assertions: EnhancedAssertionsView;
  readonly blankData: EnhancedData;
  readonly materials: readonly EnhancedMaterial[];
}
export interface EnhancedSolverToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: EnhancedData;
}
export type EnhancedSolverToolResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly code:
        | 'closed'
        | 'busy'
        | 'invalid-arguments'
        | 'stale-data'
        | 'unknown-tool'
        | 'unknown-material'
        | 'material-unavailable'
        | 'validator-unavailable'
        | 'host-paused';
    };
export interface EnhancedSolverAdapter {
  readonly bootProtocol: string;
  readonly view: EnhancedSolverView;
  readonly tools: readonly EnhancedSolverToolDefinition[];
  readonly executeTool: (name: string, args: unknown) => Promise<EnhancedSolverToolResult>;
}
export interface EnhancedSolverWorkspace {
  readonly view: EnhancedSolverView;
  readonly candidate: () => EnhancedCandidate;
  readonly openSolver: () => {
    readonly adapter: EnhancedSolverAdapter;
    readonly close: () => Promise<void>;
  };
  readonly fault: () => EnhancedStopReason | undefined;
  readonly clearFault: () => void;
}
