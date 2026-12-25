import {
  assetCardsSchema,
  atlasSyncOccurrenceSchema,
  atlasSyncProposalSelectionSchema,
  requireProjectDocumentLenient,
} from '@closure/shared-contracts';
import { AtlasReadWork } from './nativeRead';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import {
  qualifyAtlasSyncSource,
  atlasSyncAdditionDiagnostics,
  type AtlasSyncSourceQualification,
} from './syncReview';
import type { AcceptedPublicationReader } from '../narrativeTime/acceptedPatchTimes';
import {
  resolveAtlasSyncProposalInTx,
  resolveAtlasSyncReviewInTx,
  readAtlasSyncApplyApprovalInTx,
} from '../runtime/piDurable/nativeAtlasSyncReview';
import type { AtlasSyncApplyProof } from '@closure/pi-runtime-host/runtime/piDurable/nativeAtlasSyncProof';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { z } from 'zod';
import { projectFieldPatchSchema } from '@closure/shared-contracts/server';
import { onFieldEdited } from '../sync';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  AtlasService,
  FiniteAtlasQueryAdapter,
  applyAtlasCommand,
  undoAtlasCommand,
  redoAtlasCommand,
  serializeAtlasDocument,
  readAtlasDocument,
  createEmptyAtlas,
  applyStoryPatch,
  cloneJson,
  isId,
  isStoryPatches,
  ownValue,
  stableStringify,
  jsonDiagnostics,
  type AtlasCommand,
  type AtlasWorkspace,
  GEOGRAPHY_GENERATOR_VERSION,
  MAX_ATLAS_BYTES,
  type CommandIdentity,
  type CommandPolicy,
  type QualificationPort,
  type RepositoryDelivery,
} from '@closure/shared-contracts/atlas';
import { AtlasInstallationUnknownError, AtlasRepositoryError } from '@closure/creative-domains/atlas/repository';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import {
  resolveProjectWorkIdentity,
  observeSourceLive,
  reportSourceObservation,
} from '../fs/sourceObserver';
import { withProjectLock, isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import { registerSelfWrite } from '../fs/projectWatcher';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  readNativeChapterProjectDocumentWithSha,
  nativeChapterCreativeMutations,
  assertNativeChapterSourceCurrent,
} from '../runtime/nativeChapterSourceReceipt';
import { nativeChapterSourceMutationSchema } from '../runtime/nativeChapterSourceSchemas';
import {
  nativeConsumedFileStateSchema,
  readNativeConsumedFile,
} from '@closure/storage-engine/fs/nativeConsumedFiles';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createNativeAuthorActionWriter } from '../runtime/piDurable/nativeAuthorActionWrite';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { newDecisionId, PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import {
  withNativeReadonlyConnection,
  withNativeReadonlySnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  projectReadContextFacts,
  readReadContextProjectFacts,
} from '@closure/storage-engine/fs/readContextProjectFacts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  LeafAuthorityRefusedError,
  type BeginLeafOccurrenceInput,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import type { NativeOriginalRequestBookend } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import { effectApplied } from '../ipc/toolHandlers/effectEvidence';
import {
  atlasAgentIdentity,
  buildAtlasCommandFromAgentParams,
  readAtlasAgentProof,
  type AtlasAgentProof,
  type AtlasAgentIdentity,
  type AtlasAgentToolContext,
  type AtlasNativeAgentResult,
} from './agentActions';
import { snapshotAtlasJsonToLocalHistory } from './syncAutoReflow';
import { createAtlasProjectStorageHost } from '@closure/creative-domains/atlas/projectStorageHost';
import {
  atlasGenerationInputSchema,
  atlasGenerationCandidateSchema,
  resolveAtlasGeneration,
  computeAtlasGeneration,
  atlasGenerationAdoptionCommand,
  manualGenerationDiagnostics,
  type AtlasNativeGenerationInput,
  type AtlasNativeGenerationDelivery,
} from './generation';
export type { AtlasNativeGenerationInput, AtlasNativeGenerationDelivery } from './generation';
import {
  atlasManagedImageRequestSchema,
  atlasManagedImageDiagnostics,
  prepareAtlasManagedImage,
  type AtlasManagedImagePayload,
  type AtlasManagedImagePreview,
  type AtlasManagedImageRequest,
} from '@closure/creative-domains/atlas/managedImageAdoption';
import {
  installAtlasArchiveAssets,
  installAtlasManagedImage,
  type AtlasManagedAssetInstallation,
} from '@closure/creative-domains/atlas/managedAssetInstall';
import {
  assertAtlasFileCapture,
  assertOrdinaryAtlasPath,
  ATLAS_IMAGE_LIMITS,
  decodeAtlasImageWithNativeImage,
  qualifyAtlasImage,
  readAtlasFileBytes,
  type AtlasImageDecoder,
} from '@closure/creative-domains/atlas/managedAssets';
export type { AtlasManagedImageRequest, AtlasManagedImagePreview } from '@closure/creative-domains/atlas/managedImageAdoption';

import {
  atlasArchiveRequestSchema,
  atlasArchiveCommand,
  prepareAtlasArchive,
  atlasArchiveDiscoverySchema,
  discoverAtlasArchive,
  type AtlasArchiveDiscoveryRequest,
  type AtlasArchivePayload,
  type AtlasArchivePreview,
  type AtlasArchiveRequest,
  type AtlasArchiveDelivery,
} from './archiveAdoption';
import { readAtlasBindingCatalog, parseAtlasBindingTarget } from './bindingTargets';
import {
  atlasLocationLifecycleRequestSchema,
  atlasLocationCardAuthorRequestSchema,
  atlasLocationCardPlanSchema,
  projectAtlasLocationCards,
  projectAtlasLocationMap,
  type AtlasLocationLifecycleRequest,
  type AtlasLocationCardAuthorRequest,
  type AtlasLocationMapRequest,
} from './locationLifecycle';
import type { AtlasBindingChoice } from '@closure/shared-contracts/contracts/atlas-workspace';
import { sourceRefSchema } from '@closure/shared-contracts/contracts/source-lifecycle';
export type {
  AtlasArchiveRequest,
  AtlasArchivePreview,
  AtlasArchiveDelivery,
} from './archiveAdoption';

import type { AtlasStoryQualification } from './storyAuthoring';
import {
  atlasAgentOperationProofSchema,
  readAtlasOperationParentProof,
  atlasOperationIdentity,
  atlasAgentOperationIdentity,
  atlasPostProjectionSchema,
  type AtlasAgentOperationProof,
  type AtlasAgentOperationAdmission,
  type AtlasPostProjectionTarget,
  type AtlasNativeHistoryProof,
  type AtlasOuterIdentity,
  type AtlasInnerIdentity,
} from './agentOperationProof';
import { resolveAtlasAgentGeneration, atlasAgentGenerationAdoptionCommand } from './generation';
import {
  recordAtlasAssociation,
  recordAtlasOperationPhase,
  stageAtlasOperationResponse,
  readAtlasOuterRow,
  readAtlasOuterProducer,
  readAtlasLink,
  readAtlasInnerTerminalInTx,
  readAtlasSealedRefusalInTx,
  readAtlasStoredTerminalInTx,
  readAtlasPriorUnknownDeliveryInTx,
  atlasTerminalSchema,
  readAtlasOriginalRecord,
  type AtlasAgentOperationResult,
} from './agentOperationRecords';

import {
  key,
  nativeRequestSchema,
  requestSchema,
  actionSchema,
  authorAuthoritySchema,
  type Action,
  type Original,
} from './agentOperationRecords';

/** Captured Main callback only. A renderer's JSON is never a source proof. */
export type AtlasStoryCommandSourceSupplier = (input: {
  workspace: AtlasWorkspace;
  raw: string | null;
  command: AtlasCommand;
  signal: AbortSignal;
}) => Promise<AtlasStoryQualification>;

/** Main-only redo input; selection remains explicit caller data, not authority. */
export type AtlasStoryRedoRequest = {
  kind: 'redo';
  targetOperationId: string;
  identity: CommandIdentity;
};
export type AtlasStoryRedoSourceSupplier = (input: {
  workspace: AtlasWorkspace;
  raw: string | null;
  request: AtlasStoryRedoRequest;
  fullCoreCommand: AtlasCommand;
  directProofCommand: AtlasCommand;
  selection: AtlasStoryQualification['evaluated'];
  signal: AbortSignal;
}) => Promise<AtlasStoryQualification>;
type StoryRedoMapping = {
  request: AtlasStoryRedoRequest;
  requestSha256: string;
  mapRevision: number;
  rawSha256: string | null;
  rootActionSha256: string;
  undoOperationId: string;
  undoActionSha256: string;
  fullCoreCommand: AtlasCommand;
  fullCoreCommandSha256: string;
  directProofCommand: AtlasCommand;
  directProofCommandSha256: string;
};
type StoryRedoAdmission = {
  mapping: StoryRedoMapping;
  selection: AtlasStoryQualification['evaluated'];
};

/** Only the Main-held archive producer constructs argument8; other lanes stay5/6/7. */
type NativeArchiveExecutionTuple = [
  request: Extract<AtlasNativeRequest, { kind: 'edit' }>,
  options: { signal: AbortSignal; decodeImage?: AtlasImageDecoder },
  generationCandidateId: undefined,
  agent: undefined,
  managedImage: undefined,
  qualifyStory: undefined,
  redoSource: undefined,
  archive: AtlasArchivePayload,
];

export const ATLAS_ACTION_KIND = 'closure.atlas-action';
const TOOL = 'atlas_author_command',
  MANIFEST = 'closure.atlas-author-command/1';
export type AtlasNativeRequest =
  | { kind: 'edit'; command: AtlasCommand }
  | { kind: 'undo' | 'redo'; targetOperationId: string; identity: CommandIdentity };
export type AtlasNativeDelivery =
  | {
      status: 'settled';
      delivery: RepositoryDelivery;
      native: { conversationId: string; occurrenceKey: string };
    }
  | { status: 'unknown'; operationId: string; reason: string };
export type AtlasNativeReadService = Pick<AtlasService, 'read' | 'query'> & {
  sceneReadback: AtlasService['describeScene'];
};
export interface AtlasNativeInstallation {
  runtime: ClosurePiDurableRuntime;
  actor: string;
  projectId: string;
  capture: {
    readonly projectPath: string;
    readonly signal?: AbortSignal;
    assertCurrent(): void;
    renewOwner?(): void;
  };
  context?: Context;
}
const sha = z.string().regex(/^[a-f0-9]{64}$/);
type Replacement = {
  original: Original;
  signal: AbortSignal;
  attempted: boolean;
  installed: boolean;
  nextRaw: string;
  managedInstallation?: AtlasManagedAssetInstallation;
  checkStory?: () => void;
  archiveInstallations?: AtlasManagedAssetInstallation[];
  archiveReadWitness?: () => void;
};
type Occurrence = {
  occurrence_key: string;
  status: string;
  params_hash: string;
  manifest_revision: string;
  authority_json: string;
  result_json: string | null;
  evidence_json: string | null;
  claim_json: string | null;
};
type NativeCommandResult = { outcome: AtlasNativeDelivery; confirmedApplied: boolean };
const LOCATION_CARD = 'atlas_location_card',
  LOCATION_MAP = 'atlas_location_map';
const LOCATION_CARD_MANIFEST = 'closure.atlas-location-card/1',
  LOCATION_MAP_MANIFEST = 'closure.atlas-location-map/1';
const cardReceiptBodySchema = z
  .object({
    correlationId: key,
    actionHash: sha,
    occurrenceKey: z.string().min(1).max(1024),
    beforeSource: nativeConsumedFileStateSchema,
    afterSource: nativeConsumedFileStateSchema,
    afterCardsHash: sha,
    mutation: nativeChapterSourceMutationSchema,
    syncEvent: z.unknown(),
    sourceObservations: z.array(sourceRefSchema).length(2),
  })
  .strict();
const locationCardReceiptSchema = cardReceiptBodySchema
  .extend({ receiptId: z.string().min(1).max(512) })
  .strict();
type LocationCardReceipt = z.infer<typeof locationCardReceiptSchema>;
const locationMapPlanSchema = z
  .object({
    request: nativeRequestSchema,
    choice: z.custom<AtlasBindingChoice>(),
    cardReceiptId: z.string().min(1).max(512),
    source: nativeConsumedFileStateSchema,
    nextSha256: sha,
    plannedReceipt: z.unknown(),
  })
  .strict();
type LocationMapPlan = z.infer<typeof locationMapPlanSchema>;
type LocationReplacement = {
  original: Original;
  plan: LocationMapPlan;
  signal: AbortSignal;
  attempted: boolean;
  installed: boolean;
  nextRaw: string;
};
export type AtlasLocationLifecycleDelivery = {
  operationId: string;
  correlationId: string;
  card: LocationCardReceipt | null;
  map: RepositoryDelivery | null;
} & (
  | { status: 'settled' }
  | { status: 'pending_external' | 'unknown' | 'failed-no-effect'; reason: string }
);
export type AtlasNativeReconcileDelivery =
  | AtlasNativeDelivery
  | { status: 'not-found' }
  | { status: 'location-lifecycle'; outcome: AtlasLocationLifecycleDelivery };
export type AtlasLocationCardReadback =
  | {
      status: 'read' | 'changed';
      operationId: string;
      correlationId: string;
      projectId: string;
      workId: string;
      card: LocationCardReceipt;
      source: z.infer<typeof nativeConsumedFileStateSchema>;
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
      card: LocationCardReceipt | null;
      reason: string;
    };
const noEffectSchema = z
  .object({
    kind: z.literal('native-atlas-no-effect'),
    version: z.literal(1),
    actionHash: sha,
    occurrenceKey: key,
    resultHash: sha,
    basis: z.enum([
      'live-writer-not-attempted',
      'never-dispatched',
      'no-attempt-marker',
      'recorded-no-attempt',
    ]),
  })
  .strict();
type NoEffectBasis = z.infer<typeof noEffectSchema>['basis'];
const unknownClaimSchema = z
  .object({
    kind: z.literal('native-atlas-unknown'),
    version: z.literal(1),
    actionHash: sha,
    attempted: z.boolean(),
    failures: z.array(z.object({ stage: z.string(), error: z.string() }).strict()),
  })
  .strict();
const identityOf = (r: AtlasNativeRequest) => (r.kind === 'edit' ? r.command : r.identity);
const hashRaw = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('hex');
const fail = (reason: string): never => {
  throw new AtlasRepositoryError(reason, `atlas-native:${reason}`);
};
function requireAtlas(value: unknown, reason: string): asserts value {
  if (!value) fail(reason);
}
function decode(raw: string | null, projectId: string): AtlasWorkspace {
  if (raw === null) return createEmptyAtlas(projectId);
  const read = readAtlasDocument(raw, projectId);
  if (read.status !== 'ok')
    throw new AtlasRepositoryError(read.status, 'Preserve the original Atlas document.', raw);
  return read.workspace;
}
const preimage = (raw: string | null, workspace: AtlasWorkspace) =>
  raw === null
    ? { kind: 'absent' as const, revision: 0 as const }
    : {
        kind: 'present' as const,
        sha256: hashRaw(raw),
        bytes: Buffer.byteLength(raw),
        revision: workspace.revision,
      };

/** Main-only installation on the existing runtime; no ledger, scheduler or model call. */
export function installAtlasNativeHost(input: AtlasNativeInstallation) {
  const { runtime, capture, actor, projectId } = input,
    projectPath = capture.projectPath;
  const context = input.context ?? BACKGROUND_CONTEXT;
  requireAtlas(runtime.services.preparationProjectPath === projectPath, 'runtime-project-mismatch');
  const assertCurrent = () => {
    capture.signal?.throwIfAborted();
    capture.assertCurrent();
  };
  const registered = (signal?: AbortSignal) => {
    assertCurrent();
    signal?.throwIfAborted();
    const record = getProjectById(projectId);
    requireAtlas(
      record?.path === projectPath && !record.deletedAt && !record.identityBackfillPending,
      'registration-changed',
    );
    assertSafePath(projectPath);
    const identity = resolveProjectWorkIdentity(projectPath);
    requireAtlas(
      identity.ok && identity.identity.registryId === projectId,
      'work-identity-unavailable',
    );
    const raw = readNativeChapterProjectDocumentWithSha(projectPath);
    const meta = z.object({ id: key }).passthrough().parse(raw.doc.meta);
    requireAtlas(meta.id === identity.identity.workId, 'work-identity-changed');
    return { workId: identity.identity.workId, source: raw.source, doc: raw.doc };
  };
  const workId = registered().workId;
  const agentDependencies = { runtime, actor, projectPath, projectId, workId };
  let agentAdmission:
    | {
        identity: AtlasAgentIdentity;
        original: NativeOriginalRequestBookend;
        proof: AtlasAgentProof;
      }
    | undefined;
  let derivingAgentDecision: Original | undefined;
  let agentOperationAdmission: AtlasAgentOperationAdmission | undefined;
  type CommandWitness =
    | { kind: 'edit' }
    | Pick<
        Extract<AtlasPostProjectionTarget, { kind: 'adopt' }>,
        | 'kind'
        | 'candidateId'
        | 'candidateOriginalEntryId'
        | 'candidateActionHash'
        | 'candidateOccurrenceKey'
        | 'candidateHash'
      >
    | { kind: 'undo'; original: AtlasNativeHistoryProof }
    | { kind: 'redo'; original: AtlasNativeHistoryProof; selectedUndo: AtlasNativeHistoryProof };
  const agentCommandWitnesses = new WeakMap<AtlasAgentOperationAdmission, CommandWitness>();
  const associateAtlasOriginal = (identity: AtlasInnerIdentity) =>
    recordAtlasAssociation(runtime, identity);
  const recordAtlasPhase = (
    identity: AtlasInnerIdentity,
    phase: 'computation-started' | 'application-attempt',
  ) => recordAtlasOperationPhase(runtime, identity, phase);
  let managedAdmission:
    | { payload: AtlasManagedImagePayload; preview: AtlasManagedImagePreview }
    | undefined;
  let archiveAdmission: { payload: AtlasArchivePayload; preview: AtlasArchivePreview } | undefined;
  let syncAdmission:
    | {
        source: AtlasSyncSourceQualification;
        original: NativeOriginalRequestBookend;
        params: Record<string, unknown>;
        proof: AtlasSyncApplyProof;
        validateRead: (read: () => void) => void;
      }
    | undefined;
  function qualifySync(
    tx: BetterSqliteTransactionContext,
    proof: AtlasSyncApplyProof,
    command: AtlasCommand,
  ) {
    const admission = syncAdmission;
    requireAtlas(
      admission &&
        nativeSourceHash(admission.proof) === nativeSourceHash(proof) &&
        nativeSourceHash(command) === proof.commandSha256,
      'sync-live-admission-required',
    );
    withNativeReadonlyConnection(projectPath, () =>
      admission.validateRead(() => {
        const reviewed = resolveAtlasSyncReviewInTx(
          tx,
          proof.producer.operation,
          proof.review.occurrence,
          admission.source.work,
        );
        requireAtlas(
          nativeSourceHash(reviewed.locator) === nativeSourceHash(proof.review),
          'sync-review-result-changed',
        );
        const current = readAtlasSyncApplyApprovalInTx(
          tx,
          runtime,
          admission.original,
          admission.params,
          proof.proposal,
          reviewed,
          admission.source,
        );
        requireAtlas(
          nativeSourceHash(current) === nativeSourceHash(proof),
          'sync-source-review-approval-changed',
        );
        admission.source.assertSourcesCurrent();
      }),
    );
  }
  const lock = <T>(fn: () => Promise<T>) =>
    isProjectLockHeld(projectPath) ? fn() : withProjectLock(projectPath, fn);
  const checkOriginalProject = (original: Original) => {
    const packet = original.action.packet;
    requireAtlas(
      packet.projectPath === projectPath &&
        packet.registryId === projectId &&
        packet.workId === workId,
      'original-project-mismatch',
    );
  };
  const checkSource = (action: Action, signal?: AbortSignal) => {
    const current = registered(signal);
    requireAtlas(
      current.workId === action.packet.workId &&
        nativeSourceHash(current.source) === nativeSourceHash(action.packet.source),
      'project-source-changed',
    );
    return current;
  };
  function qualifyAgent(
    tx: BetterSqliteTransactionContext,
    proof: AtlasAgentProof,
    command: AtlasCommand,
  ) {
    const admission = agentAdmission;
    requireAtlas(
      admission &&
        nativeSourceHash(admission.proof) === nativeSourceHash(proof) &&
        nativeSourceHash(command) === proof.commandHash &&
        nativeSourceHash(admission.identity.command) === proof.commandHash,
      'agent-live-admission-required',
    );
    requireAtlas(
      nativeSourceHash(
        readAtlasAgentProof(tx, agentDependencies, admission.identity, admission.original),
      ) === nativeSourceHash(proof),
      'agent-parent-approval-changed',
    );
  }
  function checkStory(
    proof: AtlasStoryQualification,
    workspace: AtlasWorkspace,
    command: AtlasCommand,
  ) {
    requireAtlas(
      proof.commandSha256 === nativeSourceHash(command) &&
        nativeSourceHash(proof.command) === proof.commandSha256 &&
        proof.mapRevision === workspace.revision,
      'story-proof-command-mismatch',
    );
    return proof.check(workspace, command);
  }
  function storyRedoMapping(
    workspace: AtlasWorkspace,
    request: AtlasNativeRequest,
    raw: string | null,
  ): StoryRedoMapping {
    requireAtlas(request.kind === 'redo', 'story-native-redo-required');
    const redoRequest: AtlasStoryRedoRequest = { ...request, kind: 'redo' };
    const derived: { command?: AtlasCommand } = {};
    const preview = redoAtlasCommand(workspace, request.targetOperationId, request.identity, {
      check(_workspace, command) {
        derived.command = cloneJson(command);
        return [
          {
            code: 'story-redo-source-required',
            message: 'Story redo requires fresh accepted source qualification.',
          },
        ];
      },
    });
    const fullCoreCommand = derived.command;
    requireAtlas(
      fullCoreCommand &&
        preview.receipt.status === 'rejected' &&
        preview.receipt.diagnostics.length === 1 &&
        preview.receipt.diagnostics[0].code === 'story-redo-source-required',
      'story-redo-core-refused',
    );
    requireAtlas(
      fullCoreCommand.intent === 'story_change' &&
        fullCoreCommand.redoOf === request.targetOperationId &&
        !fullCoreCommand.undoOf &&
        !fullCoreCommand.generationAdoption &&
        fullCoreCommand.deltas.length === 0,
      'story-native-redo-required',
    );
    const { redoOf: _redoOf, ...directProofCommand } = fullCoreCommand;
    const recorded = withNativeReadonlySnapshot(projectPath, (tx) => {
      const root = findOriginal(tx, request.targetOperationId);
      requireAtlas(
        root && readCommandResult(tx, root, workspace, raw).confirmedApplied,
        'story-confirmed-native-history-required',
      );
      const rootEvent = root.action.event;
      requireAtlas(
        rootEvent.kind === 'command' &&
          rootEvent.request.kind === 'edit' &&
          rootEvent.request.command.intent === 'story_change' &&
          !rootEvent.request.command.undoOf &&
          !rootEvent.request.command.redoOf,
        'story-direct-native-history-required',
      );
      const rootCommand = rootEvent.request.command;
      const rootHistory = workspace.history.find(
        (entry) => entry.operationId === request.targetOperationId,
      );
      const rootStored = ownValue(workspace.receipts, request.targetOperationId);
      const normalized = {
        ...directProofCommand,
        operationId: rootCommand.operationId,
        baseRevision: rootCommand.baseRevision,
      };
      requireAtlas(
        rootHistory?.intent === 'story_change' &&
          rootHistory.deltas.length === 0 &&
          rootStored &&
          rootStored.fingerprint === stableStringify(rootCommand) &&
          nativeSourceHash(normalized) === nativeSourceHash(rootCommand) &&
          nativeSourceHash(rootHistory.storyPatches) ===
            nativeSourceHash(fullCoreCommand.storyPatches),
        'story-native-redo-mismatch',
      );
      const undoHistory = [...workspace.history]
        .reverse()
        .find((entry) => entry.undoOf === request.targetOperationId);
      requireAtlas(
        undoHistory?.intent === 'story_change' && undoHistory.deltas.length === 0,
        'story-confirmed-native-undo-required',
      );
      const undo = findOriginal(tx, undoHistory.operationId);
      requireAtlas(
        undo && readCommandResult(tx, undo, workspace, raw).confirmedApplied,
        'story-confirmed-native-undo-required',
      );
      const undoEvent = undo.action.event;
      requireAtlas(
        undoEvent.kind === 'command' &&
          undoEvent.request.kind === 'undo' &&
          undoEvent.request.targetOperationId === request.targetOperationId &&
          undoEvent.request.identity.operationId === undoHistory.operationId,
        'story-native-undo-mismatch',
      );
      const undoStored = ownValue(workspace.receipts, undoHistory.operationId);
      const expectedUndo = {
        ...directProofCommand,
        operationId: undoEvent.request.identity.operationId,
        baseRevision: undoEvent.request.identity.baseRevision,
        actor: undoEvent.request.identity.actor,
        undoOf: request.targetOperationId,
      };
      requireAtlas(
        undoStored &&
          undoStored.fingerprint === stableStringify(expectedUndo) &&
          nativeSourceHash(undoStored.receipt) === nativeSourceHash(undoEvent.plannedReceipt) &&
          nativeSourceHash(undoHistory.storyPatches) ===
            nativeSourceHash(fullCoreCommand.storyPatches),
        'story-native-undo-mismatch',
      );
      return {
        rootActionSha256: nativeSourceHash(root.action),
        undoOperationId: undoHistory.operationId,
        undoActionSha256: nativeSourceHash(undo.action),
      };
    });
    return {
      request: redoRequest,
      requestSha256: nativeSourceHash(request),
      mapRevision: workspace.revision,
      rawSha256: raw === null ? null : hashRaw(raw),
      ...recorded,
      fullCoreCommand,
      fullCoreCommandSha256: nativeSourceHash(fullCoreCommand),
      directProofCommand,
      directProofCommandSha256: nativeSourceHash(directProofCommand),
    };
  }
  function assertStoryRedoMapping(
    proof: AtlasStoryQualification,
    workspace: AtlasWorkspace,
    request: AtlasNativeRequest,
    raw: string | null,
    admission: StoryRedoAdmission,
    command?: AtlasCommand,
  ) {
    const current = storyRedoMapping(workspace, request, raw),
      expected = admission.mapping;
    requireAtlas(
      nativeSourceHash(current) === nativeSourceHash(expected) &&
        (!command || nativeSourceHash(command) === expected.fullCoreCommandSha256) &&
        nativeSourceHash(expected.fullCoreCommand) === expected.fullCoreCommandSha256 &&
        nativeSourceHash(expected.directProofCommand) === expected.directProofCommandSha256 &&
        proof.commandSha256 === expected.directProofCommandSha256 &&
        nativeSourceHash(proof.command) === proof.commandSha256 &&
        proof.mapRevision === expected.mapRevision &&
        nativeSourceHash(proof.evaluated) === nativeSourceHash(admission.selection),
      'story-redo-proof-mapping-mismatch',
    );
  }
  function storyRetraction(
    workspace: AtlasWorkspace,
    command: AtlasCommand,
    request: AtlasNativeRequest,
    raw: string | null,
  ) {
    requireAtlas(
      request.kind === 'undo' &&
        command.undoOf === request.targetOperationId &&
        !command.redoOf &&
        !command.generationAdoption &&
        command.deltas.length === 0,
      'story-native-undo-required',
    );
    withNativeReadonlySnapshot(projectPath, (tx) => {
      const original = findOriginal(tx, request.targetOperationId);
      requireAtlas(
        original && readCommandResult(tx, original, workspace, raw).confirmedApplied,
        'story-confirmed-native-history-required',
      );
      const event = original.action.event;
      requireAtlas(
        event.kind === 'command' &&
          event.request.kind === 'edit' &&
          event.request.command.intent === 'story_change' &&
          !event.request.command.undoOf &&
          !event.request.command.redoOf,
        'story-direct-native-history-required',
      );
      const history = workspace.history.find(
        (entry) => entry.operationId === request.targetOperationId,
      );
      const stored = ownValue(workspace.receipts, request.targetOperationId);
      const { undoOf: _undoOf, ...direct } = command;
      const normalized = {
        ...direct,
        operationId: event.request.command.operationId,
        baseRevision: event.request.command.baseRevision,
      };
      requireAtlas(
        history?.intent === 'story_change' &&
          history.deltas.length === 0 &&
          stored &&
          stored.fingerprint === stableStringify(event.request.command) &&
          nativeSourceHash(normalized) === nativeSourceHash(event.request.command) &&
          nativeSourceHash(history.storyPatches) === nativeSourceHash(command.storyPatches),
        'story-native-inverse-mismatch',
      );
    });
    // Retract only the recorded event overlay. Core restore still owns its exact
    // inverse/latest-history checks; unrelated later authored fields are kept.
    for (const patch of command.storyPatches ?? []) {
      const target = ownValue<
        AtlasWorkspace['objects'][string] | AtlasWorkspace['connections'][string]
      >(workspace[patch.collection], patch.id);
      requireAtlas(
        target?.adoption === 'adopted' && !target.locks?.length && applyStoryPatch(target, patch),
        'story-retraction-not-applicable',
      );
    }
    return [];
  }
  function isQualifiedAgentStoryChange(workspace: AtlasWorkspace, command: AtlasCommand): boolean {
    if (
      command.intent !== 'story_change' ||
      !command.eventRef ||
      !command.qualificationRef ||
      !Array.isArray(command.storyPatches) ||
      command.storyPatches.length === 0 ||
      !isStoryPatches(command.storyPatches) ||
      command.generationAdoption ||
      command.archiveAdoption ||
      command.extensionChanges ||
      command.undoOf ||
      command.redoOf
    ) {
      return false;
    }
    for (const patch of command.storyPatches) {
      const entity =
        patch.collection === 'objects'
          ? ownValue(workspace.objects, patch.id)
          : ownValue(workspace.connections, patch.id);
      if (
        !entity ||
        entity.adoption !== 'adopted' ||
        entity.version !== patch.version ||
        entity.locks?.length ||
        !applyStoryPatch(entity, patch)
      ) {
        return false;
      }
    }
    return true;
  }
  const policyFor = (
    generationCandidateId?: string,
    raw?: string | null,
    agent?: AtlasAgentProof,
    managedImage?: AtlasManagedImagePayload,
    story?: AtlasStoryQualification,
    request?: AtlasNativeRequest,
    storyRedo?: StoryRedoAdmission,
    archive?: AtlasArchivePayload,
    sync?: AtlasSyncApplyProof,
  ): CommandPolicy => ({
    check: (workspace, command) => {
      if (archive) {
        qualifyArchive(archive);
        const expected = atlasArchiveCommand(workspace, actor, workId, archive);
        return expected.status === 'ready' &&
          nativeSourceHash(expected.command) === nativeSourceHash(command)
          ? []
          : [
              {
                code: 'archive-command-mismatch',
                message: 'Archive import requires its exact Main-derived command.',
              },
            ];
      }
      const managedDiagnostics = atlasManagedImageDiagnostics(workspace, command, managedImage);
      if (managedDiagnostics.length) return managedDiagnostics;
      if (agentOperationAdmission !== undefined)
        return checkAgentOperationCommandPolicy(
          workspace,
          command,
          request,
          generationCandidateId,
          raw,
          agentOperationAdmission,
        );
      if (sync) {
        requireAtlas(
          syncAdmission &&
            nativeSourceHash(workspace) === nativeSourceHash(syncAdmission.source.workspace),
          'sync-map-cut-changed',
        );
        withNativeReadonlySnapshot(projectPath, (tx) => qualifySync(tx, sync, command));
        return atlasSyncAdditionDiagnostics(
          workspace,
          command,
          syncAdmission.source.proposal.selection.locationObjectId,
        );
      }
      if (agent) {
        const isDesign =
          command.intent === 'design_revision' &&
          !command.qualificationRef &&
          !command.eventRef &&
          !command.sourceScope &&
          !command.storyPatches &&
          !command.generationAdoption &&
          !command.archiveAdoption &&
          !command.extensionChanges &&
          !command.undoOf &&
          !command.redoOf;
        const isStory = isQualifiedAgentStoryChange(workspace, command);
        if (command.actor.id !== actor || command.actor.kind !== 'ai' || (!isDesign && !isStory))
          return [
            {
              code: 'agent-design-only',
              message: 'A qualified native AI design revision or story_change is required.',
            },
          ];
        withNativeReadonlySnapshot(projectPath, (tx) => qualifyAgent(tx, agent, command));
        return manualGenerationDiagnostics(workspace, command);
      }
      if (command.actor.id !== actor || command.actor.kind !== 'author')
        return [
          { code: 'manual-author-required', message: 'The captured author command is required.' },
        ];
      if ((command.undoOf || command.redoOf) && (!request || request.kind === 'edit'))
        return [
          {
            code: 'native-history-request-required',
            message: 'Use the native selective history operation.',
          },
        ];
      if (command.intent === 'story_change') {
        if (request?.kind === 'undo' && raw !== undefined)
          return storyRetraction(workspace, command, request, raw);
        if (request?.kind === 'redo') {
          if (!story || !storyRedo || raw === undefined)
            return [
              {
                code: 'story-redo-source-required',
                message: 'Story redo requires fresh accepted source qualification.',
              },
            ];
          assertStoryRedoMapping(story, workspace, request, raw, storyRedo, command);
          return checkStory(story, workspace, storyRedo.mapping.directProofCommand);
        }
        if (!story || request?.kind !== 'edit')
          return [
            {
              code: 'story-source-required',
              message: 'The exact Main source qualification is required.',
            },
          ];
        return checkStory(story, workspace, command);
      }
      if (command.intent === 'plan' || command.intent === 'candidate') {
        if (
          command.eventRef ||
          command.qualificationRef ||
          command.storyPatches ||
          command.generationAdoption ||
          command.archiveAdoption ||
          command.extensionChanges ||
          command.sourceScope?.length
        )
          return [
            {
              code: 'ordinary-draft-only',
              message:
                'An ordinary isolated author plan or candidate cannot assert qualified story or adoption.',
            },
          ];
        return manualGenerationDiagnostics(workspace, command);
      }
      if (command.intent !== 'design_revision' || command.qualificationRef || command.eventRef)
        return [
          {
            code: 'manual-design-only',
            message: 'The captured author design command is required.',
          },
        ];
      if (command.generationAdoption)
        return generationCandidateId === command.generationAdoption.candidateId
          ? []
          : [
              {
                code: 'generation-adoption-authority',
                message: 'Renderer metadata is not native generation permission.',
              },
            ];
      return manualGenerationDiagnostics(workspace, command);
    },
    authorizeGenerationAdoption: (workspace, command) => {
      if (
        !generationCandidateId ||
        raw === undefined ||
        command.generationAdoption?.candidateId !== generationCandidateId
      )
        return [
          {
            code: 'generation-adoption-authority',
            message: 'A native completed candidate is required.',
          },
        ];
      withNativeReadonlySnapshot(projectPath, (tx) =>
        checkGenerationCommand(tx, generationCandidateId, raw, workspace, command),
      );
      return [];
    },
    authorizeArchiveAdoption: (workspace, command) => {
      if (archive) {
        qualifyArchive(archive);
        const expected = atlasArchiveCommand(workspace, actor, workId, archive);
        return expected.status === 'ready' &&
          nativeSourceHash(expected.command) === nativeSourceHash(command)
          ? []
          : [
              {
                code: 'archive-command-mismatch',
                message:
                  'Only the exact captured ZIP deltas and namespace preimages are authorized.',
              },
            ];
      }
      if (!request || request.kind === 'edit')
        return [
          {
            code: 'archive-adoption-authority',
            message:
              'Archive annotations require the actual Main producer or dedicated native history restore.',
          },
        ];
      withNativeReadonlySnapshot(projectPath, (tx) =>
        archiveHistoryProof(tx, workspace, command, raw ?? currentAtlasRaw()),
      );
      return [];
    },
  });
  const policy = policyFor();
  let armed: Action | undefined;
  let replacement: Replacement | undefined;
  let locationReplacement: LocationReplacement | undefined;
  let derivingLocationDecision: ((tx: BetterSqliteTransactionContext) => void) | undefined;
  const readOriginal = (tx: BetterSqliteTransactionContext, entryId: number): Original =>
    readAtlasOriginalRecord(tx, agentDependencies, entryId);
  function findOriginal(tx: BetterSqliteTransactionContext, operationId: string) {
    const rows = tx.allSync<{ id: number }>(
      `SELECT id FROM entries WHERE json_extract(record,'$.kind')=?
      AND json_extract(record,'$.data.packet.registryId')=? AND json_extract(record,'$.data.packet.operationId')=?
      AND json_extract(record,'$.data.packet.workId')=? AND json_extract(record,'$.data.packet.projectPath')=?
      AND json_extract(record,'$.data.event.kind') IN ('command','generation','location-lifecycle') LIMIT 2`,
      ATLAS_ACTION_KIND,
      projectId,
      operationId,
      workId,
      projectPath,
    );
    requireAtlas(rows.length < 2, 'operation-original-ambiguous');
    return rows[0] ? readOriginal(tx, rows[0].id) : undefined;
  }
  function recoverAppendedOriginal(action: Action) {
    const original = withNativeReadonlySnapshot(projectPath, (tx) =>
      findOriginal(tx, action.packet.operationId),
    );
    if (original)
      requireAtlas(
        nativeSourceHash(original.action) === nativeSourceHash(action),
        'operation-id-conflict',
      );
    return original;
  }
  const sessionOf = (o: Original) => `atlas:${o.conversationId}:${o.action.packet.operationId}`;
  const leafOf = (o: Original): BeginLeafOccurrenceInput => ({
    occurrenceKey: `${sessionOf(o)}:leaf`,
    toolId: TOOL,
    origin: ATLAS_ACTION_KIND,
    sessionId: sessionOf(o),
    params: nativeSourceJson(o.action),
    manifestRevision: MANIFEST,
  });
  const qualify = (tx: BetterSqliteTransactionContext, o: Original, signal?: AbortSignal) => {
    checkSource(o.action, signal);
    if (o.action.event.kind === 'command' && o.action.event.sync) {
      requireAtlas(o.action.event.request.kind === 'edit', 'sync-edit-required');
      qualifySync(tx, o.action.event.sync, o.action.event.request.command);
    }
    requireAtlas(
      nativeSourceHash(readOriginal(tx, o.entryId).action) === nativeSourceHash(o.action),
      'original-changed',
    );
    if (
      (o.action.event.kind === 'command' || o.action.event.kind === 'generation') &&
      o.action.event.agentOperation
    )
      qualifyAgentOperation(tx, o.action.event.agentOperation);
    if (o.action.event.kind === 'command' && o.action.event.agent) {
      requireAtlas(o.action.event.request.kind === 'edit', 'agent-edit-required');
      qualifyAgent(tx, o.action.event.agent, o.action.event.request.command);
    }
    if (o.action.event.kind === 'command' && o.action.event.managedImage)
      qualifyManagedImage(o.action.event.managedImage);
    if (o.action.event.kind === 'command' && o.action.event.archive)
      qualifyArchive(o.action.event.archive);
    if (o.action.event.kind === 'command' && o.action.event.request.kind !== 'edit')
      qualifyArchiveRestore(tx, o.action.event.request);
  };
  function qualifyManagedImage(payload: AtlasManagedImagePayload) {
    const admission = managedAdmission;
    requireAtlas(
      admission && nativeSourceHash(admission.payload) === nativeSourceHash(payload),
      'managed-image-live-admission-required',
    );
    requireAtlas(
      admission.preview.capture.projectPath === projectPath &&
        admission.preview.capture.projectId === projectId &&
        admission.preview.capture.workId === workId,
      'managed-image-preview-project-mismatch',
    );
    admission.preview.capture.assertCurrent();
  }
  function qualifyArchive(payload: AtlasArchivePayload) {
    requireAtlas(
      archiveAdmission && nativeSourceHash(archiveAdmission.payload) === nativeSourceHash(payload),
      'archive-live-admission-required',
    );
    const preview = archiveAdmission.preview;
    assertAtlasFileCapture(preview.capture);
    requireAtlas(preview.previewId === payload.request.previewId, 'archive-preview-id-mismatch');
    requireAtlas(
      createHash('sha256').update(preview.archive.originalZip).digest('hex') === payload.zipSha256,
      'archive-preview-content-changed',
    );
    requireAtlas(
      preview.capture.projectId === projectId && preview.capture.workId === workId,
      'archive-preview-project-mismatch',
    );
  }
  function archiveHistoryProof(
    tx: BetterSqliteTransactionContext,
    workspace: AtlasWorkspace,
    command: AtlasCommand,
    raw: string | null,
  ): AtlasArchivePayload {
    requireAtlas(
      command.archiveAdoption &&
        (command.undoOf || command.redoOf) &&
        command.actor.id === actor &&
        command.actor.kind === 'author',
      'archive-history-native-required',
    );
    const original = findOriginal(tx, command.archiveAdoption.operationId);
    requireAtlas(original, 'archive-history-original-required');
    const event = original.action.event;
    requireAtlas(
      event.kind === 'command' &&
        event.archive &&
        event.request.kind === 'edit' &&
        nativeSourceHash(event.request.command.archiveAdoption) ===
          nativeSourceHash(command.archiveAdoption),
      'archive-history-original-mismatch',
    );
    requireDecision(tx, original);
    requireAtlas(
      readCommandResult(tx, original, workspace, raw).confirmedApplied,
      'archive-history-confirmed-import-required',
    );
    return event.archive;
  }
  function qualifyArchiveRestore(
    tx: BetterSqliteTransactionContext,
    request: Exclude<AtlasNativeRequest, { kind: 'edit' }>,
  ) {
    const raw = currentAtlasRaw(),
      workspace = decode(raw, projectId);
    const target =
      request.kind === 'undo'
        ? workspace.history.find((h) => h.operationId === request.targetOperationId)
        : [...workspace.history].reverse().find((h) => h.undoOf === request.targetOperationId);
    if (!target?.archiveAdoption) return;
    archiveHistoryProof(
      tx,
      workspace,
      {
        ...request.identity,
        intent: 'design_revision',
        deltas: [],
        preconditions: [],
        archiveAdoption: target.archiveAdoption,
        ...(request.kind === 'undo'
          ? { undoOf: request.targetOperationId }
          : { redoOf: request.targetOperationId }),
      },
      raw,
    );
  }
  async function append(action: Action) {
    // Atlas read captures cross the real native writer FIFO too. Ordinary
    // command/generation settlement receives no additional late parent veto.
    const assertReadCurrent = () => {
      if (action.event.kind === 'read') assertCurrent();
    };
    checkSource(action);
    requireAtlas(!armed, 'concurrent-action-commit');
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      context,
    );
    assertReadCurrent();
    const authority = await runtime.authority.issueTurnAuthorityQueued({
      scope: 'conversation',
      scopeId: String(conversation.id),
      actor,
      projectPath,
      role: 'atlas',
      permissions: ['discussion'],
      revisions: { [ATLAS_ACTION_KIND]: nativeSourceHash(action) },
    });
    assertReadCurrent();
    requireAtlas(authority, 'author-authority-unavailable');
    armed = action;
    try {
      const committed = await writer.write(
        {
          purpose: 'atlas',
          conversation,
          requestId: action.packet.operationId,
          artifact: nativeSourceJson(action),
          expectedAuthority: authority,
        },
        context,
      );
      assertReadCurrent();
      const original = await runtime.adapter.transactionSyncQueued((tx) => {
        assertReadCurrent();
        return readOriginal(tx, Number(committed.entryId));
      });
      assertReadCurrent();
      return original;
    } finally {
      armed = undefined;
    }
  }
  function storedOccurrence(tx: BetterSqliteTransactionContext, original: Original) {
    const leaf = leafOf(original);
    return tx.getSync<Occurrence>(
      'SELECT occurrence_key,status,params_hash,manifest_revision,authority_json,result_json,evidence_json,claim_json FROM closure_pi_occurrences WHERE occurrence_key=?',
      leaf.occurrenceKey,
    );
  }
  function boundOccurrence(tx: BetterSqliteTransactionContext, original: Original) {
    const leaf = leafOf(original),
      row = storedOccurrence(tx, original);
    if (!row) return undefined;
    requireAtlas(
      row.params_hash === nativeSourceHash(leaf.params) && row.manifest_revision === MANIFEST,
      'receipt-operand-mismatch',
    );
    const authority = authorAuthoritySchema.parse(JSON.parse(row.authority_json));
    const evidence = JSON.parse(row.evidence_json ?? 'null');
    const negative =
      evidence?.kind === 'native-atlas-no-effect' ? noEffectSchema.parse(evidence) : undefined;
    if (negative)
      requireAtlas(
        row.status === 'failed-no-effect' &&
          negative.actionHash === nativeSourceHash(original.action) &&
          negative.occurrenceKey === leaf.occurrenceKey &&
          negative.resultHash === nativeSourceHash(JSON.parse(row.result_json ?? 'null')),
        'no-effect-proof-mismatch',
      );
    // A pre-dispatch negative fact retains the actual original discussion
    // authority. It never fabricates tool permission or an approved decision.
    const originalOnly =
      row.status === 'failed-no-effect' &&
      negative?.basis === 'never-dispatched' &&
      nativeSourceHash(authority) === nativeSourceHash(original.authority);
    requireAtlas(
      authority.actor === actor &&
        authority.projectPath === projectPath &&
        (originalOnly ||
          nativeSourceHash(authority.permissions) === nativeSourceHash([`tool:${TOOL}`])) &&
        authority.revisions[ATLAS_ACTION_KIND] === nativeSourceHash(original.action),
      'receipt-authority-mismatch',
    );
    return row;
  }
  function coldNoEffectBasis(
    original: Original,
    row: Occurrence | undefined,
  ): NoEffectBasis | undefined {
    if (
      !row ||
      (row.status === 'prepared' &&
        row.evidence_json === null &&
        row.result_json === null &&
        row.claim_json === null)
    )
      return 'never-dispatched';
    const event = original.action.event;
    if (
      event.kind !== 'command' ||
      !event.effectProtocol ||
      !['dispatching', 'unknown'].includes(row.status)
    )
      return undefined;
    const rawClaim = JSON.parse(row.claim_json ?? 'null');
    const claim =
      rawClaim?.kind === 'native-atlas-unknown' ? unknownClaimSchema.parse(rawClaim) : undefined;
    if (claim?.actionHash === nativeSourceHash(original.action) && claim.attempted === false)
      return 'recorded-no-attempt';
    // Only this new protocol requires an existing durable attempt marker in the
    // final synchronous write guard. Legacy dispatching/unknown stays unknown.
    if (row.evidence_json === null && row.claim_json === null) return 'no-attempt-marker';
    return undefined;
  }
  async function recordNoEffect(original: Original, result: unknown, basis: NoEffectBasis) {
    await runtime.adapter.transactionSyncQueued((tx) => {
      runtime.owner.guard(tx);
      requireAtlas(
        isProjectLockHeld(projectPath) &&
          nativeSourceHash(readOriginal(tx, original.entryId).action) ===
            nativeSourceHash(original.action),
        'no-effect-original-changed',
      );
      const row = boundOccurrence(tx, original),
        leaf = leafOf(original);
      if (row?.status === 'failed-no-effect') return;
      requireAtlas(row?.status !== 'confirmed', 'no-effect-already-confirmed');
      if (basis !== 'live-writer-not-attempted')
        requireAtlas(coldNoEffectBasis(original, row) === basis, 'no-effect-proof-changed');
      const actualBasis = !row ? 'never-dispatched' : basis;
      const evidence = nativeSourceJson({
        kind: 'native-atlas-no-effect',
        version: 1,
        actionHash: nativeSourceHash(original.action),
        occurrenceKey: leaf.occurrenceKey,
        resultHash: nativeSourceHash(result),
        basis: actualBasis,
      });
      if (!row) {
        // settleLeafOccurrence only updates an existing row. Record this genuine
        // terminal pre-dispatch fact in the same native table, using the actual
        // original authority rather than issuing a fictitious tool grant.
        tx.runSync(
          `INSERT INTO closure_pi_occurrences
          (occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,prepared_at_ms,settled_at_ms,authority_json,result_json,evidence_json)
          VALUES (?,?,?,?,?,?,'failed-no-effect',?,?,?,?,?)`,
          leaf.occurrenceKey,
          TOOL,
          ATLAS_ACTION_KIND,
          leaf.sessionId,
          nativeSourceHash(leaf.params),
          MANIFEST,
          Date.now(),
          Date.now(),
          JSON.stringify(original.authority),
          JSON.stringify(result),
          JSON.stringify(evidence),
        );
      } else
        runtime.services.settleLeafOccurrence(
          leaf.occurrenceKey,
          { status: 'failed-no-effect', result: nativeSourceJson(result), evidence },
          tx,
        );
    });
  }
  const errorText = (error: unknown) =>
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  type Failure = { stage: string; error: string };
  async function preserveUnknown(
    original: Original,
    attempted: boolean,
    failures: Failure[],
  ): Promise<Extract<AtlasNativeDelivery, { status: 'unknown' }>> {
    const context = [...failures],
      leaf = leafOf(original);
    try {
      await runtime.adapter.transactionSyncQueued((tx) => {
        runtime.owner.guard(tx);
        requireAtlas(
          nativeSourceHash(readOriginal(tx, original.entryId).action) ===
            nativeSourceHash(original.action),
          'unknown-original-changed',
        );
        const row = boundOccurrence(tx, original);
        requireAtlas(row, 'unknown-occurrence-unavailable');
        if (['confirmed', 'failed-no-effect'].includes(row.status)) return;
        runtime.services.settleLeafOccurrence(
          leaf.occurrenceKey,
          {
            status: 'unknown',
            ...(row.evidence_json === null
              ? {}
              : { evidence: nativeSourceJson(JSON.parse(row.evidence_json)) }),
            ...(row.result_json === null
              ? {}
              : { result: nativeSourceJson(JSON.parse(row.result_json)) }),
            claim: nativeSourceJson({
              kind: 'native-atlas-unknown',
              version: 1,
              actionHash: nativeSourceHash(original.action),
              attempted,
              failures: context,
            }),
          },
          tx,
        );
      });
    } catch (error) {
      context.push({ stage: 'unknown-persistence', error: errorText(error) });
    }
    return {
      status: 'unknown',
      operationId: original.action.packet.operationId,
      reason: context.map((f) => `${f.stage}: ${f.error}`).join('; '),
    };
  }
  function failedBeforeEffect(
    original: Original,
    workspace: AtlasWorkspace,
    reason: string,
    cancelled: boolean,
  ): RepositoryDelivery {
    const event = original.action.event;
    requireAtlas(event.kind === 'command', 'no-effect-command-required');
    const identity = identityOf(event.request);
    return {
      receipt: {
        operationId: identity.operationId,
        projectId,
        baseRevision: identity.baseRevision,
        revision: workspace.revision,
        status: cancelled ? 'cancelled' : 'failed',
        changes: [],
        diagnostics: [
          {
            code: cancelled ? 'cancelled-before-effect' : 'native-before-effect-failed',
            message: reason,
          },
        ],
      },
      warnings: [],
    };
  }
  function requireDecision(tx: BetterSqliteTransactionContext, original: Original) {
    const leaf = leafOf(original);
    const verdict = runtime.authority.adjudicateInTx(
      tx,
      'session',
      leaf.sessionId,
      runtime.authority.checkForLeaf({
        actor,
        expectedProjectPath: projectPath,
        toolId: TOOL,
        manifestRevision: MANIFEST,
        payloadHash: nativeSourceHash(leaf.params),
      }),
    );
    requireAtlas(verdict.ok, 'native-decision-refused');
  }
  async function begin(original: Original, signal?: AbortSignal) {
    const leaf = leafOf(original),
      guard = (tx: BetterSqliteTransactionContext) => qualify(tx, original, signal);
    await runtime.authority.registerToolManifestQueued(
      { toolId: TOOL, revision: MANIFEST, requiresConfirmation: true },
      guard,
    );
    await runtime.authority.issueTurnAuthorityQueued(
      {
        scope: 'session',
        scopeId: leaf.sessionId,
        actor,
        projectPath,
        role: 'atlas',
        permissions: [`tool:${TOOL}`],
        revisions: { [ATLAS_ACTION_KIND]: nativeSourceHash(original.action) },
      },
      guard,
    );
    await runtime.adapter.transactionSyncQueued(guard);
    runtime.authority.recordDecision({
      decisionId: newDecisionId(),
      scope: 'session',
      scopeId: leaf.sessionId,
      toolId: TOOL,
      payloadHash: nativeSourceHash(leaf.params),
      actor,
      decision: 'approved',
    });
    await runtime.services.beginLeafOccurrenceQueued(leaf, guard);
    await runtime.services.markLeafDispatchingQueued(leaf, guard);
    return leaf;
  }

  async function beginAgent(original: Original, signal: AbortSignal) {
    const event = original.action.event;
    requireAtlas(
      event.kind === 'command' && (event.agent || event.sync) && event.request.kind === 'edit',
      'agent-original-required',
    );
    const leaf = leafOf(original),
      guard = (tx: BetterSqliteTransactionContext) => qualify(tx, original, signal);
    await runtime.authority.registerToolManifestQueued(
      { toolId: TOOL, revision: MANIFEST, requiresConfirmation: true },
      guard,
    );
    await runtime.authority.issueTurnAuthorityQueued(
      {
        scope: 'session',
        scopeId: leaf.sessionId,
        actor,
        projectPath,
        role: 'atlas',
        permissions: [`tool:${TOOL}`],
        revisions: { [ATLAS_ACTION_KIND]: nativeSourceHash(original.action) },
      },
      guard,
    );
    await runtime.adapter.transactionSyncQueued(guard);
    requireAtlas(!derivingAgentDecision, 'agent-decision-already-armed');
    derivingAgentDecision = original;
    try {
      // This is derived from the actual persisted allow answer, exact scope and
      // current accepted tool proof, checked again in this physical commit.
      // It never enters the independent manual begin/autoapproval path.
      runtime.authority.recordDecision({
        decisionId: `atlas-answer:${nativeSourceHash({ action: nativeSourceHash(original.action), approval: event.sync ? event.sync.approval : event.agent!.approval })}`,
        scope: 'session',
        scopeId: leaf.sessionId,
        toolId: TOOL,
        payloadHash: nativeSourceHash(leaf.params),
        actor,
        decision: 'approved',
      });
    } finally {
      derivingAgentDecision = undefined;
    }
    await runtime.services.beginLeafOccurrenceQueued(leaf, guard);
    await runtime.services.markLeafDispatchingQueued(leaf, guard);
    return leaf;
  }

  async function beginAgentOperation(original: Original, signal: AbortSignal) {
    const event = original.action.event;
    requireAtlas(
      (event.kind === 'command' || event.kind === 'generation') && event.agentOperation,
      'agent-operation-original-required',
    );
    const leaf = leafOf(original),
      guard = (tx: BetterSqliteTransactionContext) => qualify(tx, original, signal);
    await runtime.authority.registerToolManifestQueued(
      { toolId: TOOL, revision: MANIFEST, requiresConfirmation: true },
      guard,
    );
    await runtime.authority.issueTurnAuthorityQueued(
      {
        scope: 'session',
        scopeId: leaf.sessionId,
        actor,
        projectPath,
        role: 'atlas',
        permissions: [`tool:${TOOL}`],
        revisions: { [ATLAS_ACTION_KIND]: nativeSourceHash(original.action) },
      },
      guard,
    );
    await runtime.adapter.transactionSyncQueued(guard);
    requireAtlas(!derivingAgentDecision, 'agent-decision-already-armed');
    derivingAgentDecision = original;
    try {
      runtime.authority.recordDecision({
        decisionId: `atlas-answer:${nativeSourceHash({
          action: nativeSourceHash(original.action),
          approval: event.agentOperation.parent.approval,
        })}`,
        scope: 'session',
        scopeId: leaf.sessionId,
        toolId: TOOL,
        payloadHash: nativeSourceHash(leaf.params),
        actor,
        decision: 'approved',
      });
    } finally {
      derivingAgentDecision = undefined;
    }
    await runtime.services.beginLeafOccurrenceQueued(leaf, guard);
    await runtime.services.markLeafDispatchingQueued(leaf, guard);
    return leaf;
  }
  const generationId = (original: Original) =>
    `atlas-gen:${original.entryId}:${nativeSourceHash(original.action)}`;
  function readGenerationOutcome(
    tx: BetterSqliteTransactionContext,
    original: Original,
  ): AtlasNativeGenerationDelivery {
    const event = original.action.event;
    requireAtlas(event.kind === 'generation', 'generation-original-required');
    const row = boundOccurrence(tx, original),
      leaf = leafOf(original);
    if (row?.status !== 'confirmed')
      return {
        status: 'unknown',
        operationId: original.action.packet.operationId,
        reason: 'Native generation has no confirmed local outcome; it cannot authorize adoption.',
      };
    const result = z
      .object({ candidateId: key, candidate: atlasGenerationCandidateSchema })
      .strict()
      .parse(JSON.parse(row.result_json ?? 'null'));
    const evidence = z
      .object({
        kind: z.literal('native-atlas-generation'),
        version: z.literal(1),
        actionHash: sha,
        occurrenceKey: key,
        candidateId: key,
        candidateSha256: sha,
      })
      .strict()
      .parse(JSON.parse(row.evidence_json ?? 'null'));
    requireAtlas(
      result.candidateId === generationId(original) &&
        evidence.candidateId === result.candidateId &&
        evidence.actionHash === nativeSourceHash(original.action) &&
        evidence.occurrenceKey === leaf.occurrenceKey &&
        evidence.candidateSha256 === nativeSourceHash(result.candidate) &&
        result.candidate.generatorVersion === GEOGRAPHY_GENERATOR_VERSION &&
        result.candidate.seed === event.request.seed &&
        result.candidate.baseRevision === event.request.baseRevision,
      'generation-result-mismatch',
    );
    return {
      status: 'settled',
      ...result,
      native: { conversationId: original.conversationId, occurrenceKey: leaf.occurrenceKey },
    };
  }
  function readDurableAgentGenerationCandidate(
    tx: BetterSqliteTransactionContext,
    candidateId: string,
    raw: string | null,
    workspace: AtlasWorkspace,
  ) {
    const id = /^atlas-gen:([1-9][0-9]*):[a-f0-9]{64}$/.exec(candidateId);
    requireAtlas(id && Number.isSafeInteger(Number(id[1])), 'generation-candidate-id-invalid');
    const original = readOriginal(tx, Number(id[1])),
      event = original.action.event;
    requireAtlas(
      event.kind === 'generation' && generationId(original) === candidateId,
      'generation-candidate-original-mismatch',
    );
    registered();
    checkOriginalProject(original);
    checkSource(original.action);
    // Durable original/binding proof is checked by readOriginal and the new event
    // validator. Do NOT call qualify(tx,original): that asserts the old live parent.
    requireDecision(tx, original);
    const outcome = readGenerationOutcome(tx, original);
    requireAtlas(
      outcome.status === 'settled' && outcome.candidate.status === 'ready',
      'generation-candidate-not-ready',
    );
    requireAtlas(
      outcome.candidate.baseRevision === workspace.revision &&
        nativeSourceHash(preimage(raw, workspace)) === nativeSourceHash(event.atlas),
      'generation-base-changed',
    );
    return { original, outcome };
  }
  function checkAgentGenerationCommand(
    tx: BetterSqliteTransactionContext,
    candidateId: string,
    raw: string | null,
    workspace: AtlasWorkspace,
    command: AtlasCommand,
    identity: CommandIdentity,
  ) {
    const { outcome } = readDurableAgentGenerationCandidate(tx, candidateId, raw, workspace);
    const expected = atlasAgentGenerationAdoptionCommand(identity, candidateId, outcome.candidate);
    requireAtlas(
      nativeSourceHash(command) === nativeSourceHash(expected),
      'generation-command-mismatch',
    );
  }
  function readyGeneration(
    tx: BetterSqliteTransactionContext,
    candidateId: string,
    raw: string | null,
    workspace: AtlasWorkspace,
  ) {
    const id = /^atlas-gen:([1-9][0-9]*):[a-f0-9]{64}$/.exec(candidateId);
    requireAtlas(id && Number.isSafeInteger(Number(id[1])), 'generation-candidate-id-invalid');
    const original = readOriginal(tx, Number(id[1])),
      event = original.action.event;
    requireAtlas(
      event.kind === 'generation' && generationId(original) === candidateId,
      'generation-candidate-original-mismatch',
    );
    qualify(tx, original);
    requireDecision(tx, original);
    const outcome = readGenerationOutcome(tx, original);
    requireAtlas(
      outcome.status === 'settled' && outcome.candidate.status === 'ready',
      'generation-candidate-not-ready',
    );
    requireAtlas(
      outcome.candidate.baseRevision === workspace.revision &&
        nativeSourceHash(preimage(raw, workspace)) === nativeSourceHash(event.atlas),
      'generation-base-changed',
    );
    return outcome;
  }
  function checkGenerationCommand(
    tx: BetterSqliteTransactionContext,
    candidateId: string,
    raw: string | null,
    workspace: AtlasWorkspace,
    command: AtlasCommand,
  ) {
    if (agentOperationAdmission !== undefined) {
      checkAgentGenerationCommand(
        tx,
        candidateId,
        raw,
        workspace,
        command,
        atlasAgentOperationIdentity(agentOperationAdmission),
      );
      return;
    }
    const outcome = readyGeneration(tx, candidateId, raw, workspace);
    const expected = atlasGenerationAdoptionCommand(
      projectId,
      actor,
      command.operationId,
      candidateId,
      outcome.candidate,
    );
    requireAtlas(
      nativeSourceHash(command) === nativeSourceHash(expected),
      'generation-command-mismatch',
    );
  }
  function attemptEvidence(original: Original) {
    const event = original.action.event;
    requireAtlas(
      event.kind === 'command' && event.effectProtocol,
      'native-effect-protocol-required',
    );
    return nativeSourceJson({
      kind: 'native-atlas-replacement-attempt',
      version: 1,
      actionHash: nativeSourceHash(original.action),
      occurrenceKey: leafOf(original).occurrenceKey,
      nextSha256: event.nextSha256,
      ...(event.archive
        ? {
            archive: {
              payloadHash: nativeSourceHash(event.archive),
              zipSha256: event.archive.zipSha256,
              scope: 'immutable-assets-and-atlas-cas',
            },
          }
        : {}),
      ...(event.managedImage
        ? {
            managedImage: {
              assetId: event.managedImage.asset.assetId,
              relativePath: event.managedImage.asset.relativePath,
              contentDigest: event.managedImage.asset.contentDigest,
              byteSize: event.managedImage.asset.byteSize,
              width: event.managedImage.width,
              height: event.managedImage.height,
              payloadHash: nativeSourceHash(event.managedImage),
              scope: 'immutable-install-and-atlas-cas',
            },
          }
        : {}),
    });
  }
  const storageHost: ReturnType<typeof createAtlasProjectStorageHost> =
    createAtlasProjectStorageHost({
      projectId,
      workId,
      authorization: capture,
      nativeWriter: {
        async replace(id, expectedRaw, nextRaw, beforeReplace) {
          if (locationReplacement)
            return replaceLocationMap(id, expectedRaw, nextRaw, beforeReplace);
          const active = replacement;
          requireAtlas(
            active && id === projectId && isProjectLockHeld(projectPath),
            'native-replacement-unarmed',
          );
          const event = active.original.action.event;
          requireAtlas(event.kind === 'command', 'command-original-required');
          requireAtlas(
            nativeSourceHash(preimage(expectedRaw, decode(expectedRaw, projectId))) ===
              nativeSourceHash(event.atlas) &&
              hashRaw(nextRaw) === event.nextSha256 &&
              nextRaw === active.nextRaw,
            'native-replacement-payload-mismatch',
          );
          await runtime.adapter.transactionSyncQueued((tx) => {
            qualify(tx, active.original, active.signal);
            active.checkStory?.();
            const leaf = leafOf(active.original);
            requireDecision(tx, active.original);
            if (event.generationCandidateId) {
              requireAtlas(event.request.kind === 'edit', 'generation-edit-required');
              checkGenerationCommand(
                tx,
                event.generationCandidateId,
                expectedRaw,
                decode(expectedRaw, projectId),
                event.request.command,
              );
            }
            const row = tx.getSync<{ status: string }>(
              'SELECT status FROM closure_pi_occurrences WHERE occurrence_key=?',
              leaf.occurrenceKey,
            );
            requireAtlas(row?.status === 'dispatching', 'native-dispatch-required');
          });
          if ((await storageHost.storage.readRaw(projectId)) !== expectedRaw) return false;
          await beforeReplace();
          assertCurrent();
          if (active.signal.aborted)
            throw new AtlasRepositoryError(
              'cancelled-before-commit',
              errorText(active.signal.reason),
            );
          checkSource(active.original.action);
          const leaf = leafOf(active.original);
          if (event.agentOperation)
            await recordAtlasPhase(
              {
                conversationId: active.original.conversationId,
                actionEntryId: active.original.entryId,
                innerOccurrenceKey: leaf.occurrenceKey,
              },
              'application-attempt',
            );
          await runtime.services.recordLeafProgressQueued({
            occurrenceKey: leaf.occurrenceKey,
            paramsHash: nativeSourceHash(leaf.params),
            manifestRevision: MANIFEST,
            evidence: attemptEvidence(active.original),
            result: nativeSourceJson({
              status: 'unknown',
              operationId: active.original.action.packet.operationId,
              reason: 'Replacement attempt admitted; installed outcome is not confirmed.',
            }),
          });
          // The last check and synchronous replacement have no await between them.
          // This is an application preimage condition, not arbitrary external OS CAS.
          if ((await storageHost.storage.readRaw(projectId)) !== expectedRaw) return false;
          if (active.signal.aborted)
            throw new AtlasRepositoryError(
              'cancelled-before-commit',
              errorText(active.signal.reason),
            );
          runtime.adapter.transactionSync((tx) => {
            qualify(tx, active.original, active.signal);
            active.checkStory?.();
            requireDecision(tx, active.original);
            if (event.sync) {
              requireAtlas(event.request.kind === 'edit', 'sync-edit-required');
              const actual = readNativeConsumedFile(
                path.join(projectPath, 'maps', 'atlas.json'),
                projectPath,
              );
              requireAtlas(
                actual.bytes?.toString('utf8') === expectedRaw,
                'sync-final-map-preimage-changed',
              );
            }
            const row = boundOccurrence(tx, active.original);
            requireAtlas(
              row?.status === 'dispatching' &&
                nativeSourceHash(JSON.parse(row.evidence_json ?? 'null')) ===
                  nativeSourceHash(attemptEvidence(active.original)),
              'native-attempt-marker-required',
            );
            if (event.generationCandidateId) {
              requireAtlas(event.request.kind === 'edit', 'generation-edit-required');
              checkGenerationCommand(
                tx,
                event.generationCandidateId,
                expectedRaw,
                decode(expectedRaw, projectId),
                event.request.command,
              );
            }
          });
          if (event.archive) {
            const installed = active.archiveInstallations;
            requireAtlas(
              installed && installed.length === event.archive.assets.length,
              'archive-installations-required',
            );
            installed.forEach((witness) => witness.assertCurrent());
          }
          active.archiveReadWitness?.();
          const target = path.join(projectPath, 'maps', 'atlas.json');
          assertSafePath(target);
          assertWithinProject(projectPath, target);
          if (event.managedImage) {
            requireAtlas(active.managedInstallation, 'managed-image-installation-unproved');
            // Live bounded-FD/hash/path witness immediately before Atlas replacement.
            active.managedInstallation.assertCurrent();
          }
          mkdirSync(path.dirname(target), { recursive: true });
          active.attempted = true;
          try {
            atomicWriteFileSync(target, nextRaw, 'utf8');
            const actual = await storageHost.storage.readRaw(projectId);
            if (actual !== nextRaw) throw new Error('Installed Atlas could not be verified.');
            active.installed = true;
            return true;
          } catch (error) {
            throw new AtlasInstallationUnknownError(
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
    });
  const project = (
    workspace: AtlasWorkspace,
    request: AtlasNativeRequest,
    generationCandidateId?: string,
    raw?: string | null,
    agent?: AtlasAgentProof,
    managedImage?: AtlasManagedImagePayload,
    story?: AtlasStoryQualification,
    storyRedo?: StoryRedoAdmission,
    archive?: AtlasArchivePayload,
    sync?: AtlasSyncApplyProof,
  ) => {
    const commandPolicy = policyFor(
      generationCandidateId,
      raw,
      agent,
      managedImage,
      story,
      request,
      storyRedo,
      archive,
      sync,
    );
    return request.kind === 'edit'
      ? applyAtlasCommand(workspace, request.command, commandPolicy)
      : request.kind === 'undo'
        ? undoAtlasCommand(workspace, request.targetOperationId, request.identity, commandPolicy)
        : redoAtlasCommand(workspace, request.targetOperationId, request.identity, commandPolicy);
  };
  const packet = (operationId: string) => ({
    purpose: 'atlas' as const,
    projectPath,
    registryId: projectId,
    workId,
    operationId,
    source: registered().source,
    budget: null,
  });

  function readReceipt(
    tx: BetterSqliteTransactionContext,
    o: Original,
    workspace: AtlasWorkspace,
    raw: string | null,
  ): AtlasNativeDelivery {
    const leaf = leafOf(o),
      event = o.action.event;
    requireAtlas(event.kind === 'command', 'receipt-command-required');
    const row = boundOccurrence(tx, o);
    if (!row || !['confirmed', 'failed-no-effect'].includes(row.status))
      return {
        status: 'unknown',
        operationId: o.action.packet.operationId,
        reason: 'Native intent is unresolved; reconcile before overwriting.',
      };
    const delivery = JSON.parse(row.result_json ?? 'null') as RepositoryDelivery;
    requireAtlas(
      delivery?.receipt?.operationId === o.action.packet.operationId &&
        delivery.receipt.projectId === projectId,
      'receipt-result-mismatch',
    );
    if (row.status === 'confirmed') {
      const evidence = JSON.parse(row.evidence_json ?? 'null');
      requireAtlas(
        evidence?.kind === 'native-atlas-snapshot' &&
          evidence.actionHash === nativeSourceHash(o.action) &&
          evidence.nextSha256 === event.nextSha256 &&
          evidence.occurrenceKey === leaf.occurrenceKey,
        'receipt-evidence-mismatch',
      );
      const stored = ownValue(workspace.receipts, o.action.packet.operationId);
      requireAtlas(
        stored &&
          nativeSourceHash(stored.receipt) === nativeSourceHash(delivery.receipt) &&
          nativeSourceHash(delivery.receipt) === nativeSourceHash(event.plannedReceipt),
        'receipt-snapshot-mismatch',
      );
      requireAtlas(raw !== null, 'receipt-file-unavailable');
    }
    return {
      status: 'settled',
      delivery,
      native: { conversationId: o.conversationId, occurrenceKey: leaf.occurrenceKey },
    };
  }
  function readCommandResult(
    tx: BetterSqliteTransactionContext,
    original: Original,
    workspace: AtlasWorkspace,
    raw: string | null,
  ): NativeCommandResult {
    const outcome = readReceipt(tx, original, workspace, raw);
    return {
      outcome,
      confirmedApplied:
        outcome.status === 'settled' &&
        boundOccurrence(tx, original)?.status === 'confirmed' &&
        outcome.delivery.receipt.status === 'applied' &&
        (outcome.delivery.receipt.changes.length > 0 ||
          !!outcome.delivery.receipt.extensionChanges?.length),
    };
  }
  async function reconcile(
    operationId: string,
    options: { decodeImage?: AtlasImageDecoder } = {},
  ): Promise<AtlasNativeReconcileDelivery> {
    requireAtlas(isId(operationId), 'operation-id-invalid');
    return lock(async () => {
      assertCurrent();
      const purpose = withNativeReadonlySnapshot(
        projectPath,
        (tx) => findOriginal(tx, operationId)?.action.event.kind,
      );
      if (purpose === 'location-lifecycle') {
        const outcome = await reconcileLocationLifecycle(operationId);
        requireAtlas(outcome.status !== 'not-found', 'location-reconcile-original-changed');
        return { status: 'location-lifecycle', outcome };
      }
      registered();
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      const observed = withNativeReadonlySnapshot(projectPath, (tx) => {
        const original = findOriginal(tx, operationId);
        if (!original) return { result: { status: 'not-found' as const } };
        return { original, result: readReceipt(tx, original, workspace, raw) };
      });
      if (observed.result.status !== 'unknown' || !observed.original) return observed.result;
      const original = observed.original,
        event = original.action.event;
      requireAtlas(event.kind === 'command', 'reconcile-original-required');
      const stored = ownValue(workspace.receipts, operationId);
      const noEffect = withNativeReadonlySnapshot(projectPath, (tx) =>
        coldNoEffectBasis(original, boundOccurrence(tx, original)),
      );
      if (noEffect && !stored) {
        const delivery = failedBeforeEffect(
          original,
          workspace,
          'Recovered a native command with proof that no Atlas replacement was attempted.',
          false,
        );
        try {
          await recordNoEffect(original, delivery, noEffect);
          return withNativeReadonlySnapshot(projectPath, (tx) =>
            readReceipt(tx, original, workspace, raw),
          );
        } catch (error) {
          return preserveUnknown(original, false, [
            { stage: 'no-effect-recovery', error: errorText(error) },
          ]);
        }
      }
      // Only the exact planned complete file can prove an interrupted install.
      // A differing/missing file is not proof that the old action had no effect.
      if (
        raw === null ||
        hashRaw(raw) !== event.nextSha256 ||
        !stored ||
        nativeSourceHash(stored.receipt) !== nativeSourceHash(event.plannedReceipt)
      )
        return observed.result;
      const delivery: RepositoryDelivery = {
        receipt: stored.receipt,
        warnings: [
          {
            code: 'native-reconciled',
            message: 'Confirmed from the exact installed snapshot; refresh derived consumers.',
          },
          ...(event.archive?.diagnostics ?? []),
        ],
      };
      const leaf = leafOf(original);
      try {
        let archive = event.archive;
        const restoreRequest = event.request;
        if (!archive && restoreRequest.kind !== 'edit') {
          const annotation = workspace.history.find(
            (h) => h.operationId === operationId,
          )?.archiveAdoption;
          if (annotation)
            archive = withNativeReadonlySnapshot(projectPath, (tx) =>
              archiveHistoryProof(
                tx,
                workspace,
                {
                  ...identityOf(restoreRequest),
                  intent: 'design_revision',
                  deltas: [],
                  preconditions: [],
                  archiveAdoption: annotation,
                  ...(restoreRequest.kind === 'undo'
                    ? { undoOf: restoreRequest.targetOperationId }
                    : { redoOf: restoreRequest.targetOperationId }),
                },
                raw,
              ),
            );
        }
        const assertArchiveAssets = archive
          ? await verifyArchiveInstalled(archive, options.decodeImage, workspace)
          : undefined;
        let assertManagedFile: (() => void) | undefined;
        if (event.managedImage) {
          const payload = event.managedImage,
            file = path.join(projectPath, 'maps', payload.asset.relativePath);
          const check = () => {
            registered();
            assertSafePath(file);
            assertWithinProject(projectPath, file);
          };
          const bytes = readAtlasFileBytes(file, ATLAS_IMAGE_LIMITS.bytes, check);
          const image = await qualifyAtlasImage(
            bytes,
            options.decodeImage ?? decodeAtlasImageWithNativeImage,
            check,
          );
          requireAtlas(
            image.contentDigest === payload.asset.contentDigest &&
              image.byteSize === payload.asset.byteSize &&
              image.mediaType === payload.asset.mediaType &&
              image.width === payload.width &&
              image.height === payload.height,
            'managed-image-reconcile-content-mismatch',
          );
          assertManagedFile = () => {
            const current = readAtlasFileBytes(file, ATLAS_IMAGE_LIMITS.bytes, check);
            requireAtlas(
              current.length === payload.asset.byteSize &&
                createHash('sha256').update(current).digest('hex') === payload.asset.contentDigest,
              'managed-image-reconcile-file-changed',
            );
            const atlas = readAtlasFileBytes(
              path.join(projectPath, 'maps', 'atlas.json'),
              MAX_ATLAS_BYTES,
              check,
            );
            requireAtlas(atlas.toString('utf8') === raw, 'managed-image-reconcile-atlas-changed');
          };
          assertManagedFile();
        }
        const restored = await runtime.adapter.transactionSyncQueued((tx) => {
          if (archive) {
            assertArchiveAssets?.();
            const actual = readAtlasFileBytes(
              path.join(projectPath, 'maps', 'atlas.json'),
              MAX_ATLAS_BYTES,
              registered,
            );
            requireAtlas(actual.toString('utf8') === raw, 'archive-reconcile-atlas-changed');
          }
          assertCurrent();
          requireAtlas(
            nativeSourceHash(readOriginal(tx, original.entryId).action) ===
              nativeSourceHash(original.action),
            'reconcile-original-changed',
          );
          const row = boundOccurrence(tx, original);
          if (!row || !['unknown', 'dispatching'].includes(row.status)) return false;
          assertManagedFile?.();
          runtime.services.settleLeafOccurrence(
            leaf.occurrenceKey,
            {
              status: 'confirmed',
              result: nativeSourceJson(delivery),
              evidence: nativeSourceJson({
                kind: 'native-atlas-snapshot',
                version: 1,
                actionHash: nativeSourceHash(original.action),
                occurrenceKey: leaf.occurrenceKey,
                nextSha256: event.nextSha256,
                receipt: stored.receipt,
              }),
            },
            tx,
          );
          return true;
        });
        return restored
          ? {
              status: 'settled',
              delivery,
              native: {
                conversationId: original.conversationId,
                occurrenceKey: leaf.occurrenceKey,
              },
            }
          : observed.result;
      } catch (error) {
        return preserveUnknown(original, true, [
          { stage: 'reconcile-confirmation', error: errorText(error) },
        ]);
      }
    });
  }
  function retainedCommand(
    request: AtlasNativeRequest,
    workspace: AtlasWorkspace,
    raw: string | null,
    signal: AbortSignal,
    generationCandidateId?: string,
    agent?: AtlasAgentProof,
    managedImage?: AtlasManagedImagePayload,
    archive?: AtlasArchivePayload,
    _sync?: AtlasSyncApplyProof,
  ) {
    const identity = identityOf(request);
    return withNativeReadonlySnapshot(projectPath, (tx) => {
      const original = findOriginal(tx, identity.operationId);
      if (original) {
        requireAtlas(
          original.action.event.kind === 'command' &&
            original.action.event.generationCandidateId === generationCandidateId &&
            nativeSourceHash(original.action.event.agent ?? null) ===
              nativeSourceHash(agent ?? null) &&
            nativeSourceHash(original.action.event.managedImage ?? null) ===
              nativeSourceHash(managedImage ?? null) &&
            nativeSourceHash(original.action.event.archive ?? null) ===
              nativeSourceHash(archive ?? null) &&
            nativeSourceHash(original.action.event.request) === nativeSourceHash(request),
          'operation-id-conflict',
        );
        return readCommandResult(tx, original, workspace, raw);
      }
      requireKnownAtlasWriteOutcomes(tx, workspace, signal);
      return undefined;
    });
  }
  async function executeNativeCommand(
    value: AtlasNativeRequest | { kind: 'agent-operation' },
    options: { signal?: AbortSignal; decodeImage?: AtlasImageDecoder } = {},
    generationCandidateId?: string,
    agent?: AtlasAgentProof,
    managedImage?: AtlasManagedImagePayload,
    qualifyStory?: AtlasStoryCommandSourceSupplier,
    redoSource?: {
      selection: AtlasStoryQualification['evaluated'];
      qualify: AtlasStoryRedoSourceSupplier;
    },
    archive?: AtlasArchivePayload,
    sync?: AtlasSyncApplyProof,
  ): Promise<NativeCommandResult> {
    if (archive)
      requireAtlas(
        !generationCandidateId &&
          !agent &&
          !managedImage &&
          !qualifyStory &&
          !redoSource &&
          !agentOperationAdmission &&
          !sync,
        'archive-native-lane-conflict',
      );
    if (sync)
      requireAtlas(
        !generationCandidateId &&
          !agent &&
          !managedImage &&
          !qualifyStory &&
          !redoSource &&
          !archive &&
          !agentOperationAdmission,
        'sync-native-lane-conflict',
      );
    const deferred = value.kind === 'agent-operation';
    requireAtlas(!deferred || agentOperationAdmission, 'agent-live-admission-required');
    const parsed = deferred
      ? undefined
      : (generationCandidateId || agent || archive || agentOperationAdmission || sync
          ? nativeRequestSchema
          : requestSchema
        ).parse(value);
    const directRequest = parsed && (qualifyStory || redoSource ? cloneJson(parsed) : parsed);
    const identity = directRequest
      ? identityOf(directRequest)
      : atlasAgentOperationIdentity(agentOperationAdmission!);
    requireAtlas(
      identity.projectId === projectId && identity.actor.id === actor,
      'command-author-project-mismatch',
    );
    const signal = AbortSignal.any([
      ...(capture.signal ? [capture.signal] : []),
      ...(options.signal ? [options.signal] : []),
    ]);
    let story: AtlasStoryQualification | undefined, qualifiedRaw: string | null | undefined;
    let storyRedo: StoryRedoAdmission | undefined;
    if (qualifyStory || redoSource) {
      requireAtlas(directRequest && !agentOperationAdmission, 'direct-story-request-required');
      const request = directRequest;
      requireAtlas(
        !generationCandidateId &&
          !agent &&
          !managedImage &&
          !archive &&
          !(qualifyStory && redoSource),
        'direct-story-request-required',
      );
      requireAtlas(
        qualifyStory
          ? request.kind === 'edit' &&
              request.command.intent === 'story_change' &&
              !request.command.undoOf &&
              !request.command.redoOf
          : request.kind === 'redo',
        'direct-story-request-required',
      );
      const captured = await lock(async () => {
        registered();
        const raw = await storageHost.storage.readRaw(projectId),
          workspace = decode(raw, projectId);
        const retained = retainedCommand(request, workspace, raw, signal);
        if (retained) return { kind: 'retained' as const, result: retained };
        signal.throwIfAborted();
        return { kind: 'captured' as const, raw, workspace };
      });
      if (captured.kind === 'retained') return captured.result;
      requireAtlas(!isProjectLockHeld(projectPath), 'story-qualification-lock-held');
      qualifiedRaw = captured.raw;
      // The callback opens a genuine authored read under its own project lock.
      // Keep the same proof/work/signal, then rejoin the FIFO with its exact base.
      if (qualifyStory) {
        requireAtlas(request.kind === 'edit', 'direct-story-request-required');
        story = await qualifyStory({
          raw: captured.raw,
          workspace: cloneJson(captured.workspace),
          command: cloneJson(request.command),
          signal,
        });
        requireAtlas(
          checkStory(story, captured.workspace, request.command).length === 0,
          'story-proof-refused',
        );
      } else {
        requireAtlas(redoSource && request.kind === 'redo', 'story-native-redo-required');
        const mapping = storyRedoMapping(captured.workspace, request, captured.raw);
        // Selection is copied only AFTER retained lookup. No catalog auto-choice or refresh.
        storyRedo = { mapping, selection: cloneJson(redoSource.selection) };
        story = await redoSource.qualify({
          raw: captured.raw,
          workspace: cloneJson(captured.workspace),
          request: cloneJson(mapping.request),
          fullCoreCommand: cloneJson(mapping.fullCoreCommand),
          directProofCommand: cloneJson(mapping.directProofCommand),
          selection: cloneJson(storyRedo.selection),
          signal,
        });
        assertStoryRedoMapping(story, captured.workspace, request, captured.raw, storyRedo);
        requireAtlas(
          checkStory(story, captured.workspace, mapping.directProofCommand).length === 0,
          'story-proof-refused',
        );
      }
    }
    return lock(async () => {
      registered();
      if (!qualifyStory && !redoSource) signal.throwIfAborted();
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      const request = directRequest ?? resolveAgentNativeRequest(workspace, raw);
      if (deferred)
        generationCandidateId =
          request.kind === 'edit' ? request.command.generationAdoption?.candidateId : undefined;
      const retained = retainedCommand(
        request,
        workspace,
        raw,
        signal,
        generationCandidateId,
        agent,
        managedImage,
        archive,
        sync,
      );
      if (retained) return retained;
      signal.throwIfAborted();
      if (story) requireAtlas(raw === qualifiedRaw, 'story-base-changed-after-qualification');
      requireAtlas(
        !ownValue(workspace.receipts, identity.operationId),
        'atlas-receipt-without-native-original',
      );
      const planned = project(
          workspace,
          request,
          generationCandidateId,
          raw,
          agent,
          managedImage,
          story,
          storyRedo,
          archive,
          sync,
        ),
        nextRaw = serializeAtlasDocument(planned.workspace);
      const storyRestore =
        request.kind === 'undo' &&
        workspace.history.some(
          (entry) =>
            entry.operationId === request.targetOperationId && entry.intent === 'story_change',
        );
      const qualifiedStory = story;
      const qualifiedRedo = storyRedo;
      const checkStoryBoundary =
        qualifiedStory && qualifiedRedo && request.kind === 'redo'
          ? () => {
              // Actual core/root/undo mapping and retained source proof; no F read or new deadline.
              assertStoryRedoMapping(qualifiedStory, workspace, request, raw, qualifiedRedo);
              qualifiedStory.assertSourcesCurrent();
            }
          : qualifiedStory && request.kind === 'edit'
            ? () => {
                // Both projections already checked the complete captured workspace. The
                // replacement CAS pins those same bytes; recheck its retained digest and
                // sources synchronously after the later awaits, without reopening a read.
                requireAtlas(
                  qualifiedStory.commandSha256 === nativeSourceHash(request.command) &&
                    nativeSourceHash(qualifiedStory.command) === qualifiedStory.commandSha256 &&
                    qualifiedStory.mapRevision === workspace.revision,
                  'story-proof-command-mismatch',
                );
                qualifiedStory.assertSourcesCurrent();
              }
            : storyRestore
              ? () => {
                  const current = project(
                    workspace,
                    request,
                    generationCandidateId,
                    raw,
                    agent,
                    managedImage,
                  );
                  requireAtlas(
                    current.receipt.status === 'applied' &&
                      nativeSourceHash(current.receipt) === nativeSourceHash(planned.receipt),
                    'story-write-guard-refused',
                  );
                }
              : undefined;
      const projectedHistory = planned.workspace.history.find(
        (entry) => entry.operationId === identity.operationId,
      );
      const projectedHistoryProof =
        projectedHistory === undefined ? {} : { historySha256: nativeSourceHash(projectedHistory) };
      const agentOperation =
        agentOperationAdmission === undefined
          ? undefined
          : bindAtlasProjectedCommand(
              agentOperationAdmission,
              request,
              raw,
              workspace,
              planned,
              nextRaw,
            );
      const action = actionSchema.parse({
        version: 1,
        packet: packet(identity.operationId),
        event: {
          kind: 'command',
          request,
          atlas: preimage(raw, workspace),
          nextSha256: hashRaw(nextRaw),
          plannedReceipt: planned.receipt,
          ...projectedHistoryProof,
          ...(agentOperation === undefined ? {} : { agentOperation }),
          effectProtocol: archive
            ? 'native-atlas-archive/1'
            : managedImage
              ? 'native-atlas-managed-image/1'
              : 'native-atlas-attempt/1',
          ...(archive ? { archive } : {}),
          ...(managedImage ? { managedImage } : {}),
          ...(generationCandidateId ? { generationCandidateId } : {}),
          ...(agent ? { agent } : {}),
          ...(sync ? { sync } : {}),
        },
      });
      let original: Original | undefined, active: Replacement | undefined;
      try {
        // Admission and dispatch are inside the same recovery boundary as the
        // file effect. An original can commit before a later queued guard fails.
        original = await append(action);
        active = {
          original,
          signal,
          attempted: false,
          installed: false,
          nextRaw,
          checkStory: checkStoryBoundary,
        };
        if (agentOperation !== undefined)
          await associateAtlasOriginal({
            conversationId: original.conversationId,
            actionEntryId: original.entryId,
            innerOccurrenceKey: leafOf(original).occurrenceKey,
          });
        const committed = original,
          leaf =
            agentOperation !== undefined
              ? await beginAgentOperation(committed, signal)
              : agent || sync
                ? await beginAgent(committed, signal)
                : await begin(committed, signal);
        requireAtlas(!replacement, 'concurrent-replacement');
        replacement = active;
        if (archive && ['applied', 'no-op'].includes(planned.receipt.status)) {
          const current = active;
          const check = () => {
            requireAtlas(
              replacement === current && isProjectLockHeld(projectPath),
              'archive-install-unarmed',
            );
            runtime.adapter.transactionSync((tx) => {
              qualify(tx, committed, signal);
              requireDecision(tx, committed);
              const row = boundOccurrence(tx, committed);
              requireAtlas(
                row?.status === 'dispatching' &&
                  nativeSourceHash(JSON.parse(row.evidence_json ?? 'null')) ===
                    nativeSourceHash(attemptEvidence(committed)),
                'archive-dispatch-attempt-required',
              );
            });
            requireAtlas(currentAtlasRaw() === raw, 'archive-atlas-preimage-changed');
          };
          await runtime.services.recordLeafProgressQueued({
            occurrenceKey: leaf.occurrenceKey,
            paramsHash: nativeSourceHash(leaf.params),
            manifestRevision: MANIFEST,
            evidence: attemptEvidence(committed),
            result: nativeSourceJson({
              status: 'unknown',
              operationId: identity.operationId,
              reason: 'Archive immutable filesystem scope admitted; outcome is not confirmed.',
            }),
          });
          check();
          current.attempted = true;
          current.archiveInstallations = await installAtlasArchiveAssets({
            capture: { projectId, workId, projectPath, assertCurrent: check },
            zip: Buffer.from(archive.zipBase64, 'base64'),
            sourceProjectId: archive.sourceProjectId,
            copySpatial: archive.request.mapping.kind === 'copy-spatial',
            images: archive.assets.map(({ assetId, width, height }) => ({
              assetId,
              width,
              height,
            })),
            signal,
            decodeImage: options.decodeImage,
            checkDispatched: check,
            registerOwnedWrite(file) {
              check();
              const allowed = Object.values(planned.workspace.assets).some(
                (asset) => file === path.join(projectPath, 'maps', asset.relativePath),
              );
              requireAtlas(allowed, 'archive-owned-target-mismatch');
              assertSafePath(file);
              assertWithinProject(projectPath, file);
              registerSelfWrite(file);
            },
          });
        }
        if (managedImage && ['applied', 'no-op'].includes(planned.receipt.status)) {
          const current = active;
          const check = () => {
            requireAtlas(
              replacement === current && isProjectLockHeld(projectPath),
              'managed-image-install-unarmed',
            );
            runtime.adapter.transactionSync((tx) => {
              qualify(tx, committed, signal);
              requireDecision(tx, committed);
              const row = boundOccurrence(tx, committed);
              requireAtlas(
                row?.status === 'dispatching' &&
                  nativeSourceHash(JSON.parse(row.evidence_json ?? 'null')) ===
                    nativeSourceHash(attemptEvidence(committed)),
                'managed-image-dispatch-attempt-required',
              );
            });
            requireAtlas(raw !== null, 'managed-image-atlas-preimage-required');
            const file = path.join(projectPath, 'maps', 'atlas.json');
            const actual = readAtlasFileBytes(file, MAX_ATLAS_BYTES, () => {
              signal.throwIfAborted();
              registered();
            });
            requireAtlas(actual.toString('utf8') === raw, 'managed-image-atlas-preimage-changed');
          };
          // Durable actual leaf progress BEFORE invoking the installer. A crash,
          // decoder failure or rejected CAS after this marker is never no-effect.
          await runtime.services.recordLeafProgressQueued({
            occurrenceKey: leaf.occurrenceKey,
            paramsHash: nativeSourceHash(leaf.params),
            manifestRevision: MANIFEST,
            evidence: attemptEvidence(committed),
            result: nativeSourceJson({
              status: 'unknown',
              operationId: identity.operationId,
              reason: 'Managed image filesystem scope admitted; outcome unconfirmed.',
            }),
          });
          check();
          current.attempted = true;
          current.managedInstallation = await installAtlasManagedImage({
            capture: { projectId, workId, projectPath, assertCurrent: check },
            asset: managedImage.asset,
            bytes: Buffer.from(managedImage.bytesBase64, 'base64'),
            width: managedImage.width,
            height: managedImage.height,
            signal,
            decodeImage: options.decodeImage,
            checkDispatched: check,
            registerOwnedWrite(file) {
              check();
              const expected = path.join(projectPath, 'maps', managedImage.asset.relativePath);
              requireAtlas(file === expected, 'managed-image-owned-target-mismatch');
              assertSafePath(file);
              assertWithinProject(projectPath, file);
              registerSelfWrite(file);
            },
          });
          current.managedInstallation.assertCurrent();
        }
        if (!archive && request.kind !== 'edit' && planned.receipt.status === 'applied') {
          const restore = request;
          const annotation = planned.workspace.history.find(
            (h) => h.operationId === identity.operationId,
          )?.archiveAdoption;
          if (annotation) {
            const payload = withNativeReadonlySnapshot(projectPath, (tx) =>
              archiveHistoryProof(
                tx,
                workspace,
                {
                  ...identity,
                  intent: 'design_revision',
                  deltas: [],
                  preconditions: [],
                  archiveAdoption: annotation,
                  ...(restore.kind === 'undo'
                    ? { undoOf: restore.targetOperationId }
                    : { redoOf: restore.targetOperationId }),
                },
                raw,
              ),
            );
            const check = () => {
              signal.throwIfAborted();
              withNativeReadonlySnapshot(projectPath, (tx) => {
                qualify(tx, committed, signal);
                requireDecision(tx, committed);
              });
              requireAtlas(currentAtlasRaw() === raw, 'archive-history-preimage-changed');
            };
            active.archiveReadWitness = await verifyArchiveInstalled(
              payload,
              options.decodeImage,
              planned.workspace,
              check,
            );
          }
        }
        // Refused commands still get a native receipt. They do not install a
        // domain-only rejection receipt over otherwise unchanged project bytes.
        const delivery = !['applied', 'no-op'].includes(planned.receipt.status)
          ? { receipt: planned.receipt, warnings: [] }
          : await storageHost.repository.transact(
              projectId,
              (w) =>
                project(
                  w,
                  request,
                  generationCandidateId,
                  raw,
                  agent,
                  managedImage,
                  story,
                  storyRedo,
                  archive,
                  sync,
                ),
              signal,
            );
        if (archive && archive.diagnostics.length) delivery.warnings.push(...archive.diagnostics);
        const changed = stableStringify(workspace) !== stableStringify(planned.workspace);
        requireAtlas(
          !changed || active.installed || !['applied', 'no-op'].includes(delivery.receipt.status),
          'native-effect-unproved',
        );
        const confirmed = active.installed;
        if (!confirmed) {
          if (archive && active.attempted)
            return {
              outcome: await preserveUnknown(committed, true, [
                {
                  stage: 'archive-reference-not-installed',
                  error: 'Immutable files may exist without references.',
                },
              ]),
              confirmedApplied: false,
            };
          if (active.attempted)
            return {
              outcome: await preserveUnknown(committed, true, [
                {
                  stage: 'managed-image-map-not-committed',
                  error:
                    'Filesystem scope was attempted; the old map is preserved and no-effect is unproved.',
                },
              ]),
              confirmedApplied: false,
            };
          await recordNoEffect(committed, delivery, 'live-writer-not-attempted');
          return withNativeReadonlySnapshot(projectPath, (tx) =>
            readCommandResult(tx, committed, workspace, raw),
          );
        }
        await runtime.services.settleLeafOccurrenceQueued(leaf.occurrenceKey, {
          status: 'confirmed',
          result: nativeSourceJson(delivery),
          evidence: nativeSourceJson({
            kind: 'native-atlas-snapshot',
            version: 1,
            actionHash: nativeSourceHash(committed.action),
            occurrenceKey: leaf.occurrenceKey,
            nextSha256: hashRaw(nextRaw),
            receipt: delivery.receipt,
          }),
        });
        return {
          outcome: {
            status: 'settled',
            delivery,
            native: { conversationId: committed.conversationId, occurrenceKey: leaf.occurrenceKey },
          },
          confirmedApplied:
            delivery.receipt.status === 'applied' &&
            (delivery.receipt.changes.length > 0 || !!delivery.receipt.extensionChanges?.length),
        };
      } catch (error) {
        const failures: Failure[] = [{ stage: 'operation', error: errorText(error) }];
        // append may have committed its actual original before its final read
        // failed. Reopen that exact original; never invent a replacement turn.
        if (!original) {
          try {
            original = recoverAppendedOriginal(action);
          } catch (readError) {
            failures.push({ stage: 'original-recovery', error: errorText(readError) });
          }
        }
        if (!original)
          return {
            outcome: {
              status: 'unknown',
              operationId: identity.operationId,
              reason: failures.map((f) => `${f.stage}: ${f.error}`).join('; '),
            },
            confirmedApplied: false,
          };
        const committed = original;
        if (!active?.attempted) {
          try {
            await recordNoEffect(
              committed,
              failedBeforeEffect(committed, workspace, errorText(error), signal.aborted),
              'live-writer-not-attempted',
            );
            return withNativeReadonlySnapshot(projectPath, (tx) =>
              readCommandResult(tx, committed, workspace, raw),
            );
          } catch (saveError) {
            failures.push({ stage: 'no-effect-persistence', error: errorText(saveError) });
          }
        }
        // An actual attempted replacement is never cleared using a mismatching
        // old file. If both settlements fail, the caller still receives typed
        // unknown with both errors; the durable dispatch/attempt remains fenced.
        return {
          outcome: await preserveUnknown(committed, active?.attempted ?? false, failures),
          confirmedApplied: false,
        };
      } finally {
        if (replacement === active) replacement = undefined;
      }
    });
  }
  async function executeNative(
    value: AtlasNativeRequest,
    options: { signal?: AbortSignal; decodeImage?: AtlasImageDecoder } = {},
    generationCandidateId?: string,
  ): Promise<AtlasNativeDelivery> {
    return (await executeNativeCommand(value, options, generationCandidateId)).outcome;
  }
  function findAgentOriginal(
    tx: BetterSqliteTransactionContext,
    identity: AtlasAgentIdentity,
  ): Original | undefined {
    const original = findOriginal(tx, identity.command.operationId);
    if (!original) return undefined;
    const event = original.action.event;
    const deferredStoryDescriptors =
      identity.params.intent === 'story_change' &&
      Boolean(identity.params.descriptors?.length) &&
      !identity.command.storyPatches?.length;
    requireAtlas(
      event.kind === 'command' &&
        event.agent &&
        event.request.kind === 'edit' &&
        (deferredStoryDescriptors
          ? event.agent.commandHash === nativeSourceHash(event.request.command)
          : nativeSourceHash(event.request.command) === nativeSourceHash(identity.command)) &&
        event.agent.paramsHash === nativeSourceHash(identity.params) &&
        nativeSourceHash(event.agent.operation) === nativeSourceHash(identity.operation) &&
        nativeSourceHash(event.agent.occurrence) === nativeSourceHash(identity.occurrence),
      'agent-operation-id-conflict',
    );
    boundOccurrence(tx, original);
    return original;
  }
  function agentResult(result: NativeCommandResult): AtlasNativeAgentResult {
    // The same-snapshot retained receipt or the real completed native settle
    // already proved this result. Late parent cancellation cannot undo it.
    const { outcome, confirmedApplied } = result;
    return {
      outcome,
      response: {
        title: 'Atlas',
        output: stableStringify(outcome),
        metadata: { type: 'atlas-native-command', nativeAtlasOutcome: nativeSourceJson(outcome) },
        ...(confirmedApplied ? effectApplied('atlas_edit') : {}),
      },
    };
  }
  async function readRetainedAgentChange(
    ctx: AtlasAgentToolContext,
  ): Promise<AtlasNativeAgentResult | undefined> {
    const identity = atlasAgentIdentity(ctx, agentDependencies);
    return lock(async () => {
      registered();
      ctx.abort.throwIfAborted();
      // A genuinely absent prior original grants no preflight Atlas access.
      // Invalid/colliding native records throw; they are never a fresh miss.
      const original = withNativeReadonlySnapshot(projectPath, (tx) => {
        runtime.owner.guard(tx);
        return findAgentOriginal(tx, identity);
      });
      if (original === undefined) return undefined;
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      const retained = withNativeReadonlySnapshot(projectPath, (tx) => {
        runtime.owner.guard(tx);
        const current = findAgentOriginal(tx, identity);
        requireAtlas(
          current &&
            current.entryId === original.entryId &&
            current.conversationId === original.conversationId &&
            nativeSourceHash(current.action) === nativeSourceHash(original.action),
          'agent-retained-original-changed',
        );
        return readCommandResult(tx, current, workspace, raw);
      });
      return agentResult(retained);
    });
  }
  function qualifyAgentOperation(
    tx: BetterSqliteTransactionContext,
    proof: AtlasAgentOperationProof,
  ) {
    const admission = agentOperationAdmission;
    requireAtlas(
      admission &&
        admission.target &&
        nativeSourceHash(admission.target) === nativeSourceHash(proof.target) &&
        nativeSourceHash(admission.parent) === nativeSourceHash(proof.parent),
      'agent-live-admission-required',
    );
    requireAtlas(
      nativeSourceHash(
        readAtlasOperationParentProof(tx, agentDependencies, admission.ctx, admission.original),
      ) === nativeSourceHash(proof.parent),
      'agent-parent-approval-changed',
    );
  }
  function readAtlasNativeHistoryProof(
    tx: BetterSqliteTransactionContext,
    operationId: string,
    workspace: AtlasWorkspace,
    raw: string | null,
  ): AtlasNativeHistoryProof {
    const original = findOriginal(tx, operationId);
    requireAtlas(
      original && original.action.event.kind === 'command',
      'native-history-original-required',
    );
    const event = original.action.event,
      result = readCommandResult(tx, original, workspace, raw);
    requireAtlas(
      result.confirmedApplied && result.outcome.status === 'settled',
      'native-history-confirmed-required',
    );
    const history = workspace.history.filter((entry) => entry.operationId === operationId);
    requireAtlas(
      history.length === 1 &&
        history[0].historyId === result.outcome.delivery.receipt.historyId &&
        history[0].intent === 'design_revision',
      'native-history-design-required',
    );
    const historyHash = nativeSourceHash(history[0]),
      leaf = leafOf(original);
    const base = {
      operationId,
      actionEntryId: original.entryId,
      occurrenceKey: leaf.occurrenceKey,
      actionHash: nativeSourceHash(original.action),
      receiptHash: nativeSourceHash(result.outcome.delivery.receipt),
      historyHash,
    };
    if (event.historySha256 !== undefined) {
      requireAtlas(event.historySha256 === historyHash, 'native-history-proof-mismatch');
      return { ...base, witness: { kind: 'original-history-sha' } };
    }
    if (raw !== null && hashRaw(raw) === event.nextSha256)
      return {
        ...base,
        witness: { kind: 'exact-native-next-snapshot', nextSha256: event.nextSha256 },
      };
    const successors = tx.allSync<{ id: number }>(
      `SELECT id FROM entries WHERE json_extract(record,'$.kind')=?
      AND json_extract(record,'$.data.packet.registryId')=?
      AND json_extract(record,'$.data.event.agentOperation.target.original.operationId')=? LIMIT 65`,
      ATLAS_ACTION_KIND,
      projectId,
      operationId,
    );
    requireAtlas(successors.length <= 64, 'native-history-proof-window');
    for (const row of successors) {
      const successor = readOriginal(tx, row.id),
        e = successor.action.event;
      if (
        e.kind !== 'command' ||
        !e.agentOperation ||
        !['undo', 'redo'].includes(e.agentOperation.target.kind)
      )
        continue;
      const target = e.agentOperation.target;
      if (target.kind !== 'undo' && target.kind !== 'redo') continue;
      const prior = target.original;
      requireAtlas(
        prior.actionEntryId === original.entryId &&
          prior.actionHash === base.actionHash &&
          prior.receiptHash === base.receiptHash &&
          prior.historyHash === historyHash,
        'native-history-proof-mismatch',
      );
      requireAtlas(
        readCommandResult(tx, successor, workspace, raw).confirmedApplied,
        'native-history-successor-unconfirmed',
      );
      return {
        ...base,
        witness: {
          kind: 'verified-history-successor',
          actionEntryId: successor.entryId,
          actionHash: nativeSourceHash(successor.action),
        },
      };
    }
    return fail('native-history-proof-unavailable');
  }
  function resolveAgentNativeRequest(
    workspace: AtlasWorkspace,
    raw: string | null,
  ): AtlasNativeRequest {
    const admission = agentOperationAdmission;
    requireAtlas(admission, 'agent-live-admission-required');
    const identity = atlasAgentOperationIdentity(admission),
      parent = admission.parent;
    if (parent.toolId === 'atlas_edit') {
      agentCommandWitnesses.set(admission, { kind: 'edit' });
      const command = buildAtlasCommandFromAgentParams(workspace, parent.acceptedInput, {
        operationId: identity.operationId,
        projectId: identity.projectId,
        actorId: identity.actor.id,
        actorKind: 'ai',
      });
      return { kind: 'edit', command };
    }
    const input = parent.acceptedInput;
    if (input.kind === 'adopt') {
      requireAtlas(input.baseRevision === workspace.revision, 'generation-base-changed');
      const { original, outcome } = withNativeReadonlySnapshot(projectPath, (tx) =>
        readDurableAgentGenerationCandidate(tx, input.candidateId, raw, workspace),
      );
      agentCommandWitnesses.set(admission, {
        kind: 'adopt',
        candidateId: input.candidateId,
        candidateOriginalEntryId: original.entryId,
        candidateActionHash: nativeSourceHash(original.action),
        candidateOccurrenceKey: outcome.native.occurrenceKey,
        candidateHash: nativeSourceHash(outcome.candidate),
      });
      return {
        kind: 'edit',
        command: atlasAgentGenerationAdoptionCommand(
          identity,
          input.candidateId,
          outcome.candidate,
        ),
      };
    }
    requireAtlas(input.kind === 'undo' || input.kind === 'redo', 'agent-command-kind-required');
    const original = withNativeReadonlySnapshot(projectPath, (tx) =>
      readAtlasNativeHistoryProof(tx, input.targetOperationId, workspace, raw),
    );
    if (input.kind === 'redo') {
      const selected = [...workspace.history]
        .reverse()
        .find((entry) => entry.undoOf === input.targetOperationId);
      requireAtlas(selected, 'native-history-undo-required');
      const selectedUndo = withNativeReadonlySnapshot(projectPath, (tx) =>
        readAtlasNativeHistoryProof(tx, selected.operationId, workspace, raw),
      );
      agentCommandWitnesses.set(admission, { kind: 'redo', original, selectedUndo });
    } else agentCommandWitnesses.set(admission, { kind: 'undo', original });
    return { kind: input.kind, targetOperationId: input.targetOperationId, identity };
  }
  function checkAgentOperationCommandPolicy(
    workspace: AtlasWorkspace,
    command: AtlasCommand,
    request: AtlasNativeRequest | undefined,
    generationCandidateId: string | undefined,
    raw: string | null | undefined,
    admission: AtlasAgentOperationAdmission,
  ) {
    const identity = atlasAgentOperationIdentity(admission),
      witness = agentCommandWitnesses.get(admission);
    const isDesign =
      command.intent === 'design_revision' &&
      !command.eventRef &&
      !command.qualificationRef &&
      !command.sourceScope &&
      !command.storyPatches;
    const isStoryEdit = witness?.kind === 'edit' && isQualifiedAgentStoryChange(workspace, command);
    if (
      !request ||
      !witness ||
      command.operationId !== identity.operationId ||
      command.projectId !== identity.projectId ||
      command.baseRevision !== identity.baseRevision ||
      command.actor.kind !== 'ai' ||
      command.actor.id !== actor ||
      (!isDesign && !isStoryEdit)
    )
      return [
        {
          code: 'agent-design-only',
          message: 'The actual accepted native AI design or story_change operation is required.',
        },
      ];
    withNativeReadonlySnapshot(projectPath, (tx) => {
      requireAtlas(
        nativeSourceHash(
          readAtlasOperationParentProof(tx, agentDependencies, admission.ctx, admission.original),
        ) === nativeSourceHash(admission.parent),
        'agent-parent-approval-changed',
      );
      if (witness.kind === 'adopt') {
        requireAtlas(
          raw !== undefined && generationCandidateId === witness.candidateId,
          'generation-command-mismatch',
        );
        checkAgentGenerationCommand(tx, witness.candidateId, raw, workspace, command, identity);
      }
      if (witness.kind === 'undo' || witness.kind === 'redo') {
        requireAtlas(
          raw !== undefined &&
            request.kind === witness.kind &&
            request.targetOperationId === witness.original.operationId &&
            nativeSourceHash(
              readAtlasNativeHistoryProof(tx, witness.original.operationId, workspace, raw),
            ) === nativeSourceHash(witness.original),
          'native-history-proof-mismatch',
        );
        if (witness.kind === 'redo') {
          const selected = [...workspace.history]
            .reverse()
            .find((entry) => entry.undoOf === request.targetOperationId);
          requireAtlas(
            selected?.operationId === witness.selectedUndo.operationId &&
              nativeSourceHash(
                readAtlasNativeHistoryProof(tx, selected.operationId, workspace, raw),
              ) === nativeSourceHash(witness.selectedUndo),
            'native-history-proof-mismatch',
          );
        }
      }
    });
    if (
      witness.kind === 'edit' &&
      (command.generationAdoption ||
        command.undoOf ||
        command.redoOf ||
        command.archiveAdoption ||
        command.extensionChanges)
    )
      return [
        {
          code: 'agent-design-only',
          message: 'The accepted edit cannot assert another native operation.',
        },
      ];
    return witness.kind === 'adopt' ? [] : manualGenerationDiagnostics(workspace, command);
  }
  function bindAtlasProjectedCommand(
    admission: AtlasAgentOperationAdmission,
    request: AtlasNativeRequest,
    raw: string | null,
    workspace: AtlasWorkspace,
    planned: ReturnType<typeof applyAtlasCommand>,
    nextRaw: string,
  ): AtlasAgentOperationProof {
    const witness = agentCommandWitnesses.get(admission);
    requireAtlas(witness, 'agent-projection-required');
    const target = {
      ...witness,
      request,
      rawPreimageHash: nativeSourceHash(preimage(raw, workspace)),
      nextSha256: hashRaw(nextRaw),
      plannedReceiptHash: nativeSourceHash(planned.receipt),
    };
    const projected = atlasPostProjectionSchema.parse({
      ...target,
      targetHash: nativeSourceHash(target),
    });
    requireAtlas(
      !admission.target || nativeSourceHash(admission.target) === nativeSourceHash(projected),
      'agent-projection-changed',
    );
    admission.target = projected;
    return atlasAgentOperationProofSchema.parse({
      kind: 'native-atlas-agent-operation',
      version: 1,
      parent: admission.parent,
      target: projected,
    });
  }
  function findAgentAtlasOriginal(tx: BetterSqliteTransactionContext, ctx: AtlasAgentToolContext) {
    const identity = atlasOperationIdentity(ctx, projectPath);
    const rows = tx.allSync<{ id: number }>(
      `SELECT id FROM entries WHERE json_extract(record,'$.kind')=?
      AND json_extract(record,'$.data.packet.registryId')=? AND (
        (json_extract(record,'$.data.event.agentOperation.parent.operation.sessionId')=?
        AND json_extract(record,'$.data.event.agentOperation.parent.operation.originalRequestId')=?
        AND json_extract(record,'$.data.event.agentOperation.parent.occurrence.sourceMessageId')=?
        AND json_extract(record,'$.data.event.agentOperation.parent.occurrence.callId')=?
        AND json_extract(record,'$.data.event.agentOperation.parent.occurrence.callIndex')=?) OR
        (json_extract(record,'$.data.event.agentOperation.parent.step.enablingOperation.sessionId')=?
        AND json_extract(record,'$.data.event.agentOperation.parent.step.enablingOperation.originalRequestId')=?
        AND json_extract(record,'$.data.event.agentOperation.parent.step.enablingOccurrence.sourceMessageId')=?
        AND json_extract(record,'$.data.event.agentOperation.parent.step.enablingOccurrence.callId')=?
        AND json_extract(record,'$.data.event.agentOperation.parent.step.enablingOccurrence.callIndex')=?)) LIMIT 2`,
      ATLAS_ACTION_KIND,
      projectId,
      identity.operation.sessionId,
      identity.operation.originalRequestId,
      identity.occurrence.sourceMessageId,
      identity.occurrence.callId,
      identity.occurrence.callIndex,
      identity.operation.sessionId,
      identity.operation.originalRequestId,
      identity.occurrence.sourceMessageId,
      identity.occurrence.callId,
      identity.occurrence.callIndex,
    );
    requireAtlas(rows.length < 2, 'agent-operation-original-ambiguous');
    if (!rows.length) return undefined;
    const original = readOriginal(tx, rows[0].id),
      event = original.action.event;
    requireAtlas(
      (event.kind === 'command' || event.kind === 'generation') &&
        event.agentOperation &&
        event.agentOperation.parent.actor === actor &&
        event.agentOperation.parent.toolId === identity.call.toolId &&
        event.agentOperation.parent.acceptedInputHash ===
          nativeSourceHash(identity.call.acceptedInput),
      'agent-operation-id-conflict',
    );
    return original;
  }
  async function readAtlasOperationSettlement(
    identity: AtlasOuterIdentity,
  ): Promise<AtlasAgentOperationResult | undefined> {
    return lock(async () => {
      const current = registered();
      const observed = withNativeReadonlySnapshot(projectPath, (tx) => {
        runtime.owner.guard(tx);
        const row = readAtlasOuterRow(tx, identity.outerOccurrenceKey);
        requireAtlas(row, 'agent-retained-original-changed');
        const producer = readAtlasOuterProducer(row);
        requireAtlas(
          nativeSourceHash(producer) === identity.producerHash &&
            producer.paramsHash === identity.acceptedInputHash &&
            producer.operation.projectPath === projectPath,
          'agent-retained-original-changed',
        );
        const evidence: unknown = JSON.parse(row.evidence_json ?? 'null');
        if (
          evidence &&
          typeof evidence === 'object' &&
          'kind' in evidence &&
          evidence.kind === 'native-atlas-admission-refusal'
        ) {
          const seal = readAtlasSealedRefusalInTx(tx, producer, row);
          requireAtlas(
            seal.projectId === projectId &&
              seal.workId === workId &&
              seal.actor === actor &&
              seal.sourceHash === nativeSourceHash(current.source),
            'project-source-changed',
          );
          readAtlasStoredTerminalInTx(tx, producer, row);
          return { refusal: true as const };
        }
        const link = readAtlasLink(evidence),
          actual = readAtlasInnerTerminalInTx(tx, producer, link);
        const terminal = atlasTerminalSchema.safeParse(evidence);
        const outcome = actual.actualResult.outcome;
        const advanced =
          row.status === 'unknown' &&
          terminal.success &&
          terminal.data.innerStatus === 'unknown' &&
          actual.status === 'confirmed' &&
          outcome.status === 'settled' &&
          'delivery' in outcome &&
          outcome.delivery.warnings.some((warning) => warning.code === 'native-reconciled');
        if (!advanced) readAtlasStoredTerminalInTx(tx, producer, row);
        checkSource(actual.original.action);
        return { actual, producer, link, advanced };
      });
      if (!observed || 'refusal' in observed) return undefined;
      const { actual, producer, link } = observed;
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      if (actual.original.action.event.kind === 'command') {
        withNativeReadonlySnapshot(projectPath, (tx) => {
          runtime.owner.guard(tx);
          checkSource(actual.original.action);
          const now = readAtlasInnerTerminalInTx(tx, producer, link);
          requireAtlas(
            now.responseDigest === actual.responseDigest,
            'agent-retained-original-changed',
          );
          const receipt = readCommandResult(tx, now.original, workspace, raw);
          if (now.status !== 'unknown')
            requireAtlas(
              nativeSourceHash(receipt.outcome) === nativeSourceHash(now.actualResult.outcome),
              'receipt-snapshot-mismatch',
            );
          if (observed.advanced) {
            const currentOuter = readAtlasOuterRow(tx, identity.outerOccurrenceKey);
            requireAtlas(currentOuter, 'agent-retained-original-changed');
            readAtlasPriorUnknownDeliveryInTx(tx, producer, currentOuter);
          }
        });
      } else {
        const event = actual.original.action.event;
        requireAtlas(
          event.kind === 'generation' &&
            nativeSourceHash(event.atlas) === nativeSourceHash(preimage(raw, workspace)),
          'generation-base-changed',
        );
        checkSource(actual.original.action);
      }
      registered();
      return actual.actualResult;
    });
  }
  async function readRetainedAgentAtlasTool(
    ctx: AtlasAgentToolContext,
  ): Promise<AtlasAgentOperationResult | undefined> {
    ctx.abort.throwIfAborted();
    return lock(async () => {
      registered();
      const original = withNativeReadonlySnapshot(projectPath, (tx) => {
        runtime.owner.guard(tx);
        return findAgentAtlasOriginal(tx, ctx);
      });
      if (!original) return undefined;
      const event = original.action.event;
      requireAtlas(
        (event.kind === 'command' || event.kind === 'generation') && event.agentOperation,
        'agent-operation-original-required',
      );
      return readAtlasOperationSettlement({
        outerOccurrenceKey: event.agentOperation.parent.enclosing.occurrenceKey,
        producerHash: event.agentOperation.parent.enclosing.producerHash,
        acceptedInputHash: event.agentOperation.parent.acceptedInputHash,
      });
    });
  }
  async function generateAgentAtlas(admission: AtlasAgentOperationAdmission): Promise<void> {
    const parent = admission.parent;
    requireAtlas(
      parent.toolId === 'atlas_operation' &&
        (parent.acceptedInput.kind === 'generate' || parent.acceptedInput.kind === 'rebuild'),
      'agent-generation-required',
    );
    const input = parent.acceptedInput,
      signal = AbortSignal.any([...(capture.signal ? [capture.signal] : []), admission.ctx.abort]);
    const raw = await storageHost.storage.readRaw(projectId),
      workspace = decode(raw, projectId);
    const request = resolveAtlasAgentGeneration(workspace, input);
    const target = {
      kind: 'generation' as const,
      mode: input.kind,
      request,
      rawPreimageHash: nativeSourceHash(preimage(raw, workspace)),
      baseRevision: workspace.revision,
    };
    admission.target = atlasPostProjectionSchema.parse({
      ...target,
      targetHash: nativeSourceHash(target),
    });
    const agentOperation = atlasAgentOperationProofSchema.parse({
      kind: 'native-atlas-agent-operation',
      version: 1,
      parent,
      target: admission.target,
    });
    const action = actionSchema.parse({
      version: 1,
      packet: packet(admission.operationId),
      event: {
        kind: 'generation',
        input,
        request,
        atlas: preimage(raw, workspace),
        agentOperation,
      },
    });
    let original: Original | undefined,
      computationStarted = false;
    try {
      original = await append(action);
      const committed = original;
      await associateAtlasOriginal({
        conversationId: committed.conversationId,
        actionEntryId: committed.entryId,
        innerOccurrenceKey: leafOf(committed).occurrenceKey,
      });
      const leaf = await beginAgentOperation(committed, signal);
      await recordAtlasPhase(
        {
          conversationId: committed.conversationId,
          actionEntryId: committed.entryId,
          innerOccurrenceKey: leaf.occurrenceKey,
        },
        'computation-started',
      );
      withNativeReadonlySnapshot(projectPath, (tx) => qualify(tx, committed, signal));
      computationStarted = true;
      const candidate = atlasGenerationCandidateSchema.parse(
        computeAtlasGeneration(workspace, request, signal),
      );
      requireAtlas(
        (await storageHost.storage.readRaw(projectId)) === raw,
        'generation-base-changed',
      );
      await runtime.adapter.transactionSyncQueued((tx) => {
        // Record a completed real computation, including its cancelled result,
        // without asking its ended original for fresh execution permission.
        runtime.owner.guard(tx);
        checkSource(committed.action);
        requireAtlas(
          nativeSourceHash(readOriginal(tx, committed.entryId).action) ===
            nativeSourceHash(committed.action),
          'original-changed',
        );
        requireDecision(tx, committed);
        requireAtlas(
          boundOccurrence(tx, committed)?.status === 'dispatching',
          'native-dispatch-required',
        );
        const result = { candidateId: generationId(committed), candidate };
        runtime.services.settleLeafOccurrence(
          leaf.occurrenceKey,
          {
            status: 'confirmed',
            result: nativeSourceJson(result),
            evidence: nativeSourceJson({
              kind: 'native-atlas-generation',
              version: 1,
              actionHash: nativeSourceHash(committed.action),
              occurrenceKey: leaf.occurrenceKey,
              candidateId: result.candidateId,
              candidateSha256: nativeSourceHash(candidate),
            }),
          },
          tx,
        );
      });
    } catch (error) {
      const failures: Failure[] = [{ stage: 'generation', error: errorText(error) }];
      if (!original) original = recoverAppendedOriginal(action);
      if (!original) throw error;
      if (!computationStarted)
        await recordNoEffect(
          original,
          {
            status: 'unknown',
            operationId: admission.operationId,
            reason: `generation: ${errorText(error)}`,
          },
          'live-writer-not-attempted',
        );
      else await preserveUnknown(original, false, failures);
    }
  }
  async function executeAgentAtlasTool(
    ctx: AtlasAgentToolContext,
    captureParent: () => NativeOriginalRequestBookend,
  ): Promise<AtlasAgentOperationResult> {
    return lock(async () => {
      const retained = await readRetainedAgentAtlasTool(ctx);
      if (retained !== undefined) return retained;
      // Recheck the actual native parent source inside the existing project
      // lock, before this first Atlas original or command can be created.
      await assertNativeChapterSourceCurrent(projectPath);
      const original = captureParent();
      original.assertCurrent();
      const identity = atlasOperationIdentity(ctx, projectPath);
      const parent = await runtime.adapter.transactionSyncQueued((tx) =>
        readAtlasOperationParentProof(tx, agentDependencies, ctx, original),
      );
      original.assertCurrent();
      ctx.abort.throwIfAborted();
      registered();
      requireAtlas(!agentOperationAdmission, 'agent-concurrent-admission');
      const admission: AtlasAgentOperationAdmission = {
        ctx,
        original,
        parent,
        operationId: identity.operationId,
      };
      agentOperationAdmission = admission;
      try {
        let unknownDelivery: Extract<AtlasNativeDelivery, { status: 'unknown' }> | undefined;
        if (parent.operationKind === 'generate' || parent.operationKind === 'rebuild')
          await generateAgentAtlas(admission);
        else {
          const nativeResult = await executeNativeCommand(
            { kind: 'agent-operation' },
            { signal: ctx.abort },
          );
          if (nativeResult.outcome.status === 'unknown') unknownDelivery = nativeResult.outcome;
        }
        // The real inner native row, never the planned receipt, supplies this
        // typed outcome. No post-settlement parent/abort re-admission.
        return await stageAtlasOperationResponse(runtime, unknownDelivery);
      } finally {
        agentOperationAdmission = undefined;
      }
    });
  }
  async function executeSyncChange(
    ctx: AtlasAgentToolContext,
    captureParent: (work: AtlasReadWork) => Promise<{
      original: NativeOriginalRequestBookend;
      openAuthoredRead: typeof openAuthoredRead;
    }>,
    readAcceptedPublication: AcceptedPublicationReader,
  ): Promise<AtlasNativeDelivery> {
    const params = z
      .object({ proposal: atlasSyncProposalSelectionSchema, review: atlasSyncOccurrenceSchema })
      .strict()
      .parse(ctx.params);
    const ref = ctx.nativeTurnReference;
    requireAtlas(
      ref?.toolOccurrence?.toolName === 'atlas_sync_apply' &&
        params.review.toolName === 'atlas_sync_review',
      'sync-current-tool-required',
    );
    const operation = {
      projectPath,
      sessionId: ref.sessionId ?? ctx.sessionId,
      originalRequestId: ref.originalRequestId,
    };
    requireAtlas(
      nativeSourceHash(operation) === nativeSourceHash(params.proposal.operation),
      'sync-same-parent-required',
    );
    const operationId = `atlas-sync:${nativeSourceHash({ operation: params.proposal.operation, occurrence: params.proposal.occurrence })}`;
    return lock(async () => {
      registered();
      ctx.abort.throwIfAborted();
      // Discover the actual retained original and occurrence before Atlas IO.
      const previous = withNativeReadonlySnapshot(projectPath, (tx) => {
        const original = findOriginal(tx, operationId);
        if (!original) return undefined;
        const event = original.action.event;
        requireAtlas(
          event.kind === 'command' &&
            event.sync &&
            event.request.kind === 'edit' &&
            event.sync.commandSha256 === params.proposal.commandSha256 &&
            event.sync.proposal.basisSha256 === params.proposal.basisSha256 &&
            nativeSourceHash(event.sync.producer.operation) === nativeSourceHash(operation) &&
            nativeSourceHash(event.sync.review.occurrence) === nativeSourceHash(params.review),
          'sync-operation-id-conflict',
        );
        boundOccurrence(tx, original);
        return original;
      });
      if (previous) {
        const raw = await storageHost.storage.readRaw(projectId),
          workspace = decode(raw, projectId);
        return withNativeReadonlySnapshot(projectPath, (tx) =>
          readReceipt(tx, readOriginal(tx, previous.entryId), workspace, raw),
        );
      }
      // Qualification owns its original work. Later synchronous native checks
      // reopen the same proof graph with one separate bounded read per phase.
      const work = new (class extends AtlasReadWork {
          private validationWork: AtlasReadWork | undefined;
          override get remaining() {
            return this.validationWork?.remaining ?? super.remaining;
          }
          override charge(kind: Parameters<AtlasReadWork['charge']>[0]) {
            if (this.validationWork) this.validationWork.charge(kind);
            else super.charge(kind);
          }
          validate(read: () => void) {
            if (this.validationWork) {
              read();
              return;
            }
            this.validationWork = new AtlasReadWork(this.signal);
            try {
              read();
            } finally {
              this.validationWork = undefined;
            }
          }
        })(ctx.abort),
        captured = await captureParent(work),
        parent = captured.original;
      const resolved = withNativeReadonlySnapshot(projectPath, (tx) =>
        resolveAtlasSyncProposalInTx(tx, params.proposal, work),
      );
      requireAtlas(
        resolved.proposal.command.operationId === operationId,
        'sync-command-id-mismatch',
      );
      const source = await qualifyAtlasSyncSource({
        installation: {
          projectId,
          projectPath,
          actorId: actor,
          openAuthoredRead: captured.openAuthoredRead,
        },
        command: resolved.proposal.command,
        selection: resolved.proposal.selection,
        readAcceptedPublication,
        work,
      });
      requireAtlas(
        nativeSourceHash(source.proposal) === nativeSourceHash(resolved.proposal),
        'sync-source-stale',
      );
      const proof = withNativeReadonlyConnection(projectPath, () =>
        withNativeReadonlySnapshot(projectPath, (tx) => {
          const reviewed = resolveAtlasSyncReviewInTx(tx, operation, params.review, work);
          return readAtlasSyncApplyApprovalInTx(
            tx,
            runtime,
            parent,
            params,
            resolved.locator,
            reviewed,
            source,
          );
        }),
      );
      requireAtlas(!syncAdmission, 'sync-concurrent-admission');
      syncAdmission = {
        source,
        original: parent,
        params,
        proof,
        validateRead: (read) => work.validate(read),
      };
      runtime.owner.renew(runtime.adapter);
      snapshotAtlasJsonToLocalHistory(projectPath);
      try {
        return (
          await executeNativeCommand(
            { kind: 'edit', command: source.proposal.command },
            { signal: ctx.abort },
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            proof,
          )
        ).outcome;
      } finally {
        syncAdmission = undefined;
      }
    });
  }
  async function executeAgentChange(
    ctx: AtlasAgentToolContext,
    captureParent: () => NativeOriginalRequestBookend,
  ): Promise<AtlasNativeAgentResult> {
    const initialIdentity = atlasAgentIdentity(ctx, agentDependencies);
    return lock(async () => {
      // The existing DB-first reader proves retained identity before Atlas IO.
      // A genuine miss performs no Atlas read and acquires no fresh authority.
      const retained = await readRetainedAgentChange(ctx);
      if (retained !== undefined) return retained;
      const identity =
        initialIdentity.params.intent === 'story_change' &&
        initialIdentity.params.descriptors?.length
          ? atlasAgentIdentity(
              ctx,
              agentDependencies,
              decode(await storageHost.storage.readRaw(projectId), projectId),
            )
          : initialIdentity;
      const request: AtlasNativeRequest = { kind: 'edit', command: identity.command };
      const captured = captureParent();
      const proof = await runtime.adapter.transactionSyncQueued((tx) =>
        readAtlasAgentProof(tx, agentDependencies, identity, captured),
      );
      requireAtlas(!agentAdmission, 'agent-concurrent-admission');
      agentAdmission = { identity, original: captured, proof };
      let result: NativeCommandResult;
      try {
        result = await executeNativeCommand(request, { signal: ctx.abort }, undefined, proof);
      } finally {
        agentAdmission = undefined;
      }
      return agentResult(result);
    });
  }
  /** Called only by Main with its lazy retained preview. Historical receipts
   * are read BEFORE consuming any new preview/source proof. An unknown original
   * is returned unchanged; this method never retries a filesystem installation. */
  function currentAtlasRaw(): string | null {
    const file = path.join(projectPath, 'maps', 'atlas.json');
    assertSafePath(file);
    assertWithinProject(projectPath, file);
    return existsSync(file)
      ? readAtlasFileBytes(file, MAX_ATLAS_BYTES, registered).toString('utf8')
      : null;
  }
  const archiveAssetId = (payload: AtlasArchivePayload, sourceId: string) =>
    payload.request.mapping.kind === 'same-project'
      ? sourceId
      : 'fileasset-' +
        hashRaw(stableStringify([workId, payload.zipSha256, 'assets', sourceId])).slice(0, 48);
  async function verifyArchiveInstalled(
    payload: AtlasArchivePayload,
    decoder: AtlasImageDecoder = decodeAtlasImageWithNativeImage,
    workspace?: AtlasWorkspace,
    check: () => void = registered,
  ) {
    const witnesses: (() => void)[] = [];
    for (const image of payload.assets) {
      const source = payload.source.assets[image.assetId],
        assetId = archiveAssetId(payload, image.assetId);
      if (workspace && !ownValue(workspace.assets, assetId)) continue;
      const relativePath =
        payload.request.mapping.kind === 'same-project'
          ? source.relativePath
          : `assets/${assetId}.${source.mediaType === 'image/png' ? 'png' : 'jpg'}`;
      const file = path.join(projectPath, 'maps', relativePath);

      const bytes = readAtlasFileBytes(file, ATLAS_IMAGE_LIMITS.bytes, check);
      const actual = await qualifyAtlasImage(bytes, decoder, check);
      requireAtlas(
        actual.contentDigest === source.contentDigest &&
          actual.byteSize === source.byteSize &&
          actual.mediaType === source.mediaType &&
          actual.width === image.width &&
          actual.height === image.height,
        'archive-reconcile-image-mismatch',
      );
      const witness = () => {
        const current = readAtlasFileBytes(file, ATLAS_IMAGE_LIMITS.bytes, check);
        requireAtlas(
          current.length === source.byteSize &&
            createHash('sha256').update(current).digest('hex') === source.contentDigest,
          'archive-reconcile-file-changed',
        );
      };
      witness();
      witnesses.push(witness);
    }
    return () => witnesses.forEach((check) => check());
  }
  async function adoptArchive(
    value: AtlasArchiveRequest,
    getPreview: () => AtlasArchivePreview,
    options: { signal?: AbortSignal; decodeImage?: AtlasImageDecoder } = {},
  ): Promise<AtlasArchiveDelivery> {
    const request = cloneJson(atlasArchiveRequestSchema.parse(value));
    const signal = AbortSignal.any([
      AbortSignal.timeout(30_000),
      ...(capture.signal ? [capture.signal] : []),
      ...(options.signal ? [options.signal] : []),
    ]);
    return lock(async () => {
      registered();
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      const retained = withNativeReadonlySnapshot(projectPath, (tx) => {
        const original = findOriginal(tx, request.operationId);
        if (!original) return undefined;
        const event = original.action.event;
        requireAtlas(
          event.kind === 'command' &&
            event.archive &&
            nativeSourceHash(event.archive.request) === nativeSourceHash(request),
          'operation-id-conflict',
        );
        return readCommandResult(tx, original, workspace, raw).outcome;
      });
      if (retained) return retained;
      signal.throwIfAborted();
      const preview = getPreview(),
        source = registered();
      const check = () => {
        signal.throwIfAborted();
        registered();
        assertAtlasFileCapture(preview.capture, signal);
        requireAtlas(currentAtlasRaw() === raw, 'archive-atlas-preimage-changed');
        requireAtlas(
          nativeSourceHash(registered().source) === nativeSourceHash(source.source),
          'archive-source-changed',
        );
      };
      check();
      const targets =
        request.mapping.kind === 'copy-spatial' &&
        (request.mapping.bindings.some((c) => 'targetId' in c) ||
          request.mapping.locations.some((c) => c.targetId !== null))
          ? (
              await readAtlasBindingCatalog(
                {
                  workspace,
                  workId,
                  projectPath,
                  async assertCurrent() {
                    check();
                  },
                },
                signal,
              )
            ).items
          : [];
      check();
      const prepared = await prepareAtlasArchive(
        workspace,
        actor,
        workId,
        request,
        preview,
        targets,
        check,
        options.decodeImage ?? decodeAtlasImageWithNativeImage,
        signal,
      );
      check();
      if (prepared.status !== 'ready') return prepared;
      requireAtlas(!archiveAdmission, 'archive-admission-already-armed');
      archiveAdmission = { payload: cloneJson(prepared.payload), preview };
      try {
        const execution: NativeArchiveExecutionTuple = [
          { kind: 'edit', command: prepared.command },
          { ...options, signal },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          prepared.payload,
        ];
        return (await executeNativeCommand(...execution)).outcome;
      } finally {
        archiveAdmission = undefined;
      }
    });
  }
  async function archiveMapping(
    value: AtlasArchiveDiscoveryRequest,
    getPreview: () => AtlasArchivePreview,
    options: { signal?: AbortSignal } = {},
  ) {
    const request = atlasArchiveDiscoverySchema.parse(value);
    const signal = AbortSignal.any([
      ...(capture.signal ? [capture.signal] : []),
      ...(options.signal ? [options.signal] : []),
    ]);
    return lock(async () => {
      const deadline = Date.now() + 30_000;
      registered();
      signal.throwIfAborted();
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId),
        preview = getPreview(),
        source = registered();
      const zipSha = createHash('sha256').update(preview.archive.originalZip).digest('hex');
      const check = () => {
        signal.throwIfAborted();
        registered();
        assertAtlasFileCapture(preview.capture, signal);
        requireAtlas(Date.now() < deadline, 'archive-discovery-budget');
        requireAtlas(
          preview.capture.projectId === projectId && preview.capture.workId === workId,
          'archive-preview-work-mismatch',
        );
        requireAtlas(preview.previewId === request.previewId, 'archive-preview-id-mismatch');
        requireAtlas(
          createHash('sha256').update(preview.archive.originalZip).digest('hex') === zipSha,
          'archive-preview-content-changed',
        );
        requireAtlas(
          currentAtlasRaw() === raw &&
            nativeSourceHash(registered().source) === nativeSourceHash(source.source),
          'archive-discovery-source-changed',
        );
      };
      check();
      const targets = (
        await readAtlasBindingCatalog(
          {
            workspace,
            workId,
            projectPath,
            async assertCurrent() {
              check();
            },
          },
          signal,
        )
      ).items;
      return discoverAtlasArchive(workspace, preview, targets, request, check, signal);
    });
  }
  async function adoptManagedImage(
    value: AtlasManagedImageRequest,
    getPreview: () => AtlasManagedImagePreview,
    options: { signal?: AbortSignal; decodeImage?: AtlasImageDecoder } = {},
  ): Promise<AtlasNativeDelivery> {
    const request = cloneJson(atlasManagedImageRequestSchema.parse(value));
    return lock(async () => {
      registered();
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      const retained = withNativeReadonlySnapshot(projectPath, (tx) => {
        const original = findOriginal(tx, request.operationId);
        if (!original) return undefined;
        const event = original.action.event;
        requireAtlas(
          event.kind === 'command' &&
            event.managedImage &&
            nativeSourceHash(event.managedImage.request) === nativeSourceHash(request),
          'operation-id-conflict',
        );
        return readReceipt(tx, original, workspace, raw);
      });
      if (retained) return retained;
      const signal = AbortSignal.any([
        ...(capture.signal ? [capture.signal] : []),
        ...(options.signal ? [options.signal] : []),
      ]);
      signal.throwIfAborted();
      const preview = getPreview();
      requireAtlas(
        preview.capture.projectPath === projectPath &&
          preview.capture.projectId === projectId &&
          preview.capture.workId === workId,
        'managed-image-preview-project-mismatch',
      );
      const check = () => {
        registered();
        signal.throwIfAborted();
        preview.capture.assertCurrent();
        const file = path.join(projectPath, 'maps', 'atlas.json');
        assertOrdinaryAtlasPath(file);
        const actual = readAtlasFileBytes(file, MAX_ATLAS_BYTES, () => {
          registered();
          signal.throwIfAborted();
        });
        requireAtlas(actual.toString('utf8') === raw, 'managed-image-atlas-preimage-changed');
      };
      check();
      const prepared = await prepareAtlasManagedImage(
        workspace,
        actor,
        workId,
        request,
        preview,
        check,
        options.decodeImage,
      );
      check();
      requireAtlas(!managedAdmission, 'managed-image-admission-already-armed');
      managedAdmission = { payload: prepared.payload, preview };
      try {
        return (
          await executeNativeCommand(
            { kind: 'edit', command: prepared.command },
            { ...options, signal },
            undefined,
            undefined,
            prepared.payload,
          )
        ).outcome;
      } finally {
        managedAdmission = undefined;
      }
    });
  }
  // Closed HUMAN AUTHOR location protocol. The ordinary command/live-tool source
  // guards above are unchanged; only a verified card receipt can cross this
  // protocol's one specific project.yaml transition.
  function locationEvent(original: Original) {
    const event = original.action.event;
    requireAtlas(event.kind === 'location-lifecycle', 'location-original-required');
    return event;
  }
  function locationAtlasRaw() {
    const target = path.join(projectPath, 'maps', 'atlas.json');
    assertSafePath(target);
    assertWithinProject(projectPath, target);
    const read = readNativeConsumedFile(target, projectPath);
    requireAtlas(
      read.bytes === null || read.bytes.length <= MAX_ATLAS_BYTES,
      'location-map-too-large',
    );
    return read.bytes?.toString('utf8') ?? null;
  }
  function locationCardRoot(tx: BetterSqliteTransactionContext, original: Original) {
    const event = locationEvent(original);
    const root =
      event.cardRootEntryId === null ? original : readOriginal(tx, event.cardRootEntryId);
    const initial = locationEvent(root);
    requireAtlas(
      initial.card &&
        initial.cardRootEntryId === null &&
        initial.request.kind !== 'resume' &&
        initial.correlationId === event.correlationId &&
        initial.correlationId === root.action.packet.operationId,
      'location-card-root-mismatch',
    );
    return root;
  }
  function locationLeaf(
    original: Original,
    stage: 'card' | 'map',
    plan?: LocationMapPlan,
  ): BeginLeafOccurrenceInput {
    requireAtlas(stage === 'card' || plan, 'location-map-plan-required');
    const sessionId = `${sessionOf(original)}:location-${stage}`;
    return {
      occurrenceKey: `${sessionId}:leaf`,
      sessionId,
      origin: ATLAS_ACTION_KIND,
      toolId: stage === 'card' ? LOCATION_CARD : LOCATION_MAP,
      manifestRevision: stage === 'card' ? LOCATION_CARD_MANIFEST : LOCATION_MAP_MANIFEST,
      params: nativeSourceJson({ original: original.action, stage, ...(plan ? { plan } : {}) }),
    };
  }
  function locationStored(
    tx: BetterSqliteTransactionContext,
    original: Original,
    stage: 'card' | 'map',
  ) {
    return tx.getSync<Occurrence & { tool_id: string; origin: string; session_id: string }>(
      'SELECT occurrence_key,tool_id,origin,session_id,status,params_hash,manifest_revision,authority_json,result_json,evidence_json,claim_json FROM closure_pi_occurrences WHERE occurrence_key=?',
      `${sessionOf(original)}:location-${stage}:leaf`,
    );
  }
  function locationBound(
    tx: BetterSqliteTransactionContext,
    original: Original,
    stage: 'card' | 'map',
    plan?: LocationMapPlan,
  ) {
    requireAtlas(
      nativeSourceHash(readOriginal(tx, original.entryId).action) ===
        nativeSourceHash(original.action),
      'location-original-changed',
    );
    const row = locationStored(tx, original, stage);
    if (!row) return undefined;
    const leaf = locationLeaf(original, stage, plan);
    requireAtlas(
      row.tool_id === leaf.toolId &&
        row.origin === leaf.origin &&
        row.session_id === leaf.sessionId &&
        row.params_hash === nativeSourceHash(leaf.params) &&
        row.manifest_revision === leaf.manifestRevision,
      'location-leaf-mismatch',
    );
    const authority = authorAuthoritySchema.parse(JSON.parse(row.authority_json));
    const evidence = JSON.parse(row.evidence_json ?? 'null');
    const originalOnly =
      row.status === 'failed-no-effect' &&
      evidence?.kind === 'native-atlas-location-no-effect' &&
      evidence.basis === 'never-dispatched' &&
      nativeSourceHash(authority) === nativeSourceHash(original.authority);
    requireAtlas(
      authority.actor === actor &&
        authority.projectPath === projectPath &&
        authority.revisions[ATLAS_ACTION_KIND] === nativeSourceHash(original.action) &&
        (originalOnly ||
          nativeSourceHash(authority.permissions) === nativeSourceHash([`tool:${leaf.toolId}`])),
      'location-leaf-authority-mismatch',
    );
    // Historical outcomes retain the authority captured by native admission.
    // A later cancellation/revocation does not erase an already observed effect.
    // Fresh effects adjudicate their exact leaf decision again below.
    if (row.status === 'failed-no-effect')
      requireAtlas(
        evidence?.kind === 'native-atlas-location-no-effect' &&
          evidence.actionHash === nativeSourceHash(original.action) &&
          evidence.occurrenceKey === leaf.occurrenceKey &&
          evidence.resultHash === nativeSourceHash(JSON.parse(row.result_json ?? 'null')),
        'location-no-effect-mismatch',
      );
    return row;
  }
  function requireLocationDecision(
    tx: BetterSqliteTransactionContext,
    original: Original,
    stage: 'card' | 'map',
    plan?: LocationMapPlan,
  ) {
    const leaf = locationLeaf(original, stage, plan);
    const verdict = runtime.authority.adjudicateInTx(
      tx,
      'session',
      leaf.sessionId,
      runtime.authority.checkForLeaf({
        actor,
        expectedProjectPath: projectPath,
        toolId: leaf.toolId,
        manifestRevision: leaf.manifestRevision,
        payloadHash: nativeSourceHash(leaf.params),
      }),
    );
    requireAtlas(verdict.ok, 'location-native-decision-refused');
  }
  function cardAttempt(original: Original) {
    return {
      kind: 'native-atlas-location-card-attempt',
      version: 1,
      actionHash: nativeSourceHash(original.action),
      occurrenceKey: locationLeaf(original, 'card').occurrenceKey,
      planHash: nativeSourceHash(locationEvent(original).card),
    };
  }
  function parseCardReceipt(
    tx: BetterSqliteTransactionContext,
    root: Original,
    confirmedOnly = true,
  ): LocationCardReceipt | undefined {
    const row = locationBound(tx, root, 'card');
    if (!row || (confirmedOnly && row.status !== 'confirmed')) return undefined;
    const evidence = JSON.parse(row.evidence_json ?? 'null');
    if (evidence?.kind !== 'native-atlas-location-card-observed') return undefined;
    const result = locationCardReceiptSchema.parse(JSON.parse(row.result_json ?? 'null'));
    const { receiptId, ...body } = result,
      event = locationEvent(root);
    requireAtlas(
      event.card &&
        result.correlationId === event.correlationId &&
        result.actionHash === nativeSourceHash(root.action) &&
        result.occurrenceKey === locationLeaf(root, 'card').occurrenceKey &&
        receiptId === `location-card:${root.entryId}:${nativeSourceHash(body)}` &&
        result.afterCardsHash === nativeSourceHash(event.card.after) &&
        nativeSourceHash(result.beforeSource) === nativeSourceHash(root.action.packet.source) &&
        nativeSourceHash(result.afterSource) !== nativeSourceHash(result.beforeSource) &&
        evidence.actionHash === result.actionHash &&
        evidence.occurrenceKey === result.occurrenceKey &&
        evidence.attemptHash === nativeSourceHash(cardAttempt(root)) &&
        evidence.receiptHash === nativeSourceHash(result),
      'location-card-receipt-mismatch',
    );
    const document = result.mutation.targets.find((target) => target.kind === 'project-document');
    const field = result.mutation.targets.find(
      (target) => target.kind === 'creative-field' && target.field === 'asset_cards',
    );
    requireAtlas(
      document?.kind === 'project-document' &&
        field?.kind === 'creative-field' &&
        nativeSourceHash(document.before) === nativeSourceHash(result.beforeSource) &&
        nativeSourceHash(document.after) === nativeSourceHash(result.afterSource) &&
        field.after.fieldVersion === field.before.fieldVersion + 1,
      'location-card-source-transition-mismatch',
    );
    for (const ref of result.sourceObservations)
      requireAtlas(
        ref.work.namespace === 'project' &&
          ref.work.registryId === projectId &&
          ref.work.workId === workId,
        'location-card-observation-work-mismatch',
      );
    requireAtlas(
      result.sourceObservations.some(
        (ref) => ref.domain === 'creative-field' && ref.sourceId === 'asset_cards',
      ) &&
        result.sourceObservations.some(
          (ref) => ref.domain === 'project-document' && ref.sourceId === 'project.yaml',
        ),
      'location-card-observations-required',
    );
    return result;
  }
  function locationTargetId(request: AtlasLocationMapRequest) {
    return request.kind === 'merge' ? request.survivorId : request.locationId;
  }
  function assetObservation() {
    const observed = observeSourceLive(projectPath, {
      work: { namespace: 'project', registryId: projectId, workId },
      domain: 'creative-field',
      sourceId: 'asset_cards',
    });
    requireAtlas(observed.ok, 'location-card-source-unavailable');
    return observed.observation.ref;
  }
  function locationMapPlan(
    tx: BetterSqliteTransactionContext,
    original: Original,
    choice: AtlasBindingChoice,
  ): LocationMapPlan {
    const event = locationEvent(original),
      root = locationCardRoot(tx, original),
      card = parseCardReceipt(tx, root);
    requireAtlas(card && event.mapRequest, 'location-confirmed-card-required');
    const expectedRef =
      event.continuationRef ??
      card.sourceObservations.find(
        (ref) => ref.domain === 'creative-field' && ref.sourceId === 'asset_cards',
      );
    const target = parseAtlasBindingTarget(choice.ref);
    requireAtlas(
      choice.kind === 'location' &&
        choice.id === locationTargetId(event.mapRequest) &&
        target?.kind === 'location' &&
        target.id === choice.id &&
        nativeSourceHash(target.source) === nativeSourceHash(expectedRef),
      'location-map-target-mismatch',
    );
    const prepared = projectAtlasLocationMap(
      decode(event.atlasRaw, projectId),
      workId,
      {
        operationId: original.action.packet.operationId,
        actorId: actor,
        baseRevision: event.atlas.revision,
      },
      event.mapRequest,
      [choice],
    );
    requireAtlas(prepared.status === 'ready', 'location-map-scope-conflict');
    const planned = project(decode(event.atlasRaw, projectId), {
      kind: 'edit',
      command: prepared.command,
    });
    return {
      request: { kind: 'edit', command: prepared.command },
      choice,
      cardReceiptId: card.receiptId,
      source: event.request.kind === 'resume' ? original.action.packet.source : card.afterSource,
      nextSha256: hashRaw(serializeAtlasDocument(planned.workspace)),
      plannedReceipt: planned.receipt,
    };
  }
  function qualifyLocationStage(
    tx: BetterSqliteTransactionContext,
    original: Original,
    stage: 'card' | 'map',
    signal?: AbortSignal,
    plan?: LocationMapPlan,
  ) {
    assertCurrent();
    signal?.throwIfAborted();
    requireAtlas(isProjectLockHeld(projectPath), 'location-lock-required');
    requireAtlas(
      nativeSourceHash(readOriginal(tx, original.entryId).action) ===
        nativeSourceHash(original.action),
      'location-original-changed',
    );
    if (stage === 'card') {
      checkSource(original.action);
      qualifyLocationInput(tx, original.action);
    } else {
      requireAtlas(plan, 'location-map-plan-required');
      // Read the actual confirmed receipt BEFORE asking for a fresh source.
      requireAtlas(
        nativeSourceHash(locationMapPlan(tx, original, plan.choice)) === nativeSourceHash(plan),
        'location-map-plan-changed',
      );
      requireAtlas(
        nativeSourceHash(registered().source) === nativeSourceHash(plan.source),
        'location-post-card-source-changed',
      );
      requireAtlas(
        nativeSourceHash(assetObservation()) ===
          nativeSourceHash(parseAtlasBindingTarget(plan.choice.ref)?.source),
        'location-map-member-source-changed',
      );
    }
    const event = locationEvent(original);
    requireAtlas(locationAtlasRaw() === event.atlasRaw, 'location-map-base-changed');
  }
  function canonicalLocationCardDocument() {
    const read = readNativeChapterProjectDocumentWithSha(projectPath);
    const validated = requireProjectDocumentLenient(read.doc, 'canonicalLocationCardDocument');
    // onFieldEdited normalizes the whole document. Refuse before effect if that
    // would discard/normalize unrelated data, including unknown legacy aliases.
    requireAtlas(
      nativeSourceHash(validated) === nativeSourceHash(read.doc),
      'location-project-normalization-required',
    );
    return {
      read,
      cards: assetCardsSchema.parse(read.doc.asset_cards ?? []),
      metadata: validated.field_metadata?.asset_cards,
      narrativeDomainVersion: validated.narrative_domain?.version,
    };
  }
  function currentCanonicalCards() {
    const current = canonicalLocationCardDocument();
    requireAtlas(!current.metadata?.locked, 'location-field-locked');
    return current;
  }
  function restoredCard(
    tx: BetterSqliteTransactionContext,
    request: Extract<AtlasLocationLifecycleRequest, { kind: 'restore' }>,
  ) {
    const deleted = findOriginal(tx, request.deleteOperationId);
    requireAtlas(deleted, 'location-delete-original-required');
    const event = locationEvent(deleted),
      receipt = parseCardReceipt(tx, deleted);
    requireAtlas(
      event.request.kind === 'delete' &&
        event.card &&
        receipt?.receiptId === request.deleteReceiptId,
      'location-delete-receipt-required',
    );
    const deletedId = event.request.locationId;
    const card = event.card.before.find((card) => card.id === deletedId);
    requireAtlas(
      card?.type === 'location' && !event.card.after.some((value) => value.id === card.id),
      'location-deleted-preimage-required',
    );
    return card;
  }
  function requestMap(
    request: Exclude<AtlasLocationLifecycleRequest, { kind: 'resume' }>,
    restoredId?: string,
  ): AtlasLocationMapRequest | null {
    if (request.kind === 'create-bind')
      return {
        kind: 'bind',
        objectId: request.objectId,
        locationId: request.card.id,
        bindingId: request.bindingId,
        relationKind: request.relationKind,
      };
    if (request.kind === 'merge')
      return { kind: 'merge', oldId: request.oldId, survivorId: request.survivorId };
    if (request.kind === 'restore') {
      requireAtlas(restoredId, 'location-restored-id-required');
      return { kind: 'requalify', locationId: restoredId };
    }
    return null;
  }
  function qualifyLocationInput(tx: BetterSqliteTransactionContext, action: Action) {
    const event = action.event;
    requireAtlas(
      event.kind === 'location-lifecycle' && isProjectLockHeld(projectPath),
      'location-original-lock-required',
    );
    requireAtlas(
      event.request.operationId === action.packet.operationId &&
        event.request.baseRevision === event.atlas.revision &&
        nativeSourceHash(event.request.source) === nativeSourceHash(action.packet.source) &&
        nativeSourceHash(preimage(event.atlasRaw, decode(event.atlasRaw, projectId))) ===
          nativeSourceHash(event.atlas) &&
        locationAtlasRaw() === event.atlasRaw,
      'location-original-basis-mismatch',
    );
    if (event.request.kind === 'resume') {
      const previous = findOriginal(tx, event.request.previousOperationId);
      requireAtlas(
        previous && event.card === null && event.continuationRef,
        'location-resume-original-required',
      );
      const root = locationCardRoot(tx, previous),
        card = parseCardReceipt(tx, root),
        prior = locationEvent(previous);
      requireAtlas(
        root.entryId === event.cardRootEntryId &&
          event.correlationId === prior.correlationId &&
          card?.receiptId === event.request.cardReceiptId &&
          nativeSourceHash(event.mapRequest) === nativeSourceHash(prior.mapRequest) &&
          event.mapRequest &&
          nativeSourceHash(assetObservation()) === nativeSourceHash(event.continuationRef),
        'location-resume-receipt-mismatch',
      );
      const row = locationStored(tx, previous, 'map');
      requireAtlas(
        !row || row.status === 'failed-no-effect',
        'location-resume-map-unresolved-or-completed',
      );
      requireAtlas(
        !row?.result_json || JSON.parse(row.result_json)?.receipt?.status !== 'no-op',
        'location-resume-already-completed',
      );
      const cards = assetCardsSchema.parse(
        readNativeChapterProjectDocumentWithSha(projectPath).doc.asset_cards ?? [],
      );
      requireAtlas(
        cards.some(
          (card) =>
            card.type === 'location' &&
            card.status !== 'deprecated' &&
            card.id === locationTargetId(event.mapRequest!),
        ),
        'location-resume-card-unavailable',
      );
      if (event.mapRequest.kind === 'merge') {
        const oldId = event.mapRequest.oldId;
        requireAtlas(!cards.some((card) => card.id === oldId), 'location-merge-old-id-reused');
      }
    } else {
      requireAtlas(
        event.cardRootEntryId === null &&
          event.card &&
          event.correlationId === action.packet.operationId &&
          event.continuationRef === null,
        'location-card-plan-required',
      );
      const { cards } = currentCanonicalCards();
      const restored =
        event.request.kind === 'restore' ? restoredCard(tx, event.request) : undefined;
      const expected = projectAtlasLocationCards(cards, event.request, restored);
      requireAtlas(
        nativeSourceHash(event.card) === nativeSourceHash(expected) &&
          nativeSourceHash(event.mapRequest) ===
            nativeSourceHash(requestMap(event.request, restored?.id)),
        'location-card-plan-mismatch',
      );
      if (event.mapRequest?.kind === 'bind') {
        const object = ownValue(
          decode(event.atlasRaw, projectId).objects,
          event.mapRequest.objectId,
        );
        requireAtlas(
          object &&
            (!object.locationId || object.locationId === event.mapRequest.locationId) &&
            !ownValue(decode(event.atlasRaw, projectId).bindings, event.mapRequest.bindingId),
          'location-bind-base-conflict',
        );
      }
      const prior = tx.getSync<{ id: number }>(
        `SELECT e.id FROM entries e JOIN closure_pi_occurrences o
        ON o.occurrence_key=('atlas:'||json_extract(e.record,'$.conversationId')||':'||json_extract(e.record,'$.data.packet.operationId')||':location-card:leaf')
        WHERE json_extract(e.record,'$.kind')=? AND json_extract(e.record,'$.data.packet.registryId')=?
        AND json_extract(e.record,'$.data.packet.workId')=? AND json_extract(e.record,'$.data.packet.projectPath')=?
        AND json_extract(e.record,'$.data.event.kind')='location-lifecycle' AND json_extract(e.record,'$.data.event.cardRootEntryId') IS NULL
        AND json_extract(e.record,'$.data.packet.operationId')<>? AND o.status NOT IN ('confirmed','failed-no-effect')
        AND EXISTS (SELECT 1 FROM json_each(e.record,'$.data.event.card.cardIds') ids
          JOIN json_each(?) wanted ON wanted.value=ids.value) LIMIT 1`,
        ATLAS_ACTION_KIND,
        projectId,
        workId,
        projectPath,
        action.packet.operationId,
        JSON.stringify(expected.cardIds),
      );
      if (prior) {
        locationBound(tx, readOriginal(tx, prior.id), 'card');
        fail('location-prior-card-unknown');
      }
    }
  }
  async function beginLocation(
    original: Original,
    stage: 'card' | 'map',
    signal: AbortSignal,
    plan?: LocationMapPlan,
  ) {
    const leaf = locationLeaf(original, stage, plan),
      guard = (tx: BetterSqliteTransactionContext) =>
        qualifyLocationStage(tx, original, stage, signal, plan);
    await runtime.authority.registerToolManifestQueued(
      { toolId: leaf.toolId, revision: leaf.manifestRevision, requiresConfirmation: true },
      guard,
    );
    await runtime.authority.issueTurnAuthorityQueued(
      {
        scope: 'session',
        scopeId: leaf.sessionId,
        actor,
        projectPath,
        role: 'atlas',
        permissions: [`tool:${leaf.toolId}`],
        revisions: { [ATLAS_ACTION_KIND]: nativeSourceHash(original.action) },
      },
      guard,
    );
    await runtime.adapter.transactionSyncQueued(guard);
    requireAtlas(!derivingLocationDecision, 'location-decision-already-armed');
    derivingLocationDecision = guard;
    try {
      // Explicit captured HUMAN AUTHOR input only; this lane is never called by
      // executeAgentChange and cannot approve ordinary live/model field tools.
      runtime.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: leaf.sessionId,
        toolId: leaf.toolId,
        payloadHash: nativeSourceHash(leaf.params),
        actor,
        decision: 'approved',
      });
    } finally {
      derivingLocationDecision = undefined;
    }
    if (stage === 'map') {
      requireAtlas(plan, 'location-map-plan-required');
      const preparedPlan = plan;
      const begun = await runtime.adapter.transactionSyncQueued((tx) => {
        guard(tx);
        try {
          const result = runtime.services.beginLeafOccurrence(leaf, tx);
          requireAtlas(result.status === 'started', 'location-map-new-leaf-required');
        } catch (error) {
          // Keep the queued native helper's committed refusal boundary semantics.
          if (error instanceof LeafAuthorityRefusedError) return { error };
          throw error;
        }
        const row = locationBound(tx, original, 'map', preparedPlan);
        requireAtlas(
          row?.status === 'prepared' &&
            row.evidence_json === null &&
            row.result_json === null &&
            row.claim_json === null,
          'location-map-initial-plan-required',
        );
        // The first committed occurrence already contains its exact operands.
        // No file effect is possible before the separate mandatory attempt marker.
        tx.runSync(
          'UPDATE closure_pi_occurrences SET evidence_json=?,result_json=? WHERE occurrence_key=? AND status=?',
          JSON.stringify({
            kind: 'native-atlas-location-map-prepared',
            version: 1,
            plan: preparedPlan,
          }),
          JSON.stringify({ status: 'pending_external' }),
          leaf.occurrenceKey,
          'prepared',
        );
        return { error: undefined };
      });
      if (begun.error) throw begun.error;
    } else await runtime.services.beginLeafOccurrenceQueued(leaf, guard);
    await runtime.services.markLeafDispatchingQueued(leaf, guard);
    return leaf;
  }
  async function locationNoEffect(
    original: Original,
    stage: 'card' | 'map',
    reason: string,
    plan?: LocationMapPlan,
    delivery?: RepositoryDelivery,
  ) {
    const leaf = locationLeaf(original, stage, plan),
      result = delivery ?? { reason };
    await runtime.adapter.transactionSyncQueued((tx) => {
      runtime.owner.guard(tx);
      requireAtlas(isProjectLockHeld(projectPath), 'location-lock-required');
      const row = locationBound(tx, original, stage, plan);
      if (row?.status === 'failed-no-effect') return;
      requireAtlas(
        !row || ['prepared', 'dispatching', 'failed-no-effect'].includes(row.status),
        'location-no-effect-status',
      );
      const prior = JSON.parse(row?.evidence_json ?? 'null');
      requireAtlas(
        !prior ||
          prior.kind === 'native-atlas-location-map-prepared' ||
          prior.kind === 'native-atlas-location-no-effect',
        'location-attempt-cannot-clear',
      );
      const evidence = {
        kind: 'native-atlas-location-no-effect',
        version: 1,
        actionHash: nativeSourceHash(original.action),
        occurrenceKey: leaf.occurrenceKey,
        basis: row ? 'not-attempted' : 'never-dispatched',
        resultHash: nativeSourceHash(result),
        ...(plan ? { plan } : {}),
      };
      if (!row)
        tx.runSync(
          `INSERT INTO closure_pi_occurrences
        (occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,prepared_at_ms,settled_at_ms,authority_json,result_json,evidence_json)
        VALUES (?,?,?,?,?,?,'failed-no-effect',?,?,?,?,?)`,
          leaf.occurrenceKey,
          leaf.toolId,
          leaf.origin,
          leaf.sessionId,
          nativeSourceHash(leaf.params),
          leaf.manifestRevision,
          Date.now(),
          Date.now(),
          JSON.stringify(original.authority),
          JSON.stringify(result),
          JSON.stringify(evidence),
        );
      else
        runtime.services.settleLeafOccurrence(
          leaf.occurrenceKey,
          {
            status: 'failed-no-effect',
            result: nativeSourceJson(result),
            evidence: nativeSourceJson(evidence),
          },
          tx,
        );
    });
  }
  async function applyLocationCard(original: Original, signal: AbortSignal) {
    const event = locationEvent(original);
    requireAtlas(event.card, 'location-card-plan-required');
    const leaf = await beginLocation(original, 'card', signal);
    await runtime.services.recordLeafProgressQueued({
      occurrenceKey: leaf.occurrenceKey,
      paramsHash: nativeSourceHash(leaf.params),
      manifestRevision: leaf.manifestRevision,
      evidence: nativeSourceJson(cardAttempt(original)),
      result: nativeSourceJson({
        status: 'unknown',
        reason: 'Card effect admitted, outcome not observed.',
      }),
    });
    await runtime.adapter.transactionSyncQueued((tx) => {
      qualifyLocationStage(tx, original, 'card', signal);
      requireLocationDecision(tx, original, 'card');
    });
    // Preserve native admission, then recheck its actual committed outcome below.
    runtime.adapter.transactionSync((tx) => {
      qualifyLocationStage(tx, original, 'card', signal);
      requireLocationDecision(tx, original, 'card');
      const row = locationBound(tx, original, 'card');
      requireAtlas(
        row?.status === 'dispatching' &&
          nativeSourceHash(JSON.parse(row.evidence_json ?? 'null')) ===
            nativeSourceHash(cardAttempt(original)),
        'location-card-attempt-required',
      );
    });
    // The adapter's beforeCommit hooks run after the callback above. Read the
    // actual post-commit authority/decision and full original/source/lock basis
    // without opening another write transaction or application commit-hook gap.
    // No await from this fresh guard through canonical effect and observation.
    withNativeReadonlySnapshot(projectPath, (tx) => {
      qualifyLocationStage(tx, original, 'card', signal);
      requireLocationDecision(tx, original, 'card');
      const row = locationBound(tx, original, 'card');
      requireAtlas(
        row?.status === 'dispatching' &&
          nativeSourceHash(JSON.parse(row.evidence_json ?? 'null')) ===
            nativeSourceHash(cardAttempt(original)),
        'location-card-attempt-required',
      );
    });
    const before = readNativeChapterProjectDocumentWithSha(projectPath);
    requireAtlas(
      nativeSourceHash(before.source) === nativeSourceHash(original.action.packet.source),
      'location-card-final-source-changed',
    );
    const sync = onFieldEdited(projectPath, 'asset_cards', event.card.after, {
      source: 'user',
      reason: `Atlas location ${event.correlationId}`,
      ...(event.card.replacement
        ? { replaceAssetCardIds: [event.card.replacement.locationId] }
        : {}),
    });
    const after = readNativeChapterProjectDocumentWithSha(projectPath);
    requireAtlas(
      !sync.quarantined &&
        nativeSourceHash(after.doc.asset_cards) === nativeSourceHash(event.card.after),
      'location-card-postimage-unproved',
    );
    const outside = (doc: Record<string, unknown>) => {
      const value = { ...doc, meta: { ...(doc.meta as Record<string, unknown>) } };
      delete (value as Record<string, unknown>).asset_cards;
      delete (value as Record<string, unknown>).field_metadata;
      delete value.meta.version;
      delete value.meta.updated_at;
      return value;
    };
    requireAtlas(
      nativeSourceHash(outside(before.doc)) === nativeSourceHash(outside(after.doc)),
      'location-card-unrelated-data-changed',
    );
    const mutation = nativeChapterCreativeMutations('asset_cards', before.doc, after.doc, {
      before,
      after,
    });
    const sourceObservations = [
      {
        work: { namespace: 'project' as const, registryId: projectId, workId },
        domain: 'creative-field' as const,
        sourceId: 'asset_cards',
      },
      {
        work: { namespace: 'project' as const, registryId: projectId, workId },
        domain: 'project-document' as const,
        sourceId: 'project.yaml',
      },
    ].map((identity) => {
      const observed = observeSourceLive(projectPath, identity);
      requireAtlas(observed.ok, 'location-card-post-observation-unavailable');
      reportSourceObservation({ ...observed.observation, channel: 'tool-write' });
      return observed.observation.ref;
    });
    const body = cardReceiptBodySchema.parse({
      correlationId: event.correlationId,
      actionHash: nativeSourceHash(original.action),
      occurrenceKey: leaf.occurrenceKey,
      beforeSource: before.source,
      afterSource: after.source,
      afterCardsHash: nativeSourceHash(after.doc.asset_cards),
      mutation,
      syncEvent: sync.syncEvent,
      sourceObservations,
    });
    const result = {
      ...body,
      receiptId: `location-card:${original.entryId}:${nativeSourceHash(body)}`,
    };
    // Retain actual writer/source evidence before any fresh proposal/source read.
    // A crash before this commit is UNKNOWN, even if today's card looks equal.
    runtime.adapter.transactionSync((tx) => {
      runtime.owner.guard(tx);
      const row = locationBound(tx, original, 'card');
      requireAtlas(
        row?.status === 'dispatching' &&
          nativeSourceHash(JSON.parse(row.evidence_json ?? 'null')) ===
            nativeSourceHash(cardAttempt(original)),
        'location-card-attempt-changed',
      );
      tx.runSync(
        'UPDATE closure_pi_occurrences SET result_json=?,evidence_json=? WHERE occurrence_key=?',
        JSON.stringify(result),
        JSON.stringify({
          kind: 'native-atlas-location-card-observed',
          version: 1,
          actionHash: body.actionHash,
          occurrenceKey: leaf.occurrenceKey,
          attemptHash: nativeSourceHash(cardAttempt(original)),
          receiptHash: nativeSourceHash(result),
        }),
        leaf.occurrenceKey,
      );
    });
    await confirmLocationCard(original);
  }
  async function confirmLocationCard(root: Original) {
    await runtime.adapter.transactionSyncQueued((tx) => {
      runtime.owner.guard(tx);
      const receipt = parseCardReceipt(tx, root, false),
        row = locationBound(tx, root, 'card');
      requireAtlas(
        receipt && row && ['dispatching', 'unknown', 'confirmed'].includes(row.status),
        'location-card-observed-receipt-required',
      );
      if (row.status === 'confirmed') return;
      runtime.services.settleLeafOccurrence(
        receipt.occurrenceKey,
        {
          status: 'confirmed',
          result: nativeSourceJson(receipt),
          evidence: nativeSourceJson(JSON.parse(row.evidence_json!)),
        },
        tx,
      );
    });
  }
  function retainedMapPlan(tx: BetterSqliteTransactionContext, original: Original) {
    const row = locationStored(tx, original, 'map');
    const evidence = JSON.parse(row?.evidence_json ?? 'null');
    if (!evidence?.plan) return undefined;
    const plan = locationMapPlanSchema.parse(evidence.plan);
    requireAtlas(
      nativeSourceHash(locationMapPlan(tx, original, plan.choice)) === nativeSourceHash(plan),
      'location-retained-map-plan-mismatch',
    );
    locationBound(tx, original, 'map', plan);
    return plan;
  }
  async function replaceLocationMap(
    id: string,
    expectedRaw: string | null,
    nextRaw: string,
    beforeReplace: () => Promise<void>,
  ) {
    const active = locationReplacement;
    requireAtlas(
      active && id === projectId && isProjectLockHeld(projectPath),
      'location-map-unarmed',
    );
    const { original, plan, signal } = active,
      event = locationEvent(original),
      leaf = locationLeaf(original, 'map', plan);
    requireAtlas(
      expectedRaw === event.atlasRaw &&
        nextRaw === active.nextRaw &&
        hashRaw(nextRaw) === plan.nextSha256,
      'location-map-payload-mismatch',
    );
    await runtime.adapter.transactionSyncQueued((tx) => {
      qualifyLocationStage(tx, original, 'map', signal, plan);
      requireLocationDecision(tx, original, 'map', plan);
    });
    if ((await storageHost.storage.readRaw(projectId)) !== expectedRaw) return false;
    await beforeReplace();
    const attempt = {
      kind: 'native-atlas-location-map-attempt',
      version: 1,
      actionHash: nativeSourceHash(original.action),
      occurrenceKey: leaf.occurrenceKey,
      plan,
    };
    await runtime.services.recordLeafProgressQueued({
      occurrenceKey: leaf.occurrenceKey,
      paramsHash: nativeSourceHash(leaf.params),
      manifestRevision: leaf.manifestRevision,
      evidence: nativeSourceJson(attempt),
      result: nativeSourceJson({
        status: 'unknown',
        reason: 'Atlas replacement admitted; installed outcome unconfirmed.',
      }),
    });
    runtime.adapter.transactionSync((tx) => {
      qualifyLocationStage(tx, original, 'map', signal, plan);
      requireLocationDecision(tx, original, 'map', plan);
      const row = locationBound(tx, original, 'map', plan);
      requireAtlas(
        row?.status === 'dispatching' &&
          nativeSourceHash(JSON.parse(row.evidence_json ?? 'null')) === nativeSourceHash(attempt),
        'location-map-attempt-required',
      );
    });
    // A commit hook/late cancellation may have changed the external source.
    // Recheck after that physical commit, directly before synchronous replace.
    assertCurrent();
    signal.throwIfAborted();
    requireAtlas(
      nativeSourceHash(registered().source) === nativeSourceHash(plan.source) &&
        locationAtlasRaw() === expectedRaw,
      'location-map-final-source-changed',
    );
    const target = path.join(projectPath, 'maps', 'atlas.json');
    assertSafePath(target);
    assertWithinProject(projectPath, target);
    mkdirSync(path.dirname(target), { recursive: true });
    active.attempted = true;
    try {
      atomicWriteFileSync(target, nextRaw, 'utf8');
      requireAtlas(locationAtlasRaw() === nextRaw, 'location-map-install-unproved');
      active.installed = true;
      return true;
    } catch (error) {
      throw new AtlasInstallationUnknownError(errorText(error));
    }
  }
  async function confirmLocationMap(
    original: Original,
    plan: LocationMapPlan,
    delivery: RepositoryDelivery,
  ) {
    const leaf = locationLeaf(original, 'map', plan);
    await runtime.adapter.transactionSyncQueued((tx) => {
      runtime.owner.guard(tx);
      const row = locationBound(tx, original, 'map', plan);
      requireAtlas(
        row && ['dispatching', 'unknown', 'confirmed'].includes(row.status),
        'location-map-occurrence-required',
      );
      requireAtlas(
        nativeSourceHash(delivery.receipt) === nativeSourceHash(plan.plannedReceipt),
        'location-map-receipt-mismatch',
      );
      runtime.services.settleLeafOccurrence(
        leaf.occurrenceKey,
        {
          status: 'confirmed',
          result: nativeSourceJson(delivery),
          evidence: nativeSourceJson({
            kind: 'native-atlas-location-map-snapshot',
            version: 1,
            actionHash: nativeSourceHash(original.action),
            occurrenceKey: leaf.occurrenceKey,
            plan,
          }),
        },
        tx,
      );
    });
  }
  function readLocationDelivery(
    tx: BetterSqliteTransactionContext,
    original: Original,
    workspace: AtlasWorkspace,
  ): AtlasLocationLifecycleDelivery {
    const event = locationEvent(original),
      root = locationCardRoot(tx, original),
      card = parseCardReceipt(tx, root);
    const base = {
      operationId: original.action.packet.operationId,
      correlationId: event.correlationId,
      card: card ?? null,
      map: null,
    };
    if (!card) {
      const row = locationBound(tx, root, 'card');
      return {
        ...base,
        status: !row || row.status === 'failed-no-effect' ? 'failed-no-effect' : 'unknown',
        reason:
          row?.result_json ?? 'No card dispatch was recorded; no card/map replay is permitted.',
      };
    }
    if (!event.mapRequest) return { ...base, status: 'settled' };
    const row = locationStored(tx, original, 'map'),
      plan = retainedMapPlan(tx, original);
    if (row && !plan)
      return {
        ...base,
        status: 'unknown',
        reason: 'Card confirmed; map stage has no retained exact operand proof.',
      };
    if (!row || row.status === 'failed-no-effect') {
      const delivery = row?.result_json
        ? (JSON.parse(row.result_json) as RepositoryDelivery)
        : undefined;
      if (plan && delivery?.receipt?.status === 'no-op')
        return { ...base, status: 'settled', map: delivery };
      return {
        ...base,
        status: 'pending_external',
        reason:
          row?.result_json ??
          'Card confirmed; the selected map stage has not completed. Explicit author resume is required.',
      };
    }
    if (row.status !== 'confirmed' || !plan)
      return {
        ...base,
        status: 'unknown',
        reason: 'Card confirmed; map stage is unresolved. Reconcile before resume.',
      };
    locationBound(tx, original, 'map', plan);
    const delivery = JSON.parse(row.result_json ?? 'null') as RepositoryDelivery,
      evidence = JSON.parse(row.evidence_json ?? 'null');
    const stored = ownValue(workspace.receipts, original.action.packet.operationId);
    requireAtlas(
      evidence?.kind === 'native-atlas-location-map-snapshot' &&
        evidence.actionHash === nativeSourceHash(original.action) &&
        evidence.occurrenceKey === locationLeaf(original, 'map', plan).occurrenceKey &&
        delivery?.receipt &&
        nativeSourceHash(delivery.receipt) === nativeSourceHash(plan.plannedReceipt) &&
        stored &&
        nativeSourceHash(stored.receipt) === nativeSourceHash(delivery.receipt),
      'location-map-retained-receipt-mismatch',
    );
    return { ...base, status: 'settled', map: delivery };
  }
  /** Common new-write admission. A compound purpose is never projected onto the
   * command-only :leaf. Its actual original/card/map receipts decide whether an
   * effect is unknown; known pending external work does not claim an unknown
   * commit and retains its immutable map base for a later explicit author input. */
  function requireKnownAtlasWriteOutcomes(
    tx: BetterSqliteTransactionContext,
    workspace: AtlasWorkspace,
    signal: AbortSignal,
  ) {
    const deadline = Date.now() + 30_000;
    signal.throwIfAborted();
    const uncertain = tx.getSync<{ id: number }>(
      `SELECT e.id FROM entries e LEFT JOIN closure_pi_occurrences o
      ON o.occurrence_key=('atlas:'||json_extract(e.record,'$.conversationId')||':'||json_extract(e.record,'$.data.packet.operationId')||':leaf')
      WHERE json_extract(e.record,'$.kind')=? AND json_extract(e.record,'$.data.packet.registryId')=?
      AND json_extract(e.record,'$.data.packet.workId')=? AND json_extract(e.record,'$.data.packet.projectPath')=?
      AND json_extract(e.record,'$.data.event.kind')='command' AND (o.status IS NULL OR o.status NOT IN ('confirmed','failed-no-effect')) LIMIT 1`,
      ATLAS_ACTION_KIND,
      projectId,
      workId,
      projectPath,
    );
    requireAtlas(!uncertain, 'prior-native-outcome-unknown');
    const compounds = tx.allSync<{ id: number }>(
      `SELECT id FROM entries WHERE json_extract(record,'$.kind')=?
      AND json_extract(record,'$.data.packet.registryId')=? AND json_extract(record,'$.data.packet.workId')=?
      AND json_extract(record,'$.data.packet.projectPath')=? AND json_extract(record,'$.data.event.kind')='location-lifecycle'
      ORDER BY id LIMIT 30001`,
      ATLAS_ACTION_KIND,
      projectId,
      workId,
      projectPath,
    );
    requireAtlas(compounds.length <= 30_000, 'native-original-member-budget');
    requireAtlas(Date.now() <= deadline, 'native-original-read-deadline');
    for (const row of compounds) {
      signal.throwIfAborted();
      requireAtlas(Date.now() <= deadline, 'native-original-read-deadline');
      // No status-only confirmed shortcut or caller stage flag: each admitted
      // compound is read through its genuine native evidence/receipt selector.
      const outcome = readLocationDelivery(tx, readOriginal(tx, row.id), workspace);
      requireAtlas(outcome.status !== 'unknown', 'prior-native-outcome-unknown');
    }
  }
  async function reconcileLocationLifecycle(
    operationId: string,
  ): Promise<AtlasLocationLifecycleDelivery | { status: 'not-found' }> {
    requireAtlas(isId(operationId), 'operation-id-invalid');
    return lock(async () => {
      assertCurrent();
      const original = withNativeReadonlySnapshot(projectPath, (tx) =>
        findOriginal(tx, operationId),
      );
      if (!original) return { status: 'not-found' };
      const root = withNativeReadonlySnapshot(projectPath, (tx) => locationCardRoot(tx, original));
      const observed = withNativeReadonlySnapshot(projectPath, (tx) =>
        parseCardReceipt(tx, root, false),
      );
      registered();
      if (observed) await confirmLocationCard(root);
      else {
        const cardRow = withNativeReadonlySnapshot(projectPath, (tx) =>
          locationBound(tx, root, 'card'),
        );
        if (
          cardRow &&
          ['prepared', 'dispatching'].includes(cardRow.status) &&
          cardRow.evidence_json === null
        )
          await locationNoEffect(
            root,
            'card',
            'Cold recovery found no mandatory card attempt marker.',
          );
      }
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      const plan = withNativeReadonlySnapshot(projectPath, (tx) =>
        parseCardReceipt(tx, root) ? retainedMapPlan(tx, original) : undefined,
      );
      const row = withNativeReadonlySnapshot(projectPath, (tx) =>
        locationStored(tx, original, 'map'),
      );
      const evidence = JSON.parse(row?.evidence_json ?? 'null'),
        stored = ownValue(workspace.receipts, operationId);
      if (
        plan &&
        row &&
        ['prepared', 'dispatching'].includes(row.status) &&
        evidence?.kind === 'native-atlas-location-map-prepared'
      )
        await locationNoEffect(
          original,
          'map',
          'Cold recovery found no mandatory map attempt marker.',
          plan,
        );
      // Actual native attempt + exact installed Atlas receipt, never card equality.
      if (
        plan &&
        row &&
        ['dispatching', 'unknown'].includes(row.status) &&
        evidence?.kind === 'native-atlas-location-map-attempt' &&
        raw !== null &&
        hashRaw(raw) === plan.nextSha256 &&
        stored &&
        nativeSourceHash(stored.receipt) === nativeSourceHash(plan.plannedReceipt)
      )
        await confirmLocationMap(original, plan, {
          receipt: stored.receipt,
          warnings: [
            {
              code: 'native-reconciled',
              message: 'Confirmed from the exact installed Atlas snapshot.',
            },
          ],
        });
      return withNativeReadonlySnapshot(projectPath, (tx) =>
        readLocationDelivery(tx, original, workspace),
      );
    });
  }
  async function readLocationCardReadback(operationId: string): Promise<AtlasLocationCardReadback> {
    requireAtlas(isId(operationId), 'operation-id-invalid');
    return lock(async () => {
      let correlationId: string | undefined;
      let card: LocationCardReceipt | undefined;
      try {
        assertCurrent();
        const original = withNativeReadonlySnapshot(projectPath, (tx) =>
          findOriginal(tx, operationId),
        );
        if (!original) return { status: 'not-found', operationId };
        const event = locationEvent(original);
        correlationId = event.correlationId;
        card = withNativeReadonlySnapshot(projectPath, (tx) =>
          parseCardReceipt(tx, locationCardRoot(tx, original)),
        );
        if (!card)
          return {
            status: 'unconfirmed',
            operationId,
            correlationId: event.correlationId,
            outcome: withNativeReadonlySnapshot(projectPath, (tx) =>
              readLocationDelivery(tx, original, decode(locationAtlasRaw(), projectId)),
            ),
          };
        // The existing bounded reader never quarantines, migrates or bootstraps.
        // The document and source are from the same actual bytes. A read failure
        // does not retract the genuine card receipt or retry the field effect.
        const read = readNativeChapterProjectDocumentWithSha(projectPath);
        const current = registered();
        requireAtlas(
          current.workId === workId &&
            nativeSourceHash(current.source) === nativeSourceHash(read.source),
          'location-card-readback-source-changed',
        );
        requireAtlas(jsonDiagnostics(read.doc).length === 0, 'location-card-readback-not-json');
        assertCurrent();
        return {
          status:
            nativeSourceHash(read.source) === nativeSourceHash(card.afterSource)
              ? 'read'
              : 'changed',
          operationId,
          correlationId: event.correlationId,
          projectId,
          workId,
          card,
          source: read.source,
          document: cloneJson(read.doc),
        };
      } catch (error) {
        return {
          status: 'failed',
          operationId,
          ...(correlationId ? { correlationId } : {}),
          card: card ?? null,
          reason: errorText(error),
        };
      }
    });
  }
  function assertLocationCardProducerCurrent(signal: AbortSignal): void {
    requireAtlas(isProjectLockHeld(projectPath), 'location-lock-required');
    assertCurrent();
    signal.throwIfAborted();
    requireAtlas(registered().workId === workId, 'work-identity-changed');
    const workspace = decode(locationAtlasRaw(), projectId);
    withNativeReadonlySnapshot(projectPath, (tx) => {
      runtime.owner.guard(tx);
      requireKnownAtlasWriteOutcomes(tx, workspace, signal);
    });
  }
  const defaultUpgradedCardIdentityHash = nativeSourceHash({ aliases: [] });
  const defaultUpgradedCardAuthorProfileHash = nativeSourceHash({ domain: 'unspecified' });
  function requireUnchangedLocationMembers(
    cards: z.infer<typeof assetCardsSchema>,
    value: unknown,
    narrativeDomainVersion?: number,
  ): void {
    requireAtlas(Array.isArray(value) && value.length <= 30_000, 'location-member-budget');
    const next = assetCardsSchema.parse(value);
    requireAtlas(
      nativeSourceHash(next) === nativeSourceHash(value),
      'location-input-normalization-required',
    );
    const currentLocations = cards.filter((card) => card.type === 'location');
    const nextLocations = next.filter((card) => card.type === 'location');
    // When narrative_domain v1 upgrade ran before raw asset_cards admission,
    // migrateNarrativeDomainProject backfilled only default identity/authorProfile
    // on disk, and prepareAuthorDomainField preserves them verbatim on write.
    // Project only those exact defaults when omitted by a pre-upgrade caller;
    // any real mutation or omission of non-default metadata still fails closed.
    const projectedLocations =
      narrativeDomainVersion === 1 && currentLocations.length === nextLocations.length
        ? nextLocations.map((incoming, index) => {
            const current = currentLocations[index]!;
            if (current.id !== incoming.id) return incoming;
            let projected = incoming;
            if (
              incoming.identity === undefined &&
              current.identity !== undefined &&
              nativeSourceHash(current.identity) === defaultUpgradedCardIdentityHash
            ) {
              projected = { ...projected, identity: current.identity };
            }
            if (
              incoming.authorProfile === undefined &&
              current.authorProfile !== undefined &&
              nativeSourceHash(current.authorProfile) === defaultUpgradedCardAuthorProfileHash
            ) {
              projected = { ...projected, authorProfile: current.authorProfile };
            }
            return projected;
          })
        : nextLocations;
    requireAtlas(
      nativeSourceHash(currentLocations) === nativeSourceHash(projectedLocations),
      'location-native-author-required',
    );
  }
  /** Main-only raw asset_cards admission. Main must already own the project
   * FIFO and call the synchronous canonical effect with no await after this.
   * A location mutation needs the closed native author producer, not raw sync. */
  function assertLocationCardWriteAllowed(value: unknown, signal: AbortSignal): void {
    requireAtlas(!disposed, 'installation-disposed');
    activeOperations++;
    try {
      assertLocationCardProducerCurrent(signal);
      const { cards, narrativeDomainVersion } = currentCanonicalCards();
      requireUnchangedLocationMembers(cards, value, narrativeDomainVersion);
      assertCurrent();
      signal.throwIfAborted();
    } finally {
      activeOperations--;
      releaseIfIdle();
    }
  }
  /** Admission only, for Main's existing accepted-patch producer. The bounded
   * asset_cards projection mirrors localProjectRepository's actual skip/order
   * and set/merge/delete semantics; no patch is executed or approved here. */
  function assertLocationCardPatchAllowed(value: unknown, signal: AbortSignal): void {
    requireAtlas(!disposed, 'installation-disposed');
    activeOperations++;
    try {
      assertLocationCardProducerCurrent(signal);
      const patch = projectFieldPatchSchema.parse(value);
      const entries = patch.patches.filter((entry) => entry.field === 'asset_cards');
      requireAtlas(entries.length > 0 && entries.length <= 30_000, 'location-patch-member-budget');
      const { cards, metadata, narrativeDomainVersion } = canonicalLocationCardDocument();
      const deadline = Date.now() + 30_000;
      let next: unknown = cards,
        version = metadata?.version;
      for (const entry of entries) {
        signal.throwIfAborted();
        requireAtlas(Date.now() <= deadline, 'location-patch-deadline');
        if (metadata?.locked || (typeof version === 'number' && entry.fieldVersion < version))
          continue;
        if (entry.action === 'delete') next = undefined;
        else if (entry.action === 'merge' && Array.isArray(next) && Array.isArray(entry.data)) {
          requireAtlas(next.length + entry.data.length <= 30_000, 'location-member-budget');
          next = [...next, ...entry.data];
        } else if (
          entry.action === 'merge' &&
          typeof next === 'object' &&
          typeof entry.data === 'object'
        )
          next = { ...next, ...entry.data };
        else next = entry.data;
        version = entry.fieldVersion;
      }
      requireUnchangedLocationMembers(
        cards,
        next === undefined ? [] : next,
        narrativeDomainVersion,
      );
      assertCurrent();
      signal.throwIfAborted();
    } finally {
      activeOperations--;
      releaseIfIdle();
    }
  }
  async function executeLocationCardAuthor(
    value: AtlasLocationCardAuthorRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AtlasLocationLifecycleDelivery> {
    const input = atlasLocationCardAuthorRequestSchema.parse(value);
    requireAtlas(
      nativeSourceHash(input) === nativeSourceHash(value),
      'location-input-normalization-required',
    );
    const signal = AbortSignal.any([
      AbortSignal.timeout(30_000),
      ...(capture.signal ? [capture.signal] : []),
      ...(options.signal ? [options.signal] : []),
    ]);
    return lock(async () => {
      assertCurrent();
      // Read the actual original first. Replays use its retained source and exact
      // operands; today's card equality or a fresh read cannot supply authority.
      const retained = withNativeReadonlySnapshot(projectPath, (tx) =>
        findOriginal(tx, input.operationId),
      );
      if (retained) {
        requireAtlas(retained.action.event.kind === 'location-lifecycle', 'operation-id-conflict');
        const event = locationEvent(retained),
          request = event.request;
        requireAtlas(
          request.kind === 'replace-card' ||
            request.kind === 'create-card' ||
            request.kind === 'copy-card',
          'operation-id-conflict',
        );
        const { source, ...intent } = request;
        const originalInput = {
          ...intent,
          sourceRevision: nativeSourceHash({
            source,
            atlas: serializeAtlasDocument(decode(event.atlasRaw, projectId)),
          }),
        };
        requireAtlas(
          nativeSourceHash(input) === nativeSourceHash(originalInput),
          'operation-id-conflict',
        );
        return executeLocationLifecycle(request, { signal });
      }
      signal.throwIfAborted();
      const source = registered().source;
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      assertCurrent();
      signal.throwIfAborted();
      requireAtlas(
        nativeSourceHash(registered().source) === nativeSourceHash(source) &&
          locationAtlasRaw() === raw,
        'location-author-basis-changed',
      );
      const { sourceRevision, ...intent } = input;
      requireAtlas(
        input.baseRevision === workspace.revision &&
          sourceRevision === nativeSourceHash({ source, atlas: serializeAtlasDocument(workspace) }),
        'location-author-basis-changed',
      );
      return executeLocationLifecycle({ ...intent, source }, { signal });
    });
  }
  async function executeLocationLifecycle(
    value: AtlasLocationLifecycleRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AtlasLocationLifecycleDelivery> {
    const request = atlasLocationLifecycleRequestSchema.parse(value);
    requireAtlas(
      nativeSourceHash(request) === nativeSourceHash(value),
      'location-input-normalization-required',
    );
    const signal = AbortSignal.any([
      AbortSignal.timeout(30_000),
      ...(capture.signal ? [capture.signal] : []),
      ...(options.signal ? [options.signal] : []),
    ]);
    return lock(async () => {
      assertCurrent();
      // Historical native receipt lookup comes before a fresh source proposal.
      const previous = withNativeReadonlySnapshot(projectPath, (tx) =>
        findOriginal(tx, request.operationId),
      );
      if (previous) {
        requireAtlas(
          nativeSourceHash(locationEvent(previous).request) === nativeSourceHash(request),
          'operation-id-conflict',
        );
        withNativeReadonlySnapshot(projectPath, (tx) =>
          parseCardReceipt(tx, locationCardRoot(tx, previous)),
        );
        registered();
        return withNativeReadonlySnapshot(projectPath, (tx) =>
          readLocationDelivery(tx, previous, decode(locationAtlasRaw(), projectId)),
        );
      }
      signal.throwIfAborted();
      requireAtlas(
        nativeSourceHash(registered().source) === nativeSourceHash(request.source),
        'project-source-changed',
      );
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      requireAtlas(
        workspace.revision === request.baseRevision &&
          !ownValue(workspace.receipts, request.operationId),
        'location-map-base-changed',
      );
      const action = withNativeReadonlySnapshot(projectPath, (tx) => {
        let card: z.infer<typeof atlasLocationCardPlanSchema> | null = null,
          cardRootEntryId: number | null = null,
          correlationId = request.operationId,
          mapRequest: AtlasLocationMapRequest | null,
          continuationRef: z.infer<typeof sourceRefSchema> | null = null;
        if (request.kind === 'resume') {
          const prior = findOriginal(tx, request.previousOperationId);
          requireAtlas(prior, 'location-resume-original-required');
          const root = locationCardRoot(tx, prior),
            receipt = parseCardReceipt(tx, root);
          requireAtlas(
            receipt?.receiptId === request.cardReceiptId,
            'location-confirmed-card-required',
          );
          cardRootEntryId = root.entryId;
          correlationId = locationEvent(prior).correlationId;
          mapRequest = locationEvent(prior).mapRequest;
          continuationRef = assetObservation();
        } else {
          const restored = request.kind === 'restore' ? restoredCard(tx, request) : undefined;
          card = projectAtlasLocationCards(currentCanonicalCards().cards, request, restored);
          mapRequest = requestMap(request, restored?.id);
        }
        requireKnownAtlasWriteOutcomes(tx, workspace, signal);
        return actionSchema.parse({
          version: 1,
          packet: { ...packet(request.operationId), source: request.source },
          event: {
            kind: 'location-lifecycle',
            request,
            correlationId,
            cardRootEntryId,
            card,
            mapRequest,
            continuationRef,
            atlas: preimage(raw, workspace),
            atlasRaw: raw,
            effectProtocol: 'native-atlas-location/1',
          },
        });
      });
      let original: Original | undefined, plan: LocationMapPlan | undefined;
      try {
        original = await append(action);
        if (request.kind !== 'resume') await applyLocationCard(original, signal);
        const committed = original,
          event = locationEvent(committed);
        const card = withNativeReadonlySnapshot(projectPath, (tx) =>
          parseCardReceipt(tx, locationCardRoot(tx, committed)),
        );
        requireAtlas(card, 'location-confirmed-card-required');
        if (!event.mapRequest)
          return {
            operationId: request.operationId,
            correlationId: event.correlationId,
            status: 'settled',
            card,
            map: null,
          };
        // Receipt has already been read/verified. Only now consume the specific
        // post-card source (or an explicitly selected new resume source).
        const source =
          request.kind === 'resume' ? committed.action.packet.source : card.afterSource;
        requireAtlas(
          nativeSourceHash(registered().source) === nativeSourceHash(source),
          'location-post-card-source-changed',
        );
        requireAtlas(locationAtlasRaw() === event.atlasRaw, 'location-map-base-changed');
        const catalog = await readAtlasBindingCatalog(
          {
            workspace,
            workId,
            projectPath,
            assertCurrent: async () => {
              requireAtlas(
                nativeSourceHash(registered().source) === nativeSourceHash(source) &&
                  locationAtlasRaw() === raw,
                'location-map-basis-changed',
              );
            },
          },
          signal,
        );
        const choice = catalog.items.find(
          (item) => item.kind === 'location' && item.id === locationTargetId(event.mapRequest!),
        );
        requireAtlas(choice, 'location-target-unavailable');
        plan = withNativeReadonlySnapshot(projectPath, (tx) =>
          locationMapPlan(tx, committed, choice),
        );
        const active: LocationReplacement = {
          original: committed,
          plan,
          signal,
          attempted: false,
          installed: false,
          nextRaw: serializeAtlasDocument(project(workspace, plan.request).workspace),
        };
        await beginLocation(committed, 'map', signal, plan);
        requireAtlas(!replacement && !locationReplacement, 'location-concurrent-replacement');
        locationReplacement = active;
        try {
          const projected = project(workspace, plan.request);
          if (!['applied', 'no-op'].includes(projected.receipt.status))
            await locationNoEffect(committed, 'map', projected.receipt.status, plan, {
              receipt: projected.receipt,
              warnings: [],
            });
          else {
            const delivery = await storageHost.repository.transact(
              projectId,
              (w) => project(w, plan!.request),
              signal,
            );
            if (active.installed) await confirmLocationMap(committed, plan, delivery);
            else if (!active.attempted)
              await locationNoEffect(committed, 'map', delivery.receipt.status, plan, delivery);
          }
        } finally {
          if (locationReplacement === active) locationReplacement = undefined;
        }
        return withNativeReadonlySnapshot(projectPath, (tx) =>
          readLocationDelivery(tx, committed, decode(locationAtlasRaw(), projectId)),
        );
      } catch (error) {
        if (!original) {
          try {
            original = recoverAppendedOriginal(action);
          } catch (recoveryError) {
            return {
              operationId: request.operationId,
              correlationId: request.operationId,
              status: 'unknown',
              card: null,
              map: null,
              reason: `${errorText(error)}; original-recovery: ${errorText(recoveryError)}`,
            };
          }
        }
        if (!original)
          return {
            operationId: request.operationId,
            correlationId: request.operationId,
            status: 'unknown',
            card: null,
            map: null,
            reason: errorText(error),
          };
        const committed = original;
        const root = withNativeReadonlySnapshot(projectPath, (tx) =>
          locationCardRoot(tx, committed),
        );
        const card = withNativeReadonlySnapshot(projectPath, (tx) => parseCardReceipt(tx, root));
        const stage = card ? 'map' : 'card';
        const row = withNativeReadonlySnapshot(projectPath, (tx) =>
          locationStored(tx, card ? committed : root, stage),
        );
        const evidence = JSON.parse(row?.evidence_json ?? 'null');
        let reason = errorText(error);
        try {
          if (
            !row ||
            row.status === 'prepared' ||
            (row.status === 'dispatching' &&
              (evidence === null || evidence?.kind === 'native-atlas-location-map-prepared'))
          ) {
            if (stage === 'card' || plan)
              await locationNoEffect(card ? committed : root, stage, reason, plan);
          } else if (['dispatching', 'unknown'].includes(row.status)) {
            await runtime.adapter.transactionSyncQueued((tx) => {
              runtime.owner.guard(tx);
              const target = card ? committed : root,
                actual = locationBound(tx, target, stage, plan);
              if (!actual || !['dispatching', 'unknown'].includes(actual.status)) return;
              runtime.services.settleLeafOccurrence(
                actual.occurrence_key,
                {
                  status: 'unknown',
                  evidence: nativeSourceJson(JSON.parse(actual.evidence_json ?? 'null')),
                  result: nativeSourceJson(JSON.parse(actual.result_json ?? 'null')),
                  claim: nativeSourceJson({
                    kind: 'native-atlas-location-unknown',
                    version: 1,
                    actionHash: nativeSourceHash(target.action),
                    stage,
                    reason,
                  }),
                },
                tx,
              );
            });
          }
        } catch (persistenceError) {
          reason += `; stage-outcome-persistence: ${errorText(persistenceError)}`;
        }
        const result = withNativeReadonlySnapshot(projectPath, (tx) =>
          readLocationDelivery(tx, committed, decode(locationAtlasRaw(), projectId)),
        );
        return result.status === 'settled'
          ? result
          : { ...result, reason: `${reason}; ${result.reason}` };
      }
    });
  }

  async function generate(
    value: AtlasNativeGenerationInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<AtlasNativeGenerationDelivery> {
    const input = cloneJson(atlasGenerationInputSchema.parse(value));
    const signal = AbortSignal.any([
      ...(capture.signal ? [capture.signal] : []),
      ...(options.signal ? [options.signal] : []),
    ]);
    return lock(async () => {
      registered();
      signal.throwIfAborted();
      const retained = withNativeReadonlySnapshot(projectPath, (tx) => {
        const original = findOriginal(tx, input.operationId);
        if (!original) return undefined;
        requireAtlas(
          original.action.event.kind === 'generation' &&
            nativeSourceHash(original.action.event.input) === nativeSourceHash(input),
          'operation-id-conflict',
        );
        checkSource(original.action);
        return readGenerationOutcome(tx, original);
      });
      if (retained) return retained;
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      const request = resolveAtlasGeneration(workspace, input);
      const action = actionSchema.parse({
        version: 1,
        packet: packet(input.operationId),
        event: { kind: 'generation', input, request, atlas: preimage(raw, workspace) },
      });
      let original: Original | undefined,
        computationStarted = false;
      try {
        original = await append(action);
        const committed = original;
        // Once the original is committed, user cancellation is itself a local
        // outcome. Finish its native admission with owner/source guards intact.
        const leaf = await begin(committed);
        computationStarted = true;
        let candidate = atlasGenerationCandidateSchema.parse(
          computeAtlasGeneration(workspace, request, signal),
        );
        requireAtlas(
          (await storageHost.storage.readRaw(projectId)) === raw,
          'generation-base-changed',
        );
        return await runtime.adapter.transactionSyncQueued((tx) => {
          // User cancellation after admission settles the actual engine's cancelled
          // outcome. Captured owner/source/decision guards still stay readonly.
          qualify(tx, committed);
          requireDecision(tx, committed);
          requireAtlas(
            boundOccurrence(tx, committed)?.status === 'dispatching',
            'native-dispatch-required',
          );
          if (signal.aborted && candidate.status !== 'cancelled')
            candidate = atlasGenerationCandidateSchema.parse(
              computeAtlasGeneration(workspace, request, signal),
            );
          const result = { candidateId: generationId(committed), candidate };
          runtime.services.settleLeafOccurrence(
            leaf.occurrenceKey,
            {
              status: 'confirmed',
              result: nativeSourceJson(result),
              evidence: nativeSourceJson({
                kind: 'native-atlas-generation',
                version: 1,
                actionHash: nativeSourceHash(committed.action),
                occurrenceKey: leaf.occurrenceKey,
                candidateId: result.candidateId,
                candidateSha256: nativeSourceHash(candidate),
              }),
            },
            tx,
          );
          return {
            status: 'settled' as const,
            ...result,
            native: { conversationId: committed.conversationId, occurrenceKey: leaf.occurrenceKey },
          };
        });
      } catch (error) {
        const failures: Failure[] = [{ stage: 'generation', error: errorText(error) }];
        if (!original) {
          try {
            original = recoverAppendedOriginal(action);
          } catch (readError) {
            failures.push({ stage: 'original-recovery', error: errorText(readError) });
          }
        }
        if (!original)
          return {
            status: 'unknown',
            operationId: input.operationId,
            reason: failures.map((f) => `${f.stage}: ${f.error}`).join('; '),
          };
        if (!computationStarted) {
          const result = {
            status: 'unknown' as const,
            operationId: input.operationId,
            reason: `generation: ${errorText(error)}`,
          };
          try {
            await recordNoEffect(original, result, 'live-writer-not-attempted');
            return result;
          } catch (saveError) {
            failures.push({ stage: 'no-effect-persistence', error: errorText(saveError) });
          }
        }
        return preserveUnknown(original, false, failures);
      }
    });
  }
  async function adoptGeneration(
    value: { operationId: string; candidateId: string; baseRevision: number },
    options: { signal?: AbortSignal } = {},
  ): Promise<AtlasNativeDelivery> {
    const input = z
      .object({ operationId: key, candidateId: key, baseRevision: z.number().int().nonnegative() })
      .strict()
      .parse(value);
    return lock(async () => {
      registered();
      options.signal?.throwIfAborted();
      const raw = await storageHost.storage.readRaw(projectId),
        workspace = decode(raw, projectId);
      const request = withNativeReadonlySnapshot(projectPath, (tx) => {
        const previous = findOriginal(tx, input.operationId);
        if (previous) {
          const event = previous.action.event;
          requireAtlas(
            event.kind === 'command' &&
              event.generationCandidateId === input.candidateId &&
              event.request.kind === 'edit' &&
              event.request.command.baseRevision === input.baseRevision,
            'operation-id-conflict',
          );
          // A genuine already-confirmed adoption is replayed without requiring its
          // old base to equal today's file. executeNative verifies its receipt.
          return event.request;
        }
        requireAtlas(input.baseRevision === workspace.revision, 'generation-base-changed');
        const ready = readyGeneration(tx, input.candidateId, raw, workspace);
        return {
          kind: 'edit' as const,
          command: atlasGenerationAdoptionCommand(
            projectId,
            actor,
            input.operationId,
            input.candidateId,
            ready.candidate,
          ),
        };
      });
      return executeNative(request, options, input.candidateId);
    });
  }
  async function openAuthoredRead() {
    assertCurrent();
    return lock(async () => {
      // The captured live narrative parent is checked after acquiring the
      // actual project FIFO, before map bytes or author facts can be read.
      registered();
      const raw = await storageHost.storage.readRaw(projectId);
      assertCurrent();
      const workspace = decode(raw, projectId);
      const facts = readReadContextProjectFacts(projectPath);
      requireAtlas(facts && facts.workId === workId, 'authored-project-facts-unavailable');
      const original = await append(
        actionSchema.parse({
          version: 1,
          packet: packet('read:' + randomUUID()),
          event: { kind: 'read', atlas: preimage(raw, workspace) },
        }),
      );
      const assertSourcesCurrent = () =>
        withNativeReadonlyConnection(projectPath, () => {
          const checked = checkSource(original.action);
          const current = readNativeConsumedFile(
            path.join(projectPath, 'maps', 'atlas.json'),
            projectPath,
          );
          let currentFacts: ReturnType<typeof readReadContextProjectFacts>;
          try {
            currentFacts = projectReadContextFacts(checked.doc);
          } catch {
            currentFacts = undefined;
          }
          requireAtlas(
            (current.bytes === null ? null : current.bytes.toString('utf8')) === raw &&
              nativeSourceHash(currentFacts) === nativeSourceHash(facts),
            'authored-read-changed',
          );
          withNativeReadonlySnapshot(projectPath, (tx) =>
            requireAtlas(
              nativeSourceHash(readOriginal(tx, original.entryId).action) ===
                nativeSourceHash(original.action),
              'authored-original-changed',
            ),
          );
        });
      const validate = async () => {
        capture.signal?.throwIfAborted();
        await lock(async () => {
          assertSourcesCurrent();
          const currentRaw = await storageHost.storage.readRaw(projectId);
          requireAtlas(currentRaw === raw, 'authored-read-changed');
        });
      };
      return {
        workspace,
        projectPath,
        workId,
        facts,
        source: original.action.packet.source,
        original: {
          conversationId: original.conversationId,
          actionEntryId: String(original.entryId),
          operationId: original.action.packet.operationId,
        },
        assertCurrent: validate,
        assertSourcesCurrent,
      };
    });
  }
  // Subscribe only after storage construction and its capture checks succeed.
  const writer = createNativeAuthorActionWriter({
    adapter: runtime.adapter,
    authority: runtime.authority,
    gate: runtime.gate,
    services: runtime.services,
    actor,
    projectPath,
    qualifyAtlas: (tx, value) => {
      // A closed feature lifetime is a domain refusal, not a failed SQLite save.
      if (capture.signal?.aborted)
        throw new PiAdmissionAuthorityError(
          'policy-denied',
          'native-atlas-captured-lifetime-ended',
        );
      const action = actionSchema.parse(value);
      requireAtlas(
        armed && nativeSourceHash(armed) === nativeSourceHash(action),
        'action-not-armed',
      );
      checkSource(action);
      if (action.event.kind === 'location-lifecycle') qualifyLocationInput(tx, action);
      if (action.event.kind === 'command' && action.event.sync) {
        requireAtlas(action.event.request.kind === 'edit', 'sync-edit-required');
        qualifySync(tx, action.event.sync, action.event.request.command);
      }
      if (
        (action.event.kind === 'command' || action.event.kind === 'generation') &&
        action.event.agentOperation
      )
        qualifyAgentOperation(tx, action.event.agentOperation);
      if (action.event.kind === 'command' && action.event.agent) {
        requireAtlas(action.event.request.kind === 'edit', 'agent-edit-required');
        qualifyAgent(tx, action.event.agent, action.event.request.command);
      }
      if (action.event.kind === 'command' && action.event.managedImage)
        qualifyManagedImage(action.event.managedImage);
      if (action.event.kind === 'command' && action.event.archive)
        qualifyArchive(action.event.archive);
      if (action.event.kind === 'command' && action.event.request.kind !== 'edit')
        qualifyArchiveRestore(tx, action.event.request);
    },
  });
  // The derived decision and its genuine author-answer proof are rechecked in
  // the decision's own existing physical commit, not just before an await.
  const releaseAgentDecisionHook = runtime.adapter.appendBeforeCommitHook((tx) => {
    derivingLocationDecision?.(tx);
    const original = derivingAgentDecision;
    if (!original) return;
    const event = original.action.event;
    if ((event.kind === 'command' || event.kind === 'generation') && event.agentOperation) {
      qualifyAgentOperation(tx, event.agentOperation);
      return;
    }
    if (event.kind === 'command' && event.sync) {
      requireAtlas(event.request.kind === 'edit', 'sync-edit-required');
      qualifySync(tx, event.sync, event.request.command);
      return;
    }
    requireAtlas(
      event.kind === 'command' && event.agent && event.request.kind === 'edit',
      'agent-decision-original-required',
    );
    qualifyAgent(tx, event.agent, event.request.command);
  });

  let disposed = false;
  let activeOperations = 0;
  const releaseIfIdle = () => {
    if (!disposed || activeOperations > 0) return;
    writer.release();
    releaseAgentDecisionHook();
  };
  const withInstallation = async <T>(operation: () => Promise<T>): Promise<T> => {
    requireAtlas(!disposed, 'installation-disposed');
    activeOperations++;
    try {
      return await operation();
    } finally {
      activeOperations--;
      releaseIfIdle();
    }
  };

  return {
    projectId,
    projectPath,
    actorId: actor,
    /** Release only this installation's hooks, after admitted native work settles. */
    dispose(): void {
      disposed = true;
      releaseIfIdle();
    },
    openAuthoredRead: () => withInstallation(openAuthoredRead),
    refreshOwner() {
      requireAtlas(!disposed, 'installation-disposed');
      capture.signal?.throwIfAborted();
      capture.renewOwner?.();
      assertCurrent();
    },
    readService(qualification: QualificationPort): AtlasNativeReadService {
      const service = new AtlasService(
        storageHost.repository,
        qualification,
        policy,
        new FiniteAtlasQueryAdapter(),
      );
      return {
        read: service.read.bind(service),
        query: service.query.bind(service),
        sceneReadback: service.describeScene.bind(service),
      };
    },
    async read(): Promise<AtlasWorkspace> {
      return (await withInstallation(openAuthoredRead)).workspace;
    },
    execute: (
      request: AtlasNativeRequest,
      options?: { signal?: AbortSignal; decodeImage?: AtlasImageDecoder },
    ) => withInstallation(() => executeNative(request, options)),
    reconcile: (operationId: string, options?: { decodeImage?: AtlasImageDecoder }) =>
      withInstallation(() => reconcile(operationId, options)),
    generate: (value: AtlasNativeGenerationInput, options?: { signal?: AbortSignal }) =>
      withInstallation(() => generate(value, options)),
    adoptGeneration: (
      value: { operationId: string; candidateId: string; baseRevision: number },
      options?: { signal?: AbortSignal },
    ) => withInstallation(() => adoptGeneration(value, options)),
    adoptArchive: (
      value: AtlasArchiveRequest,
      getPreview: () => AtlasArchivePreview,
      options?: { signal?: AbortSignal; decodeImage?: AtlasImageDecoder },
    ) => withInstallation(() => adoptArchive(value, getPreview, options)),
    archiveMapping: (
      value: AtlasArchiveDiscoveryRequest,
      getPreview: () => AtlasArchivePreview,
      options?: { signal?: AbortSignal },
    ) => withInstallation(() => archiveMapping(value, getPreview, options)),
    adoptManagedImage: (
      value: AtlasManagedImageRequest,
      getPreview: () => AtlasManagedImagePreview,
      options?: { signal?: AbortSignal; decodeImage?: AtlasImageDecoder },
    ) => withInstallation(() => adoptManagedImage(value, getPreview, options)),
    executeStory: (
      request: { kind: 'edit'; command: AtlasCommand },
      qualifyStory: AtlasStoryCommandSourceSupplier,
      options?: { signal?: AbortSignal },
    ): Promise<AtlasNativeDelivery> =>
      withInstallation(
        async () =>
          (
            await executeNativeCommand(
              request,
              options,
              undefined,
              undefined,
              undefined,
              qualifyStory,
            )
          ).outcome,
      ),
    executeStoryRedo: (
      request: AtlasStoryRedoRequest,
      selection: AtlasStoryQualification['evaluated'],
      qualify: AtlasStoryRedoSourceSupplier,
      options?: { signal?: AbortSignal },
    ): Promise<AtlasNativeDelivery> =>
      withInstallation(
        async () =>
          (
            await executeNativeCommand(
              request,
              options,
              undefined,
              undefined,
              undefined,
              undefined,
              { selection, qualify },
            )
          ).outcome,
      ),
    executeAgentChange: (
      ctx: AtlasAgentToolContext,
      captureParent: () => NativeOriginalRequestBookend,
    ) => withInstallation(() => executeAgentChange(ctx, captureParent)),
    readRetainedAgentChange: (ctx: AtlasAgentToolContext) =>
      withInstallation(() => readRetainedAgentChange(ctx)),
    locationLifecycle: (
      request: AtlasLocationLifecycleRequest,
      options?: { signal?: AbortSignal },
    ) => withInstallation(() => executeLocationLifecycle(request, options)),
    locationCardAuthor: (
      request: AtlasLocationCardAuthorRequest,
      options?: { signal?: AbortSignal },
    ) => withInstallation(() => executeLocationCardAuthor(request, options)),
    reconcileLocationLifecycle: (operationId: string) =>
      withInstallation(() => reconcileLocationLifecycle(operationId)),
    locationCardReadback: (operationId: string) =>
      withInstallation(() => readLocationCardReadback(operationId)),
    assertLocationCardWriteAllowed,
    assertLocationCardPatchAllowed,
    executeAgentAtlasTool: (
      ctx: AtlasAgentToolContext,
      captureParent: () => NativeOriginalRequestBookend,
    ) => withInstallation(() => executeAgentAtlasTool(ctx, captureParent)),
    readRetainedAgentAtlasTool: (ctx: AtlasAgentToolContext) =>
      withInstallation(() => readRetainedAgentAtlasTool(ctx)),
    readAtlasOperationSettlement: (identity: AtlasOuterIdentity) =>
      withInstallation(() => readAtlasOperationSettlement(identity)),
    executeSyncChange: (...args: Parameters<typeof executeSyncChange>) =>
      withInstallation(() => executeSyncChange(...args)),
    readSyncOutcome: (operationId: string): Promise<AtlasNativeDelivery | undefined> =>
      withInstallation(() =>
        lock(async () => {
          registered();
          const raw = await storageHost.storage.readRaw(projectId),
            workspace = decode(raw, projectId);
          return withNativeReadonlySnapshot(projectPath, (tx) => {
            const original = findOriginal(tx, operationId);
            if (
              !original ||
              original.action.event.kind !== 'command' ||
              !original.action.event.sync
            )
              return undefined;
            return readReceipt(tx, original, workspace, raw);
          });
        }),
      ),
  };
}
registerPiDurableHostPorts({ atlas: { installAtlasNativeHost: installAtlasNativeHost as never } });
