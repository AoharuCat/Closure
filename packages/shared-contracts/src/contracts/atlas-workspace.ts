import type {
  AtlasCommand,
  AtlasWorkspace,
  CommandIdentity,
  JsonValue,
  ReadScope,
  RepositoryDelivery,
  SceneReadback,
  AuthorityRef,
  AtlasBeliefField,
  CollectionName,
  ReadPage,
  Diagnostic,
  GenerationRequest,
  GeographyCandidate,
} from '../atlas';
import type { SourceRef } from './source-lifecycle';
import type { ReadOrdinalDomainRef } from './read-context';
import type { GraphNavigationTarget } from './character-graph-bridge';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';

/** A Main document lifetime locator. It is never a write or source qualification. */
export interface AtlasWorkspaceSession {
  sessionId: string;
  projectId: string;
  projectPath: string;
  actorId: string;
}
export interface AtlasWorkspaceCall {
  projectPath: string;
  requestId: string;
}
export interface AtlasSessionCall extends AtlasWorkspaceCall {
  sessionId: string;
}
export interface AtlasAuthorRead {
  session: AtlasWorkspaceSession;
  workspace: AtlasWorkspace;
  sourceRevision: string;
}
export type AtlasAuthorRequest =
  | { kind: 'edit'; command: AtlasCommand }
  | { kind: 'undo' | 'redo'; targetOperationId: string; identity: CommandIdentity };
export type AtlasAuthorDelivery =
  | {
      status: 'settled';
      delivery: RepositoryDelivery;
      native: { conversationId: string; occurrenceKey: string };
    }
  | { status: 'unknown'; operationId: string; reason: string };

export interface AtlasArchiveAdoptionRequest {
  operationId: string;
  previewId: string;
  baseRevision: number;
  namespaces?: { namespace: string; schemaVersion: number; choice: 'source' | 'target' }[];
  mapping:
    | { kind: 'same-project'; sourceRevision: number }
    | {
        kind: 'copy-spatial';
        sourceRevision: number;
        locations: { sourceId: string; targetId: string | null }[];
        bindings: (
          | { sourceId: string; targetKind: 'location' | 'scene'; targetId: string }
          | { sourceId: string; unbound: true }
        )[];
        authorities?: { slotId: string; choiceId: 'unbound' }[];
      };
}
/** An applied receipt may have changes=[] with nonempty extensionChanges.
 * Consumers refresh for either entity changes or namespace touches. The same
 * canonical receipt is returned by adoption, undo/redo and reconcile. JSON
 * annotations or undoOf alone never grant native restore. */
export type AtlasArchiveAdoptionDelivery =
  AtlasAuthorDelivery | { status: 'needs-mapping' | 'rejected'; diagnostics: Diagnostic[] };
export interface AtlasArchiveDiscoveryRequest {
  previewId: string;
  baseRevision: number;
  section: 'slots' | 'options';
  cursor?: string;
}
export type AtlasArchiveMappingItem =
  | { kind: 'authority'; slotId: string; slot: string; sourceId: string; choices: ['unbound'] }
  | { kind: 'location'; slotId: string; sourceId: string; choices: ['unbound', 'location'] }
  | { kind: 'binding'; slotId: string; sourceId: string; targetKind: string; choices: string[] }
  | {
      kind: 'namespace';
      slotId: string;
      namespace: string;
      schemaVersion: number;
      collision: boolean;
      choices: ('source' | 'target')[];
    }
  | { kind: 'option'; choiceId: string; targetKind: 'location' | 'scene'; targetId: string };
export interface AtlasArchiveMappingPage {
  status: 'ready';
  previewId: string;
  zipSha256: string;
  sourceProjectId: string;
  sourceRevision: number;
  baseRevision: number;
  mappingRevision: string;
  items: AtlasArchiveMappingItem[];
  completeness: 'complete' | 'incomplete';
  nextCursor?: string;
  diagnostics: Diagnostic[];
}
export type AtlasGenerationRequest =
  | { kind: 'generate'; operationId: string; request: GenerationRequest }
  | { kind: 'rebuild'; operationId: string; terrainObjectId: string };
export type AtlasGenerationDelivery =
  | {
      status: 'settled';
      candidateId: string;
      candidate: GeographyCandidate;
      native: { conversationId: string; occurrenceKey: string };
    }
  | { status: 'unknown'; operationId: string; reason: string };
export type AtlasSourceNavigationSelector =
  | {
      mapRevision: number;
      collection: 'objects' | 'connections';
      entityId: string;
      entityVersion: number;
      sourceIndex: number;
    }
  | {
      mapRevision: number;
      collection: 'bindings';
      entityId: string;
      entityVersion: number;
      sourceIndex: 0;
    };
export type AtlasSourceNavigationResult =
  | { status: 'ready'; target: Extract<GraphNavigationTarget, { kind: 'chapter' }> }
  | {
      status: 'unavailable';
      reason:
        | 'invalid-request'
        | 'map-revision-changed'
        | 'entity-missing'
        | 'entity-version-changed'
        | 'source-missing'
        | 'unsupported-authority'
        | 'invalid-source-ref'
        | 'work-mismatch'
        | 'unsupported-domain'
        | 'source-stale'
        | 'source-unverified'
        | 'source-unavailable'
        | 'source-changed'
        | 'author-read-unavailable'
        | 'native-authority-unavailable'
        | 'navigation-unavailable';
      detail?: string;
    };
export interface AtlasBindingLocator {
  kind: 'location' | 'scene';
  id: string;
  source: SourceRef;
}
export interface AtlasBindingChoice {
  kind: AtlasBindingLocator['kind'];
  id: string;
  title: string;
  ref: AuthorityRef;
}
export interface AtlasBindingPage {
  sourceRevision: string;
  mapRevision: number;
  items: AtlasBindingChoice[];
  completeness: 'complete' | 'incomplete';
  nextCursor?: string;
}
export type AtlasEntryTarget =
  { kind: 'location-card'; assetCardId: string } | { kind: 'scene'; actualsceneId: string };
export interface AtlasEntryMatch {
  mapId: string;
  objectId: string;
  featureId: string;
  floorId?: string;
}
/** Focus coordinates only; no time, viewpoint, fact disclosure or write authority. */
export interface AtlasEntryResolution {
  requestId: string;
  target: AtlasEntryTarget;
  sourceRevision: string;
  mapRevision: number;
  status: 'ready' | 'ambiguous' | 'unmapped' | 'missing';
  matches: AtlasEntryMatch[];
}
// Data-only mirrors of the actual Main context producer. The selected methods
// and their native source/original guards never cross IPC.
export type AtlasHorizonMember =
  | { id: string; kind: 'whole-book-author-plan' }
  | {
      id: string;
      kind: 'before-episode' | 'through-published-episode';
      episodeId: string;
      chapterId: string;
      ordinal: number;
      title?: string;
    };
export type AtlasTimeMember =
  | { id: string; kind: 'actual-ordinal'; ordinalDomainRef: ReadOrdinalDomainRef; point: string }
  | { id: string; kind: 'unknown'; reason: string };
export type AtlasViewpointMember =
  | { id: string; kind: 'author' | 'reader' }
  | { id: string; kind: 'character'; cardId: string; subjectId: string; title?: string };
export interface AtlasContextOptions {
  projectId: string;
  sourceRevision: string;
  mapRevision: number;
  optionsRevision: string;
  horizons: AtlasHorizonMember[];
  selectedHorizonId?: string;
  times: AtlasTimeMember[];
  viewpoints: AtlasViewpointMember[];
  completeness: 'complete' | 'incomplete';
  diagnostics: Diagnostic[];
  sourceVersions: AuthorityRef[];
}
export interface AtlasContextSelection {
  optionsRevision: string;
  horizonId: string;
  timeId: string;
  viewpointId: string;
  includePlans?: boolean;
  includeCandidates?: boolean;
  view?: Pick<ReadScope, 'mapId' | 'domainId' | 'floorId' | 'objectIds'>;
}
export interface AtlasSelectedRead {
  selectionId: string;
  contextRevision: string;
  scope: ReadScope;
}
export interface AtlasSelectedCall extends AtlasSessionCall {
  selectionId: string;
}
export interface AtlasQualifiedPage<K extends CollectionName> {
  selected: AtlasSelectedRead;
  page: ReadPage<AtlasWorkspace[K][string]>;
}
export interface AtlasQualifiedQuery {
  selected: AtlasSelectedRead;
  value: JsonValue;
}
export interface AtlasQualifiedScene {
  selected: AtlasSelectedRead;
  scene: SceneReadback;
  beliefFields: AtlasBeliefField[];
}
export type AtlasFileSaveResult =
  | { status: 'saved'; revision: number; byteSize: number }
  | { status: 'cancelled' }
  | { status: 'rejected'; message: string; writeCompleted?: true };
export interface AtlasManagedImage {
  mapId: string;
  revision: number;
  assetId: string;
  assetVersion: number;
  contentDigest: string;
  mediaType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  bytes: Uint8Array;
}
/** A bounded Main preview locator; it never authorizes Atlas or asset writes. */
export type AtlasFilePreview =
  | { status: 'cancelled' }
  | { status: 'rejected'; message: string; diagnostics?: Diagnostic[] }
  | { status: 'needs-mapping'; kind: 'archive'; previewId: string; diagnostics: Diagnostic[] }
  | {
      status: 'ready';
      kind: 'archive';
      previewId: string;
      projectId: string;
      revision: number;
      mapCount: number;
      assetCount: number;
      diagnostics: Diagnostic[];
    }
  | {
      status: 'ready';
      kind: 'base-image';
      previewId: string;
      mediaType: 'image/png' | 'image/jpeg';
      width: number;
      height: number;
      byteSize: number;
      contentDigest: string;
    };

export interface AtlasManagedImageAdoptionRequest {
  operationId: string;
  previewId: string;
  mapId: string;
  baseRevision: number;
  mapVersion: number;
  mapping:
    | { kind: 'retain-normalized' }
    | {
        kind: 'control-points';
        points: [
          { pixel: { x: number; y: number }; plane: { x: number; y: number } },
          { pixel: { x: number; y: number }; plane: { x: number; y: number } },
          { pixel: { x: number; y: number }; plane: { x: number; y: number } },
        ];
      };
}

/** Event and target locators only. Main reopens source proof for each request. */
export interface AtlasStoryTargetLocator {
  collection: 'objects' | 'connections';
  id: string;
  version: number;
  locationObjectId: string;
  locationId: string;
  locationRef: AuthorityRef;
}
export interface AtlasStoryEventSelection {
  optionsRevision: string;
  event: { episodeId: string; generation: number; annotationId: string; patchId: string };
  ordinalDomainRef: ReadOrdinalDomainRef;
  point: string;
  expectedSource: SourceRef;
  targets: AtlasStoryTargetLocator[];
}
export interface AtlasStoryEventPage {
  projectId: string;
  mapRevision: number;
  optionsRevision: string;
  items: {
    selection: AtlasStoryEventSelection;
    chapterSource: SourceRef;
    commandMetadata: {
      eventRef: AuthorityRef;
      qualificationRef: AuthorityRef;
      sourceScope: AuthorityRef[];
    };
    patch: { subjectId: string; path: string; op: string; publishedSha256: string };
  }[];
  nextCursor?: string;
  completeness: 'complete' | 'incomplete';
  diagnostics: Diagnostic[];
}

/** Input only. Main's actual native producer reconstructs/qualifies its source. */
export type AtlasLocationCardAuthorInput = {
  operationId: string;
  baseRevision: number;
  sourceRevision: string;
} & (
  | { kind: 'replace-card'; locationId: string; card: AssetCard }
  | { kind: 'create-card'; card: AssetCard }
  | { kind: 'copy-card'; sourceLocationId: string; newLocationId: string }
);
export type AtlasLocationLifecycleDelivery = {
  operationId: string;
  correlationId: string;
  card: { receiptId: string; occurrenceKey: string; afterCardsHash: string } | null;
  map: RepositoryDelivery | null;
} & (
  | { status: 'settled' }
  | { status: 'pending_external' | 'unknown' | 'failed-no-effect'; reason: string }
);
export type AtlasLocationCardReadback =
  | {
      status: 'read' | 'changed';
      operationId: string;
      correlationId: string;
      projectId: string;
      workId: string;
      cardReceiptId: string;
      projectSourceRevision: string;
      document: Record<string, unknown>;
    }
  | { status: 'not-found'; operationId: string }
  | {
      status: 'unconfirmed';
      operationId: string;
      correlationId: string;
      outcome: AtlasLocationLifecycleDelivery;
    }
  | {
      status: 'failed';
      operationId: string;
      correlationId?: string;
      cardReceiptId: string | null;
      reason: string;
    };
export type AtlasReconcileDelivery =
  | AtlasAuthorDelivery
  | { status: 'not-found' }
  | { status: 'location-lifecycle'; outcome: AtlasLocationLifecycleDelivery };
export type AtlasLocationAuthorInput = {
  operationId: string;
  baseRevision: number;
  expectedSourceRevision: string;
} & (
  | {
      kind: 'create-bind';
      card: AssetCard;
      objectId: string;
      bindingId: string;
      relationKind: string;
    }
  | { kind: 'merge'; oldId: string; survivorId: string }
  | { kind: 'delete'; locationId: string }
  | { kind: 'restore'; deleteOperationId: string; deleteReceiptId: string }
  | { kind: 'resume'; previousOperationId: string; cardReceiptId: string }
);
export interface AtlasLocationReferencePage {
  projectId: string;
  workId: string;
  sourceRevision: string;
  authorSourceRevision: string;
  mapRevision: number;
  references: {
    locationId: string;
    objectIds: string[];
    bindingIds: string[];
    status: 'available' | 'unavailable';
    target?: AtlasBindingChoice;
  }[];
  unqualifiedBindingIds: string[];
}
export interface AtlasLocationCardSource extends AtlasAuthorRead {
  workId: string;
  document: Record<string, unknown>;
}
/** Fixed operations on the captured real author installation. */
export interface AtlasWorkspaceApi {
  open(input: AtlasWorkspaceCall): Promise<AtlasAuthorRead>;
  read(input: AtlasSessionCall): Promise<AtlasAuthorRead>;
  execute(input: AtlasSessionCall & { request: AtlasAuthorRequest }): Promise<AtlasAuthorDelivery>;
  storyEvents(
    input: AtlasSessionCall & {
      targets: AtlasStoryTargetLocator[];
      horizon: { kind: 'whole-book-author-plan' };
      limit: number;
      cursor?: string;
    },
  ): Promise<AtlasStoryEventPage>;
  executeStory(
    input: AtlasSessionCall & { command: AtlasCommand; selection: AtlasStoryEventSelection },
  ): Promise<AtlasAuthorDelivery>;
  executeStoryRedo(
    input: AtlasSessionCall & {
      request: AtlasAuthorRequest & { kind: 'redo' };
      selection: AtlasStoryEventSelection;
    },
  ): Promise<AtlasAuthorDelivery>;
  reconcile(input: AtlasSessionCall & { operationId: string }): Promise<AtlasReconcileDelivery>;
  locationCardSource(input: AtlasWorkspaceCall): Promise<AtlasLocationCardSource>;
  locationLifecycle(
    input: AtlasSessionCall & { operation: AtlasLocationAuthorInput },
  ): Promise<AtlasLocationLifecycleDelivery>;
  reconcileLocationLifecycle(
    input: AtlasSessionCall & { operationId: string },
  ): Promise<AtlasLocationLifecycleDelivery | { status: 'not-found' }>;
  locationReferences(input: AtlasSessionCall): Promise<AtlasLocationReferencePage>;
  locationCardAuthor(
    input: AtlasSessionCall & { intent: AtlasLocationCardAuthorInput },
  ): Promise<AtlasLocationLifecycleDelivery>;
  locationCardReadback(
    input: AtlasSessionCall & { operationId: string },
  ): Promise<AtlasLocationCardReadback>;
  generate(
    input: AtlasSessionCall & { request: AtlasGenerationRequest },
  ): Promise<AtlasGenerationDelivery>;
  adoptGeneration(
    input: AtlasSessionCall & { operationId: string; candidateId: string; baseRevision: number },
  ): Promise<AtlasAuthorDelivery>;
  sourceNavigation(
    input: AtlasSessionCall & { target: AtlasSourceNavigationSelector },
  ): Promise<AtlasSourceNavigationResult>;
  query(
    input: AtlasSessionCall & { kind: 'route' | 'check'; scope: ReadScope; input: JsonValue },
  ): Promise<JsonValue>;
  sceneReadback(input: AtlasSessionCall & { scope: ReadScope }): Promise<SceneReadback>;
  bindingTargets(
    input: AtlasSessionCall & { search?: string; cursor?: string },
  ): Promise<AtlasBindingPage>;
  resolveEntry(
    input: AtlasSessionCall & { target: AtlasEntryTarget },
  ): Promise<AtlasEntryResolution>;
  contextOptions(input: AtlasSessionCall & { horizonId?: string }): Promise<AtlasContextOptions>;
  selectContext(
    input: AtlasSessionCall & { selection: AtlasContextSelection },
  ): Promise<AtlasSelectedRead>;
  readQualified<K extends CollectionName>(
    input: AtlasSelectedCall & { collection: K; limit?: number; cursor?: string },
  ): Promise<AtlasQualifiedPage<K>>;
  queryQualified(
    input: AtlasSelectedCall & { kind: 'route' | 'check'; input: JsonValue },
  ): Promise<AtlasQualifiedQuery>;
  sceneQualified(
    input: AtlasSelectedCall & { limit?: number; cursor?: string },
  ): Promise<AtlasQualifiedScene>;
  saveArchive(input: AtlasSessionCall): Promise<AtlasFileSaveResult>;
  savePng(
    input: AtlasSessionCall & { image: { mapId: string; revision: number; bytes: Uint8Array } },
  ): Promise<AtlasFileSaveResult>;
  openArchive(input: AtlasSessionCall): Promise<AtlasFilePreview>;
  adoptArchive(
    input: AtlasSessionCall & { adoption: AtlasArchiveAdoptionRequest },
  ): Promise<AtlasArchiveAdoptionDelivery>;
  archiveMapping(
    input: AtlasSessionCall & { discovery: AtlasArchiveDiscoveryRequest },
  ): Promise<AtlasArchiveMappingPage>;
  chooseBaseImage(input: AtlasSessionCall): Promise<AtlasFilePreview>;
  adoptManagedImage(
    input: AtlasSessionCall & { adoption: AtlasManagedImageAdoptionRequest },
  ): Promise<AtlasAuthorDelivery>;
  readPreviewImage(
    input: AtlasSessionCall & { previewId: string },
  ): Promise<{ mediaType: 'image/png' | 'image/jpeg'; bytes: Uint8Array }>;
  readManagedImage(
    input: AtlasSessionCall & { mapId: string; revision: number; assetId: string },
  ): Promise<AtlasManagedImage>;
  discardPreview(input: AtlasSessionCall & { previewId: string }): Promise<void>;
  cancel(input: AtlasWorkspaceCall & { targetRequestId: string }): Promise<void>;
  close(input: AtlasSessionCall): Promise<void>;
}
