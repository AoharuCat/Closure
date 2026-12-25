import type {
  GraphContext,
  GraphControllerRecovery,
  GraphEvidence,
  GraphLayout,
  GraphLayoutCommand,
  GraphLayoutReconcileResult,
  GraphLayoutResult,
  GraphMutationRequest,
  GraphReconcileResult,
  GraphRequest,
  GraphSemanticCommand,
  GraphUndoCommand,
  GraphWriteInspection,
  GraphWriteResult,
  QualifiedGraphResult,
  CardRelationCommand,
  CardRelationUndoCommand,
} from '@closure/shared-contracts/contracts/character-graph';
import type { RelationshipGraph } from './creativeFields/relationshipGraph';
import type { CardTemporalStateRequest, CardTemporalStateResult } from './card-temporal-state';
import type {
  AssetCard,
  ReadContextH,
  ReadContextT,
  ReadContextPov,
  ReadOrdinalDomainRef,
  SourceRef,
} from '@closure/shared-contracts';

/** Stable transport proposal. No AbortSignal, native scope or grant crosses IPC; checked chapter delivery is read-only.
 * Main captures the registered sender and obtains the real current native owner.
 * requestId scopes cancellation to that sender/document/project/read; it grants nothing.
 */
export interface CharacterGraphReadCall {
  projectId: string;
  requestId: string;
}
export interface CharacterGraphOperationLocator {
  projectId: string;
  operationId: string;
}
export type CharacterGraphBootstrap =
  | {
      status: 'available';
      projectId: string;
      context: GraphContext;
      /** Only the current qualified native selection is offered; refs do not issue another scope. */
      options: {
        horizons: readonly { ref: string; value: ReadContextH }[];
        times: readonly { ref: string; value: ReadContextT }[];
        viewpoints: readonly { ref: string; value: ReadContextPov }[];
      };
    }
  | { status: 'unavailable'; projectId: string; mode: GraphContext['mode']; reason: string };
export interface CharacterGraphCharacterChoices {
  projectId: string;
  characters: readonly {
    nodeId: string;
    card: Pick<Extract<AssetCard, { type: 'character' }>, 'id' | 'name' | 'type'>;
  }[];
  /** Qualified current cards available for explicit identity admission; these have no node ID. */
  unmappedCharacters: readonly Pick<
    Extract<AssetCard, { type: 'character' }>,
    'id' | 'name' | 'type'
  >[];
}
/** Explicit identity admission; it creates no relationship edge/fact. */
export interface GraphCharacterAdmissionCommand {
  operationId: string;
  context: GraphContext;
  expectedSemanticRevision: number;
  authority: { kind: 'user'; actionId: string };
  assetCardIds: readonly string[];
}

/** Main has qualified this delivery. Only the renderer can report an opened UI route. */
export type GraphNavigationTarget =
  | { kind: 'character'; projectId: string; assetCardId: string }
  | {
      kind: 'chapter';
      projectId: string;
      chapterId: string;
      source: SourceRef;
      filePath: string;
      content: string;
    };
export type GraphNavigationResult =
  | { status: 'ready'; target: GraphNavigationTarget }
  | { status: 'unavailable' }
  | { status: 'stale' };

/** ElectronAPI members. Native qualification precedes any renderer navigation. */
export interface GraphReadSelectionOptions {
  projectId: string;
  mode: 'history' | 'belief';
  sourceRevision: string;
  optionsRevision: string;
  horizons: readonly {
    id: string;
    episodeId: string;
    chapterId: string;
    ordinal: number;
    boundary: 'before-episode' | 'through-published-episode';
  }[];
  selectedHorizonId?: string;
  times: readonly (
    | {
        id: string;
        /** Existing qualifiedWorldRead supports this legacy bound. It is NOT actual story time. */
        kind: 'legacy-record-order';
        ceiling: number;
      }
    | {
        id: string;
        /** Exact accepted source assertion in this natively reopened registration. */
        kind: 'actual-ordinal';
        ordinalDomainRef: ReadOrdinalDomainRef;
        point: string;
      }
  )[];
  viewpoints: readonly (
    | { id: string; kind: 'reader' }
    | { id: string; kind: 'character'; cardId: string; subjectId: string }
  )[];
  actualStoryTime:
    | { status: 'available' }
    | { status: 'unavailable'; reason: 'qualified-relation-actual-time-producer-unavailable' };
  unavailable: readonly { axis: 'horizon' | 'time' | 'viewpoint'; reason: string }[];
}

export interface GraphReadSelectionRequest {
  projectId: string;
  requestId: string;
  mode: 'history' | 'belief';
  sourceRevision: string;
  optionsRevision: string;
  horizonId: string;
  timeId: string;
  viewpointId: string;
}

export interface CharacterGraphSelectionAPI {
  readCharacterGraphSelectionOptions(input: {
    projectId: string;
    requestId: string;
    mode: 'history' | 'belief';
    horizonId?: string;
  }): Promise<GraphReadSelectionOptions>;
  selectCharacterGraphContext(input: GraphReadSelectionRequest): Promise<CharacterGraphBootstrap>;
}

export interface CharacterGraphElectronAPI extends CharacterGraphSelectionAPI {
  readCardTemporalState(input: CardTemporalStateRequest): Promise<CardTemporalStateResult>;
  bootstrapCharacterGraph(
    input: CharacterGraphReadCall & { mode: GraphContext['mode'] },
  ): Promise<CharacterGraphBootstrap>;
  /** Resolves the current native H/T/POV. Mode and renderer refs cannot mint a read scope. */
  resolveCharacterGraphContext(
    input: CharacterGraphReadCall & { mode: GraphContext['mode'] },
  ): Promise<GraphContext>;
  queryCharacterGraph(input: GraphRequest): Promise<QualifiedGraphResult>;
  cancelCharacterGraphRead(input: CharacterGraphReadCall): Promise<void>;
  openCharacterGraphEvidence(input: {
    requestId: string;
    context: GraphContext;
    evidence: GraphEvidence;
  }): Promise<GraphNavigationResult>;
  openCharacterGraphCharacter(input: {
    requestId: string;
    context: GraphContext;
    assetCardId: string;
  }): Promise<GraphNavigationResult>;
  readCharacterGraphLayout(input: CharacterGraphReadCall): Promise<GraphLayout>;
  /** All admitted current authored mappings, including nodes outside the local projection. */
  readCharacterGraphCharacters(input: {
    requestId: string;
    context: GraphContext;
  }): Promise<CharacterGraphCharacterChoices>;
  /** Existing durable native owner must qualify completeness before controller hydration. */
  readCharacterGraphRecovery(input: CharacterGraphReadCall): Promise<GraphControllerRecovery>;

  inspectCharacterGraphMutation(input: GraphMutationRequest): Promise<GraphWriteInspection>;
  applyCharacterGraphMutation(input: GraphSemanticCommand): Promise<GraphWriteResult>;
  undoCharacterGraphMutation(input: GraphUndoCommand): Promise<GraphWriteResult>;
  reconcileCharacterGraphMutation(
    input: CharacterGraphOperationLocator,
  ): Promise<GraphReconcileResult>;
  saveCharacterGraphLayout(input: GraphLayoutCommand): Promise<GraphLayoutResult>;
  reconcileCharacterGraphLayout(
    input: CharacterGraphOperationLocator,
  ): Promise<GraphLayoutReconcileResult>;
  admitCharacterGraphCharacters(input: GraphCharacterAdmissionCommand): Promise<GraphWriteResult>;
  reconcileCharacterGraphCharacterAdmission(
    input: CharacterGraphOperationLocator,
  ): Promise<GraphReconcileResult>;
}

/** Every preload body is input => ipcRenderer.invoke(the corresponding literal, input). */
export const CHARACTER_GRAPH_IPC = {
  readCardTemporalState: 'character-graph:card-temporal-state',
  bootstrapCharacterGraph: 'character-graph:bootstrap',
  readCharacterGraphSelectionOptions: 'character-graph:selection-options',
  selectCharacterGraphContext: 'character-graph:select-context',
  resolveCharacterGraphContext: 'character-graph:context',
  queryCharacterGraph: 'character-graph:query',
  cancelCharacterGraphRead: 'character-graph:cancel-read',
  openCharacterGraphEvidence: 'character-graph:open-evidence',
  openCharacterGraphCharacter: 'character-graph:open-character',
  readCharacterGraphLayout: 'character-graph:read-layout',
  readCharacterGraphCharacters: 'character-graph:read-characters',
  readCharacterGraphRecovery: 'character-graph:read-recovery',
  inspectCharacterGraphMutation: 'character-graph:inspect',
  applyCharacterGraphMutation: 'character-graph:apply',
  undoCharacterGraphMutation: 'character-graph:undo',
  reconcileCharacterGraphMutation: 'character-graph:reconcile',
  saveCharacterGraphLayout: 'character-graph:layout',
  reconcileCharacterGraphLayout: 'character-graph:reconcile-layout',
  admitCharacterGraphCharacters: 'character-graph:admit-characters',
  reconcileCharacterGraphCharacterAdmission: 'character-graph:reconcile-character-admission',
} as const satisfies Record<keyof CharacterGraphElectronAPI, string>;

export type CardRelationsReadResult =
  | {
      status: 'ready';
      projectId: string;
      context: GraphContext;
      graph: RelationshipGraph;
      fieldLocked: boolean;
      cardsLocked: boolean;
      cards: readonly Pick<AssetCard, 'id' | 'name' | 'type' | 'status' | 'locked'>[];
    }
  | { status: 'unavailable' | 'stale'; projectId: string; reason: string };

export interface CardRelationsElectronAPI {
  readCardRelations(input: CharacterGraphReadCall): Promise<CardRelationsReadResult>;
  applyCardRelation(input: CardRelationCommand): Promise<GraphWriteResult>;
  undoCardRelation(input: CardRelationUndoCommand): Promise<GraphWriteResult>;
  reconcileCardRelation(input: CharacterGraphOperationLocator): Promise<GraphReconcileResult>;
}
export const CARD_RELATIONS_IPC = {
  readCardRelations: 'card-relations:read',
  applyCardRelation: 'card-relations:apply',
  undoCardRelation: 'card-relations:undo',
  reconcileCardRelation: 'card-relations:reconcile',
} as const satisfies Record<keyof CardRelationsElectronAPI, string>;
