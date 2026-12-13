import type { AssetCard, RelationshipGraph, WorldSubject } from '@closure/shared-contracts';
import type { GraphNodeAvatar } from '@closure/shared-contracts/contracts/character-graph';

/** Consumer-only contracts. Native source/time/knowledge owners must qualify these refs. */
export interface GraphContext {
  projectId: string;
  mode: 'authored' | 'history' | 'belief';
  horizonRef: string;
  storyTimeRef: string;
  povRef: string;
  sourceRevision: string;
  projectionRevision: string;
  semanticRevision: number;
}

export interface GraphBudget {
  maxNodes: number;
  maxEdges: number;
  maxDepth: number;
  /** Includes source reads, nodes visited and edges examined, before output truncation. */
  maxWork: number;
}

export type GraphDirection = 'outgoing' | 'incoming' | 'both';
export interface GraphRequest {
  requestId: string;
  context: GraphContext;
  focusNodeIds: readonly string[];
  budget: GraphBudget;
  direction: GraphDirection;
  cursor?: string;
}

export interface GraphNode {
  id: string;
  assetCardId: AssetCard['id'];
  subjectId?: WorldSubject['id'];
  label: string;
  type: AssetCard['type'];
  aliases: readonly string[];
  status: 'available' | 'missing-card' | 'ambiguous' | 'deprecated';
  locked: boolean;
  qualificationKey: string;
  avatar?: GraphNodeAvatar;
}

type ExistingEdge = RelationshipGraph['edges'][number];
export interface GraphEvidence {
  id: string;
  sourceRef: string;
  sourceRevision: string;
  qualificationKey: string;
  role: 'support' | 'counterevidence' | 'context';
  status: 'current' | 'historical' | 'stale' | 'missing';
  /** A producer-issued navigation handle; the renderer never guesses a text location. */
  navigationRef?: string;
  excerpt?: string;
  reason?: string;
}

export interface GraphEdge {
  id: ExistingEdge['id'];
  from: ExistingEdge['from'];
  to: ExistingEdge['to'];
  relationType: ExistingEdge['relationType'];
  label?: ExistingEdge['label'];
  strength?: ExistingEdge['strength'];
  polarity?: ExistingEdge['polarity'];
  visibility?: ExistingEdge['visibility'];
  sourceRefs: readonly string[];
  locked: boolean;
  qualificationKey: string;
  domain: 'authored' | 'history' | 'belief' | 'suggestion';
  actuality: 'established' | 'planned' | 'unknown';
  evidenceState: 'supported' | 'conflicting' | 'unknown' | 'stale';
  evidence: readonly GraphEvidence[];
  change?: {
    kind: 'added' | 'changed' | 'removed' | 'source-invalidated' | 'qualification-changed';
    reason: string;
  };
}

export interface GraphDiagnostic {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface QualifiedGraphResult {
  requestId: string;
  context: GraphContext;
  qualification: { kind: 'producer-qualified'; contextKey: string };
  scope: { kind: 'local'; focusNodeIds: readonly string[]; depth: number; continuation?: string };
  completeness: 'complete' | 'partial' | 'truncated' | 'not-extracted' | 'stale';
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
  diagnostics: readonly GraphDiagnostic[];
  work: { visitedNodes: number; examinedEdges: number; sourceReads: number };
}

/** No adapter may implement this by loading a full collection then slicing the response. */
export interface GraphProducerPort {
  query(request: GraphRequest, options: { signal: AbortSignal }): Promise<unknown>;
}

export interface GraphQuerySnapshot {
  status: 'idle' | 'loading' | 'ready' | 'error';
  request?: GraphRequest;
  result?: QualifiedGraphResult;
  error?: string;
}

export interface GraphQuerySession {
  load(request: GraphRequest): Promise<QualifiedGraphResult | undefined>;
  cancel(): void;
  getSnapshot(): GraphQuerySnapshot;
  subscribe(listener: () => void): () => void;
}

export interface GraphLayout {
  version: 1;
  projectId: string;
  revision: number;
  positions: Readonly<Record<string, { x: number; y: number; pinned?: boolean }>>;
  collapsedNodeIds: readonly string[];
  hiddenNodeIds: readonly string[];
  viewport: { x: number; y: number; zoom: number };
}

export interface GraphProjectionExport {
  format: 'closure-character-graph-projection';
  version: 1;
  /** Always a qualified local projection, never a full-project backup or write payload. */
  result: QualifiedGraphResult;
  layout: GraphLayout;
}

export type GraphAuthority =
  | { kind: 'user'; actionId: string }
  | { kind: 'ai-execution'; grantId: string }
  | { kind: 'ai-discussion' };

export type AuthoredGraphEdge = ExistingEdge & { actuality: 'established' | 'planned' };
export type AuthoredEdgePatch = Partial<Pick<ExistingEdge, 'relationType' | 'sourceRefs'>> & {
  label?: string | null;
  strength?: number | null;
  polarity?: ExistingEdge['polarity'] | null;
  visibility?: ExistingEdge['visibility'] | null;
  actuality?: 'established' | 'planned';
};
export type GraphDelta =
  | { op: 'add-edge'; edge: AuthoredGraphEdge }
  | { op: 'update-edge'; edgeId: string; patch: AuthoredEdgePatch }
  | { op: 'remove-edge'; edgeId: string };

export interface GraphSemanticCommand {
  operationId: string;
  context: GraphContext;
  expectedSemanticRevision: number;
  authority: GraphAuthority;
  delta: GraphDelta;
}

export interface GraphUndoCommand {
  operationId: string;
  projectId: string;
  originalOperationId: string;
  expectedSemanticRevision: number;
  authority: GraphAuthority;
  undoToken: string;
}

export type GraphMutationRequest = GraphSemanticCommand | GraphUndoCommand;
export interface GraphWriteInspection {
  projectId: string;
  semanticRevision: number;
  fieldLocked: boolean;
  /** Includes relevant endpoints/edges even when hidden from the current projection. */
  blockedByLock: boolean;
  authorized: boolean;
  /** Resolved by the authority owner, never inferred from the canvas id or mode. */
  targetDomain: 'authored' | 'history' | 'belief' | 'suggestion' | 'missing';
  reason?: string;
}

export type GraphWriteResult =
  | {
      status: 'applied';
      projectId: string;
      operationId: string;
      semanticRevision: number;
      undoToken?: string;
    }
  | {
      status: 'conflict';
      projectId: string;
      operationId: string;
      semanticRevision: number;
      message: string;
    }
  | { status: 'rejected'; projectId: string; operationId: string; message: string }
  | { status: 'unknown'; projectId: string; operationId: string; message: string };
export type GraphReconcileResult =
  | GraphWriteResult
  | { status: 'not-found'; projectId: string; operationId: string };

export interface GraphLayoutCommand {
  operationId: string;
  projectId: string;
  expectedLayoutRevision: number;
  /** Native merges only explicit entries. Absent nodes and omitted fields remain unchanged. */
  delta: {
    positions?: GraphLayout['positions'];
    collapsedNodeIds?: { add: readonly string[]; remove: readonly string[] };
    hiddenNodeIds?: { add: readonly string[]; remove: readonly string[] };
    viewport?: GraphLayout['viewport'];
  };
}
export type GraphLayoutResult =
  | { status: 'saved'; projectId: string; operationId: string; layoutRevision: number }
  | {
      status: 'conflict';
      projectId: string;
      operationId: string;
      layoutRevision: number;
      message: string;
    }
  | { status: 'error' | 'unknown'; projectId: string; operationId: string; message: string };
export type GraphLayoutReconcileResult =
  | GraphLayoutResult
  | { status: 'not-found'; projectId: string; operationId: string };

/**
 * Proposed qualified native seam, NOT an implementation of field:sync/undoField.
 * inspect is advisory; apply/undo MUST repeat authorization, locks and CAS atomically,
 * deduplicate operationId, and persist an operation receipt + inverse delta.
 * saveLayout MUST merge explicit deltas, independently CAS/deduplicate, and retain
 * a reconcilable receipt. not-found must be definitive, never an in-flight/unknown guess.
 */
export interface GraphWritePort {
  inspect(request: GraphMutationRequest): Promise<GraphWriteInspection>;
  apply(request: GraphSemanticCommand): Promise<GraphWriteResult>;
  reconcile(request: { projectId: string; operationId: string }): Promise<GraphReconcileResult>;
  undo(request: GraphUndoCommand): Promise<GraphWriteResult>;
  saveLayout(request: GraphLayoutCommand): Promise<GraphLayoutResult>;
  reconcileLayout(request: {
    projectId: string;
    operationId: string;
  }): Promise<GraphLayoutReconcileResult>;
}

export interface GraphCommandController {
  execute(command: GraphSemanticCommand): Promise<GraphWriteResult>;
  reconcile(operationId: string): Promise<GraphReconcileResult>;
  /** Retry is allowed only after a native not-found reconciliation. Uses the same operationId. */
  retry(operationId: string): Promise<GraphWriteResult>;
  undo(input: Omit<GraphUndoCommand, 'projectId' | 'undoToken'>): Promise<GraphWriteResult>;
  saveLayout(command: GraphLayoutCommand): Promise<GraphLayoutResult>;
  reconcileLayout(operationId: string): Promise<GraphLayoutReconcileResult>;
  retryLayout(operationId: string): Promise<GraphLayoutResult>;
  /** Settled receipts may be forgotten; unknown and in-flight outcomes must remain reconcilable. */
  forget(operationId: string): boolean;
  getSnapshot(): GraphCommandSnapshot;
  subscribe(listener: () => void): () => void;
  /** Host-only captured handles/payloads. Never use as a public graph export or grant. */
  exportRecovery(): GraphControllerRecovery;
  /** Only an empty controller may hydrate; native owner must supply this before restart writes. */
  hydrateRecovery(value: unknown): void;
}

export interface GraphCommandControllerOptions {
  /** Per native wait, 1..120000ms; default 30000ms. Timeout never proves not-found. */
  nativeTimeoutMs?: number;
  /** Host must finish durable-owner readback before constructing a restarted controller. */
  recovery?: unknown;
}

export interface GraphControllerRecovery {
  format: 'closure-character-graph-recovery';
  version: 1;
  operations: readonly {
    request: GraphMutationRequest;
    outcome: GraphReconcileResult | { status: 'pending' };
  }[];
  layouts: readonly {
    request: GraphLayoutCommand;
    outcome: GraphLayoutReconcileResult | { status: 'pending' };
  }[];
}

export interface GraphCommandSnapshot {
  operations: readonly {
    operationId: string;
    projectId: string;
    status: 'pending' | GraphReconcileResult['status'];
    originalOperationId?: string;
    operationKind: GraphDelta['op'] | 'undo';
    targetId: string;
    targetKind: 'edge' | 'operation';
    canUndo: boolean;
    semanticRevision?: number;
    message?: string;
  }[];
  layouts: readonly ((
    | GraphLayoutReconcileResult
    | { status: 'pending'; projectId: string; operationId: string }
  ) & {
    expectedLayoutRevision: number;
    delta: GraphLayoutCommand['delta'];
  })[];
}
