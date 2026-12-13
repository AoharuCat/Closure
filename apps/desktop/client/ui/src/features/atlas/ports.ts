import type {
  AtlasCommand,
  AtlasService,
  AtlasWorkspace,
  GeographyCandidate,
  RepositoryDelivery,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasFilePreview,
  AtlasFileSaveResult,
  AtlasManagedImage,
  AtlasBindingPage,
  AtlasContextOptions,
  AtlasContextSelection,
  AtlasEntryResolution,
  AtlasEntryTarget,
  AtlasQualifiedPage,
  AtlasQualifiedQuery,
  AtlasQualifiedScene,
  AtlasSelectedRead,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { CollectionName, JsonValue } from '@closure/shared-contracts/atlas';
import type {
  AtlasGenerationDelivery,
  AtlasGenerationRequest,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type {
  AtlasSourceNavigationResult,
  AtlasSourceNavigationSelector,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { AtlasManagedImageAdoptionRequest } from '@closure/shared-contracts/contracts/atlas-workspace';
import type {
  AtlasStoryEventPage,
  AtlasStoryEventSelection,
  AtlasStoryTargetLocator,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { StoryPatch } from '@closure/shared-contracts/atlas';
import type {
  AtlasArchiveAdoptionDelivery,
  AtlasArchiveAdoptionRequest,
  AtlasArchiveDiscoveryRequest,
  AtlasArchiveMappingPage,
} from '@closure/shared-contracts/contracts/atlas-workspace';

/** Client recovery data only; the native original is the outcome authority. */
export interface EditorArchiveRequest {
  version: 1;
  projectId: string;
  adoption: AtlasArchiveAdoptionRequest;
}

/** Persisted client request only. Main still owns original lookup and qualification. */
export interface EditorStoryRequest {
  version: 1;
  projectId: string;
  command: AtlasCommand;
  selection: AtlasStoryEventSelection;
}
export interface EditorStoryProposal {
  baseRevision: number;
  member: AtlasStoryEventPage['items'][number];
  patch: StoryPatch;
}

/** Native unavailability and the renderer's actual route outcome are separate. */
export type EditorSourceNavigationResult =
  | Extract<AtlasSourceNavigationResult, { status: 'unavailable' }>
  | { status: 'opened' }
  | {
      status: 'not-opened';
      reason: 'project-changed' | 'open-manuscript-differs' | 'route-unavailable';
    };

/** Main retains proof/original work. These methods carry locators only. */
export interface AtlasReadingPort {
  contextOptions(input: { horizonId?: string }, signal: AbortSignal): Promise<AtlasContextOptions>;
  selectContext(selection: AtlasContextSelection, signal: AbortSignal): Promise<AtlasSelectedRead>;
  readQualified<K extends CollectionName>(
    selectionId: string,
    collection: K,
    options: { limit: number; cursor?: string },
    signal: AbortSignal,
  ): Promise<AtlasQualifiedPage<K>>;
  queryQualified(
    selectionId: string,
    kind: 'route' | 'check',
    input: JsonValue,
    signal: AbortSignal,
  ): Promise<AtlasQualifiedQuery>;
  sceneQualified(
    selectionId: string,
    options: { limit: number; cursor?: string },
    signal: AbortSignal,
  ): Promise<AtlasQualifiedScene>;
}

/** File dialogs and byte previews are owned by Main; no renderer path or adoption authority. */
export interface AtlasFilePort {
  saveArchive(signal: AbortSignal): Promise<AtlasFileSaveResult>;
  savePng(
    image: { mapId: string; revision: number; bytes: Uint8Array },
    signal: AbortSignal,
  ): Promise<AtlasFileSaveResult>;
  openArchive(signal: AbortSignal): Promise<AtlasFilePreview>;
  chooseBaseImage(signal: AbortSignal): Promise<AtlasFilePreview>;
  readPreviewImage(
    previewId: string,
    signal: AbortSignal,
  ): Promise<{ mediaType: 'image/png' | 'image/jpeg'; bytes: Uint8Array }>;
  readManagedImage(
    input: { mapId: string; revision: number; assetId: string },
    signal: AbortSignal,
  ): Promise<AtlasManagedImage>;
  discardPreview(previewId: string, signal: AbortSignal): Promise<void>;
}
export type EditorCandidate = GeographyCandidate & {
  candidateId: string;
  sourceInvalidated: boolean;
};
export type EditorGenerationRequest = AtlasGenerationRequest;
export type HistoryIdentity = Pick<
  AtlasCommand,
  'operationId' | 'projectId' | 'baseRevision' | 'actor' | 'intent' | 'preconditions'
>;
/** UI consumes the domain delivery without claiming the native host's proof. */
export type EditorDelivery =
  | { status: 'settled'; delivery: RepositoryDelivery }
  | { status: 'unknown'; operationId: string; reason: string };
/** Host adapters must use the shared repository/service; this interface does not create preload or persistence. */
export interface AtlasEditorPort {
  /** Optional host invalidation subscription; only this project epoch is refreshed. */
  subscribe?(
    projectId: string,
    onChange: (change: { projectId: string; revision?: number }) => void,
  ): () => void;
  read(projectId: string, signal: AbortSignal): Promise<AtlasWorkspace>;
  /** Read-only host service query. Qualifications and coverage remain service-owned. */
  query?: AtlasService['query'];
  edit(command: AtlasCommand, signal: AbortSignal): Promise<EditorDelivery>;
  undo(
    targetOperationId: string,
    identity: HistoryIdentity,
    signal: AbortSignal,
  ): Promise<EditorDelivery>;
  redo(
    targetOperationId: string,
    identity: HistoryIdentity,
    signal: AbortSignal,
  ): Promise<EditorDelivery>;
  reconcile(
    operationId: string,
    signal: AbortSignal,
  ): Promise<EditorDelivery | { status: 'not-found' }>;
  bindingTargets?(
    input: { search?: string; cursor?: string },
    signal: AbortSignal,
  ): Promise<AtlasBindingPage>;
  resolveEntry?(target: AtlasEntryTarget, signal: AbortSignal): Promise<AtlasEntryResolution>;
  generate?(
    request: EditorGenerationRequest,
    signal: AbortSignal,
  ): Promise<AtlasGenerationDelivery>;
  /** Main reopens the original candidate; no renderer deltas or proof metadata. */
  adoptGeneration?(
    input: { operationId: string; candidateId: string; baseRevision: number },
    signal: AbortSignal,
  ): Promise<EditorDelivery>;
  adoptManagedImage?(
    adoption: AtlasManagedImageAdoptionRequest,
    signal: AbortSignal,
  ): Promise<EditorDelivery>;
  /** Only an explicitly not-found original with the same live preview may be resent. */
  canRetryManagedImage?(adoption: AtlasManagedImageAdoptionRequest): boolean;
  archiveMapping?(
    discovery: AtlasArchiveDiscoveryRequest,
    signal: AbortSignal,
  ): Promise<AtlasArchiveMappingPage>;
  adoptArchive?(
    adoption: AtlasArchiveAdoptionRequest,
    signal: AbortSignal,
  ): Promise<AtlasArchiveAdoptionDelivery>;
  /** Local preview ownership only; Main/native must still admit the exact request. */
  canRetryArchive?(adoption: AtlasArchiveAdoptionRequest): boolean;
  storyEvents?(
    input: {
      targets: AtlasStoryTargetLocator[];
      horizon: { kind: 'whole-book-author-plan' };
      limit: number;
      cursor?: string;
    },
    signal: AbortSignal,
  ): Promise<AtlasStoryEventPage>;
  executeStory?(
    request: Pick<EditorStoryRequest, 'command' | 'selection'>,
    signal: AbortSignal,
  ): Promise<EditorDelivery>;
  sourceNavigation?(
    target: AtlasSourceNavigationSelector,
    signal: AbortSignal,
  ): Promise<EditorSourceNavigationResult>;
  openDetail?(
    object: SpatialObject,
    context: { projectId: string; revision: number },
    signal: AbortSignal,
  ): Promise<void>;
  openSubmap?(
    mapId: string,
    context: { projectId: string; revision: number },
    signal: AbortSignal,
  ): Promise<void>;
  displayName?(object: SpatialObject): string;
}
