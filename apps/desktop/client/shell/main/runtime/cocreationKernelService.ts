import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { captureChapterRevisionSwipesBestEffort } from '../fs/chapterSwipeCaptureHelper';
import path from 'node:path';
import {
  doesEffectiveRatingTrackAllowAdult,
  foldPathForDenyOrKey,
  normalizeChapterIdParam,
  shouldExcludeChapterFromTrack,
  type AuthorOpinionReceiptPill,
  type AuditChapterPovIpcInput,
  type AuditChapterPovIpcResult,
  type BuildVolumeRetrospectiveIpcInput,
  type DecideProposalOverlayIpcInput,
  type DecideProposalOverlayIpcResult,
  type DrawVariantsSessionDto,
  type EnqueueSteeringIpcInput,
  type EntityRenamePreviewDto,
  type ExecuteEntityRenameIpcInput,
  type ExecuteEntityRenameIpcResult,
  type ExecuteTurnReverseUndoIpcInput,
  type ExecuteTurnReverseUndoIpcResult,
  type FinalContextSnapshotsClearInput,
  type FinalContextSnapshotsClearResult,
  type FinalContextSnapshotsListInput,
  type FinalContextSnapshotsListResult,
  type ForeshadowFooterReminderDto,
  type ForeshadowFooterReminderIpcInput,
  type ForeshadowGanttIpcInput,
  type ForeshadowGanttProjectionDto,
  type GetProposalOverlayIpcInput,
  type ListPendingSteeringIpcInput,
  type ListPendingSteeringIpcResult,
  type ListTurnWriteJournalsIpcInput,
  type ListTurnWriteJournalsIpcResult,
  type NextBeatCardDto,
  type NextVolumeOpeningContextDto,
  type NextVolumeOpeningContextIpcInput,
  type OverlayPreviewSummaryDto,
  type PreviewEntityRenameIpcInput,
  type EffectiveRatingTrack,
  type RatingScope,
  type RunDrawVariantsIpcInput,
  type RunSteeringEntryDto,
  type SelectDrawVariantIpcInput,
  type SelectDrawVariantIpcResult,
  type StyleDiffRecordInput,
  type StyleDiffRecordResult,
  type StyleProfileGetInput,
  type StyleProfileGetResult,
  type StyleSampleReviewInput,
  type StyleSampleReviewResult,
  type StyleSamplesListInput,
  type StyleSamplesListResult,
  type UndoEntityRenameIpcInput,
  type UndoEntityRenameIpcResult,
  type UpsertForeshadowIpcInput,
  type UpsertForeshadowIpcResult,
  type VolumeRetrospectiveRecordDto,
  type ZeroLlmRecallPreviewIpcInput,
  type ZeroLlmRecallPreviewIpcResult,
} from '@closure/shared-contracts';
import {
  createFsEntityRenameStorage,
  createFsTurnUndoStorage,
  executeEntityRename as executeEntityRenameEngine,
  getDefaultDrawVariantsScheduler,
  getDefaultFinalContextInspector,
  getDefaultProposalOverlayManager,
  getDefaultRunSteeringManager,
  getDefaultTurnWriteJournal,
  getStoredEntityRenameUndoPatch,
  isShowcaseSandboxPath,
  parseAndVerifyNextBeatCards,
  previewEntityRename as previewEntityRenameEngine,
  undoEntityRename as undoEntityRenameEngine,
  type DrawVariantMode,
  type DrawVariantProgressEvent,
  type DrawVariantsScheduler,
  type EntityRenameStorage,
  type EntityRenameUndoPatch,
  type FinalContextInspector,
  type OverlayCommitWriter,
  type ProposalOverlayManager,
  type ProseJudgeLlmRunner,
  type RunSteeringManager,
  type ScenarioDirectorConstraintId,
  type TurnUndoStorageAdapter,
  type TurnWriteJournal,
  type VariantGeneratorFn,
} from '@closure/desktop-agent';
import {
  cancelAndDrainProject,
  getDerivedIndexBus,
  type DerivedIndexBus,
} from '../db/derivedIndexBus';
import {
  getForeshadowFooterReminderFromSource,
  getForeshadowGanttFromSource,
  upsertForeshadowViaPromiseRegistry,
} from '../db/foreshadowIndexer';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  collectProjectAdultMaterialRelKeys,
  collectProjectAdultVisualAssetRelKeys,
  hasRestrictedFrontmatterDocument,
  isProjectFileAdultRestricted,
  isRestrictedAdultRelativePath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import type { ResolvedSecurityScope } from '@closure/shell-core/security/securityAndScopeMiddleware';
import { runUnifiedSlotOneShot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import {
  atomicWriteProjectFileUnlocked,
  createProductionDrawVariantGenerator,
  defaultSafeTrashFile,
  ensureChapterRegisteredWithBindingsUnlocked,
  loadGroundedDrawContextForProject,
  loadPersistedDrawSessionBestEffort,
  mirrorStyleDiffToHindsightBestEffort,
  persistDrawSessionSnapshotBestEffort,
  preserveChapterFrontmatterForWrite,
  readCurrentOverlayHashes,
  resolveSafeRelativeTarget,
  retainOpeningArenaCritiqueOpinion,
  runChapterPostWriteSyncUnlocked,
  synthesizeHybridDrawVariant,
} from './cocreationKernelRuntimeHelpers';
import { buildNextBeatCardsPrompts } from './cocreationDrawAndHindsightHelpers';
export { createProductionDrawVariantGenerator, resolveSafeRelativeTarget };
import {
  auditChapterPovOp,
  buildVolumeRetrospectiveOp,
  getForeshadowFooterReminderOp,
  getForeshadowGanttOp,
  getNextVolumeOpeningContextOp,
  getStyleProfileOp,
  getVolumeRetrospectiveOp,
  listStyleSamplesOp,
  previewZeroLlmRecallOp,
  recordStyleDiffOp,
  resolveCocreationProjectId,
  reviewStyleSampleOp,
  updateVolumeRetrospectiveNotesOp,
  type GetVolumeRetrospectiveInput,
  type UpdateVolumeRetrospectiveNotesInput,
} from './cocreationKernelLedgerService';
export type { GetVolumeRetrospectiveInput, UpdateVolumeRetrospectiveNotesInput };
import {
  buildNextBeatCardsDrawSession,
  verifyNextBeatCardRespectsAdvanceCaps,
} from './cocreationSceneAnchorsHelper';
import {
  assertMutationAllowedForTrack as assertMutationAllowedForTrackOp,
  createEntityRenameTrackGuard,
  extractChapterIdFromRelativePath,
  notifyProjectFilesMutated,
  sanitizeRenameFileChangesForTrack,
  triggerSettingAndCardReindexBestEffort,
} from './cocreationTrackGuardHelpers';
export { extractChapterIdFromRelativePath };

const MAX_RENAME_UNDO_PATCHES = 50;

export type RunDrawVariantsKernelInput = Omit<RunDrawVariantsIpcInput, 'directions'> & {
  readonly directions?: RunDrawVariantsIpcInput['directions'];
  readonly mode?: DrawVariantMode;
  readonly includeSceneAnchors?: boolean;
  readonly variantCount?: number;
  readonly directorConstraints?: readonly ScenarioDirectorConstraintId[];
  readonly antiClicheBlacklist?: readonly string[];
  readonly maxConcurrency?: number;
  readonly onVariantProgress?: (event: DrawVariantProgressEvent) => void;
  readonly abort?: AbortSignal;
};

export interface GenerateNextBeatCardsInput {
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly basePrompt: string;
  readonly baselineText?: string;
  readonly cardCount?: number;
  readonly requireAdultTrack?: boolean;
  readonly abort?: AbortSignal;
}

export interface GenerateNextBeatCardsResult {
  readonly drawSessionId: string;
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly groundedContextTokens: number;
  readonly cards: readonly NextBeatCardDto[];
  readonly knownCharacterIds: readonly string[];
}

export type NextBeatCardsOneShotRunner = (input: {
  readonly system: string;
  readonly user: string;
  readonly projectPath: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly abortSignal?: AbortSignal;
}) => Promise<string>;

export type SelectDrawVariantKernelInput = Omit<SelectDrawVariantIpcInput, 'winnerVariantId'> & {
  readonly action?: 'adopt' | 'hybrid_synthesize' | 'critique_and_regenerate';
  readonly winnerVariantId?: string;
  readonly selectedVariantIds?: readonly string[];
  readonly beatInstructions?: string;
  readonly critique?: string;
  readonly positiveReplacement?: string;
  readonly autoCreateChapterIfMissing?: boolean;
  readonly targetChapterId?: string;
  readonly requireAdultTrack?: boolean;
};

export type SelectDrawVariantKernelResult = SelectDrawVariantIpcResult & {
  readonly action?: 'adopt' | 'hybrid_synthesize' | 'critique_and_regenerate';
  readonly synthesizedText?: string;
  readonly opinionReceipt?: AuthorOpinionReceiptPill;
  readonly regeneratedSession?: DrawVariantsSessionDto;
  readonly chapterAutoCreated?: boolean;
  readonly episodeRefs?: readonly string[];
  readonly sceneSpanBindingsCount?: number;
};

export interface CocreationKernelServiceDeps {
  readonly inspector?: FinalContextInspector;
  readonly steering?: RunSteeringManager;
  readonly overlay?: ProposalOverlayManager;
  readonly drawScheduler?: DrawVariantsScheduler;
  readonly turnJournal?: TurnWriteJournal;
  readonly drawGenerator?: VariantGeneratorFn;
  readonly drawJudgeRunner?: ProseJudgeLlmRunner;
  readonly nextBeatCardsRunner?: NextBeatCardsOneShotRunner;
  readonly hindsightGlobalDbPath?: string;
  readonly derivedIndexBus?:
    | (Pick<DerivedIndexBus, 'publish'> & Partial<Pick<DerivedIndexBus, 'cancelAndDrainProject'>>)
    | null;
  readonly assertWritablePath?: (targetPath: string) => void;
  readonly safeTrashFile?: (absPath: string, projectPath: string) => Promise<void>;
}
const normalizeProjectKey = (projectPath: string): string =>
  foldPathForDenyOrKey(path.resolve(projectPath.trim()));
export class CocreationKernelService {
  private readonly inspector: FinalContextInspector;
  private readonly steering: RunSteeringManager;
  private readonly overlay: ProposalOverlayManager;
  private readonly drawScheduler: DrawVariantsScheduler;
  private readonly turnJournal: TurnWriteJournal;
  private readonly drawGenerator?: VariantGeneratorFn;
  private readonly drawJudgeRunner?: ProseJudgeLlmRunner;
  private readonly nextBeatCardsRunner?: NextBeatCardsOneShotRunner;
  private readonly hindsightGlobalDbPath?: string;
  private readonly derivedIndexBus:
    | (Pick<DerivedIndexBus, 'publish'> & Partial<Pick<DerivedIndexBus, 'cancelAndDrainProject'>>)
    | null
    | undefined;
  private readonly assertWritablePath: (targetPath: string) => void;
  private readonly safeTrashFile: (absPath: string, projectPath: string) => Promise<void>;
  private readonly renameUndoPatches = new Map<string, EntityRenameUndoPatch>();

  constructor(deps: CocreationKernelServiceDeps = {}) {
    this.inspector = deps.inspector ?? getDefaultFinalContextInspector();
    this.steering = deps.steering ?? getDefaultRunSteeringManager();
    this.overlay = deps.overlay ?? getDefaultProposalOverlayManager();
    this.drawScheduler = deps.drawScheduler ?? getDefaultDrawVariantsScheduler();
    this.turnJournal = deps.turnJournal ?? getDefaultTurnWriteJournal();
    this.drawGenerator = deps.drawGenerator;
    this.drawJudgeRunner = deps.drawJudgeRunner;
    this.nextBeatCardsRunner = deps.nextBeatCardsRunner;
    this.hindsightGlobalDbPath = deps.hindsightGlobalDbPath;
    this.derivedIndexBus = deps.derivedIndexBus;
    this.assertWritablePath = deps.assertWritablePath ?? assertWritableSafePath;
    this.safeTrashFile = deps.safeTrashFile ?? defaultSafeTrashFile;
  }

  private getDrawGen = (
    projectPath: string,
    effectiveRatingTrack: EffectiveRatingTrack,
    targetChapterId?: string,
  ) =>
    this.drawGenerator ??
    createProductionDrawVariantGenerator({
      projectPath,
      effectiveRatingTrack,
      ...(targetChapterId ? { targetChapterId } : {}),
    });

  private publishProjectChange(
    projectPath: string,
    scope: 'chapters' | 'settings' | 'all',
    ratingScope?: RatingScope,
    chapterIds?: readonly string[],
    fileRelPaths?: readonly string[],
  ): void {
    try {
      const bus = this.derivedIndexBus === undefined ? getDerivedIndexBus() : this.derivedIndexBus;
      bus?.publish({
        projectDir: projectPath,
        projectId: resolveCocreationProjectId(projectPath),
        scope,
        ...(ratingScope !== undefined ? { ratingScope } : {}),
        ...(chapterIds?.length ? { chapterIds } : {}),
        ...(fileRelPaths?.length ? { fileRelPaths } : {}),
        revision: Date.now(),
      });
    } catch {
      /* best-effort */
    }
  }

  async evictProjectState(projectPath: string): Promise<void> {
    const key = normalizeProjectKey(projectPath);
    this.drawScheduler.evictProject(projectPath);
    this.overlay.evictProject(projectPath);
    this.steering.evictProject(projectPath);
    this.turnJournal.evictProject(projectPath);
    this.inspector.evictProject(projectPath);
    for (const [patchId, patch] of this.renameUndoPatches.entries()) {
      if (normalizeProjectKey(patch.projectPath) === key) {
        this.renameUndoPatches.delete(patchId);
      }
    }
    try {
      if (this.derivedIndexBus === undefined) {
        await cancelAndDrainProject(projectPath);
      } else if (
        this.derivedIndexBus &&
        typeof this.derivedIndexBus.cancelAndDrainProject === 'function'
      ) {
        await this.derivedIndexBus.cancelAndDrainProject(projectPath);
      }
    } catch {
      // Best-effort derived bus drain during project eviction.
    }
  }

  // ── #1 Style Learning (craft.*) ──────────────────────────────────────────

  listStyleSamples(
    input: StyleSamplesListInput,
    scope: ResolvedSecurityScope,
  ): StyleSamplesListResult {
    return listStyleSamplesOp(input, scope);
  }
  async recordStyleDiff(
    input: StyleDiffRecordInput,
    scope: ResolvedSecurityScope,
  ): Promise<StyleDiffRecordResult> {
    const res = await recordStyleDiffOp(input, scope);
    if (
      res.recorded &&
      res.pair &&
      res.pair.status === 'approved' &&
      scope.executionPolicy.mode !== 'showcase-readonly'
    ) {
      mirrorStyleDiffToHindsightBestEffort({
        projectPath: input.projectPath,
        pair: res.pair,
        effectiveRatingTrack: scope.ratingTrack.track,
        requestedRatingScope: input.ratingScope,
        globalDbPath: this.hindsightGlobalDbPath,
      });
    }
    return res;
  }
  async reviewStyleSample(
    input: StyleSampleReviewInput,
    scope: ResolvedSecurityScope,
  ): Promise<StyleSampleReviewResult> {
    const res = await reviewStyleSampleOp(input, scope);
    if (
      res.ok &&
      input.action === 'approve' &&
      scope.executionPolicy.mode !== 'showcase-readonly'
    ) {
      const approved = res.pairs.find((p) => p.id === input.id && p.status === 'approved');
      if (approved) {
        mirrorStyleDiffToHindsightBestEffort({
          projectPath: input.projectPath,
          pair: approved,
          effectiveRatingTrack: scope.ratingTrack.track,
          requestedRatingScope:
            scope.ratingTrack.ratingScope === 'adult_only' ? 'adult_only' : undefined,
          globalDbPath: this.hindsightGlobalDbPath,
        });
      }
    }
    return res;
  }
  getStyleProfile(
    input: StyleProfileGetInput,
    scope: ResolvedSecurityScope,
  ): StyleProfileGetResult {
    return getStyleProfileOp(input, scope);
  }

  // ── #2 Zero-LLM Recall Preview & 5-Slot FinalContextInspector (workbench.*) ──

  previewZeroLlmRecall(
    input: ZeroLlmRecallPreviewIpcInput,
    scope: ResolvedSecurityScope,
  ): Promise<ZeroLlmRecallPreviewIpcResult> {
    return previewZeroLlmRecallOp(input, scope);
  }
  listFinalContextSnapshots(
    input: FinalContextSnapshotsListInput,
  ): FinalContextSnapshotsListResult {
    const result: FinalContextSnapshotsListResult = {
      sessionId: input.sessionId,
      maxSlots: this.inspector.maxSlots,
      slots: this.inspector.listSlots(input.sessionId, input.projectPath),
    };
    assertNoSecretLeakInDto(result);
    return result;
  }
  clearFinalContextSnapshots(
    input: FinalContextSnapshotsClearInput,
  ): FinalContextSnapshotsClearResult {
    if (input.clearAll === true || !input.sessionId?.trim()) {
      this.inspector.evictProject(input.projectPath);
      return { ok: true, clearedScope: 'all' };
    }
    this.inspector.clearSession(input.sessionId, input.projectPath);
    return { ok: true, clearedScope: 'session' };
  }

  // ── #3 RunSteering & ProposalOverlay (agent.*) ───────────────────────────

  enqueueSteering(input: EnqueueSteeringIpcInput): RunSteeringEntryDto {
    return this.steering.enqueue(input.sessionId, {
      projectPath: input.projectPath,
      text: input.text,
      source: input.source,
    });
  }
  listPendingSteering(input: ListPendingSteeringIpcInput): ListPendingSteeringIpcResult {
    return {
      sessionId: input.sessionId,
      safeBoundary: this.steering.isSafeBoundary(input.sessionId, input.projectPath),
      pending: this.steering.peekPending(input.sessionId, input.projectPath),
      ...(input.includeHistory
        ? { history: this.steering.getHistory(input.sessionId, input.projectPath) }
        : {}),
    };
  }
  private async buildLiveOverlayPreview(
    turnKey: string,
    projectPath: string,
  ): Promise<OverlayPreviewSummaryDto> {
    const proposals = this.overlay.listProposals(turnKey, projectPath);
    const currentHashes = await readCurrentOverlayHashes(
      projectPath,
      proposals.map((p) => p.targetPath),
    );
    return this.overlay.buildPreview(turnKey, currentHashes, projectPath);
  }
  async getProposalOverlay(input: GetProposalOverlayIpcInput): Promise<OverlayPreviewSummaryDto> {
    return this.buildLiveOverlayPreview(input.turnKey, input.projectPath);
  }

  private assertMutationAllowedForTrack(
    projectPath: string,
    relPath: string,
    incomingContent: string | undefined,
    scope: ResolvedSecurityScope | undefined,
    operationName: string,
    options?: { allowProjectYaml?: boolean },
  ): Promise<void> {
    return assertMutationAllowedForTrackOp({
      projectPath,
      relPath,
      incomingContent,
      scope,
      operationName,
      assertWritablePath: this.assertWritablePath,
      allowProjectYaml: options?.allowProjectYaml,
    });
  }

  async decideProposalOverlay(
    input: DecideProposalOverlayIpcInput,
    scope?: ResolvedSecurityScope,
  ): Promise<DecideProposalOverlayIpcResult> {
    if (input.action === 'toggle') {
      if (!input.proposalId) {
        return {
          ok: false,
          action: 'toggle',
          preview: await this.buildLiveOverlayPreview(input.turnKey, input.projectPath),
          error: 'proposalId is required for toggle action',
        };
      }
      const updated = this.overlay.setProposalSelection(
        input.turnKey,
        input.proposalId,
        input.selected !== false,
        input.projectPath,
      );
      return {
        ok: updated,
        action: 'toggle',
        preview: await this.buildLiveOverlayPreview(input.turnKey, input.projectPath),
        ...(updated
          ? {}
          : { error: `proposal "${input.proposalId}" not found or already applied` }),
      };
    }

    if (input.action === 'accept_all') {
      this.overlay.acceptAll(input.turnKey, input.projectPath);
      return {
        ok: true,
        action: 'accept_all',
        preview: await this.buildLiveOverlayPreview(input.turnKey, input.projectPath),
      };
    }

    if (input.action === 'reject_all') {
      this.overlay.rejectAll(input.turnKey, input.projectPath);
      return {
        ok: true,
        action: 'reject_all',
        preview: await this.buildLiveOverlayPreview(input.turnKey, input.projectPath),
      };
    }

    return withProjectLock(input.projectPath, async () => {
      const selectedProposals = this.overlay
        .listProposals(input.turnKey, input.projectPath)
        .filter((p) => p.selected && p.status === 'pending');
      for (const proposal of selectedProposals) {
        await this.assertMutationAllowedForTrack(
          input.projectPath,
          proposal.targetPath,
          proposal.afterContent,
          scope,
          'proposal-overlay',
        );
      }

      const writer: OverlayCommitWriter = {
        readCurrentContent: async (relPath) => {
          const abs = resolveSafeRelativeTarget(
            input.projectPath,
            relPath,
            this.assertWritablePath,
          );
          try {
            return await readFile(abs, 'utf8');
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
            throw err;
          }
        },
        writeContent: async (relPath, content) => {
          await this.assertMutationAllowedForTrack(
            input.projectPath,
            relPath,
            content,
            scope,
            'proposal-overlay',
          );
          const abs = resolveSafeRelativeTarget(
            input.projectPath,
            relPath,
            this.assertWritablePath,
          );
          await atomicWriteProjectFileUnlocked(input.projectPath, abs, content);
        },
        removeContent: async (relPath) => {
          await this.assertMutationAllowedForTrack(
            input.projectPath,
            relPath,
            undefined,
            scope,
            'proposal-overlay',
          );
          const abs = resolveSafeRelativeTarget(
            input.projectPath,
            relPath,
            this.assertWritablePath,
          );
          try {
            await unlink(abs);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
          }
        },
      };
      const outcome = await this.overlay.commitSelected(input.turnKey, writer, {
        projectPath: input.projectPath,
      });
      if (outcome.ok && outcome.appliedIds.length > 0) {
        const appliedSet = new Set(outcome.appliedIds);
        const appliedPaths = this.overlay
          .listProposals(input.turnKey, input.projectPath)
          .filter((p) => appliedSet.has(p.proposalId))
          .map((p) => p.targetPath);
        await runChapterPostWriteSyncUnlocked(input.projectPath, appliedPaths, 'proposal_overlay');
        triggerSettingAndCardReindexBestEffort(input.projectPath, appliedPaths);
        notifyProjectFilesMutated(input.projectPath, appliedPaths);
        this.publishProjectChange(input.projectPath, 'all');
      }
      return {
        ok: outcome.ok,
        action: 'commit',
        preview: await this.buildLiveOverlayPreview(input.turnKey, input.projectPath),
        appliedIds: outcome.appliedIds,
        rejectedIds: outcome.rejectedIds,
        rolledBackIds: outcome.rolledBackIds,
        ...(outcome.error ? { error: outcome.error } : {}),
      };
    });
  }

  // ── #4 Foreshadow Footer/Gantt, Volume Retrospective & POV Audit (world.*) ──

  getForeshadowFooterReminder(
    input: ForeshadowFooterReminderIpcInput,
    scope: ResolvedSecurityScope,
  ): ForeshadowFooterReminderDto {
    return getForeshadowFooterReminderFromSource(input, scope, getForeshadowFooterReminderOp);
  }
  getForeshadowGantt(
    input: ForeshadowGanttIpcInput,
    scope: ResolvedSecurityScope,
  ): ForeshadowGanttProjectionDto {
    return getForeshadowGanttFromSource(input, scope, getForeshadowGanttOp);
  }
  upsertForeshadowItem(
    input: UpsertForeshadowIpcInput,
    scope: ResolvedSecurityScope,
  ): Promise<UpsertForeshadowIpcResult> {
    return upsertForeshadowViaPromiseRegistry(input, scope);
  }
  buildVolumeRetrospective(
    input: BuildVolumeRetrospectiveIpcInput,
    scope: ResolvedSecurityScope,
  ): Promise<VolumeRetrospectiveRecordDto> {
    return buildVolumeRetrospectiveOp(input, scope);
  }
  getVolumeRetrospective(
    input: GetVolumeRetrospectiveInput,
    scope: ResolvedSecurityScope,
  ): VolumeRetrospectiveRecordDto | null {
    return getVolumeRetrospectiveOp(input, scope);
  }
  updateVolumeRetrospectiveNotes(
    input: UpdateVolumeRetrospectiveNotesInput,
    scope: ResolvedSecurityScope,
  ): Promise<VolumeRetrospectiveRecordDto | null> {
    return updateVolumeRetrospectiveNotesOp(input, scope);
  }
  getNextVolumeOpeningContext(
    input: NextVolumeOpeningContextIpcInput,
    scope: ResolvedSecurityScope,
  ): NextVolumeOpeningContextDto | null {
    return getNextVolumeOpeningContextOp(input, scope);
  }
  auditChapterPov(
    input: AuditChapterPovIpcInput,
    scope: ResolvedSecurityScope,
  ): AuditChapterPovIpcResult {
    return auditChapterPovOp(input, scope);
  }
  async generateNextBeatCards(
    input: GenerateNextBeatCardsInput,
    scope: ResolvedSecurityScope,
  ): Promise<GenerateNextBeatCardsResult> {
    const isShowcase =
      scope.executionPolicy.mode === 'showcase-readonly' ||
      isShowcaseSandboxPath(input.projectPath);
    if (isShowcase) throw new Error('draw-variants: showcase-sandbox-readonly');
    const allowAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
    if (input.requireAdultTrack === true && !allowAdult)
      throw new Error(
        `draw-variants: rating-track-blocked (cannot generate adult beat cards under "${scope.ratingTrack.track}")`,
      );
    const rawCardCount =
      typeof input.cardCount === 'number' && Number.isFinite(input.cardCount) ? input.cardCount : 4;
    const cardCount = Math.max(3, Math.min(5, Math.trunc(rawCardCount)));
    const grounded = await loadGroundedDrawContextForProject({
      projectPath: input.projectPath,
      targetChapterId: input.targetChapterId,
      effectiveRatingTrack: scope.ratingTrack.track,
      basePrompt: input.basePrompt,
      mode: 'next_beat_cards',
      includeSceneAnchors: true,
      globalDbPath: this.hindsightGlobalDbPath,
    });
    const knownCharacters = grounded.knownCharacters ?? [];
    const { systemPrompt, userPrompt } = buildNextBeatCardsPrompts({
      cardCount,
      groundedMarkdown: grounded.markdown,
      baselineText: input.baselineText,
      basePrompt: input.basePrompt,
    });

    const rawText = this.nextBeatCardsRunner
      ? await this.nextBeatCardsRunner({
          system: systemPrompt,
          user: userPrompt,
          projectPath: input.projectPath,
          effectiveRatingTrack: scope.ratingTrack.track,
          abortSignal: input.abort,
        })
      : (
          await runUnifiedSlotOneShot({
            projectPath: input.projectPath,
            source: 'next-beat-cards',
            slotPriority: ['writer-draft'],
            system: systemPrompt,
            user: userPrompt,
            lane: 'dialogue',
            cacheControl: true,
            effectiveRatingTrack: scope.ratingTrack.track,
            ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
            abortSignal: input.abort,
          })
        ).text;

    const parsedCards = parseAndVerifyNextBeatCards(rawText ?? '', knownCharacters, {
      maxCards: cardCount,
    });
    const cards = parsedCards.map((card) =>
      verifyNextBeatCardRespectsAdvanceCaps(card, grounded.activeRelationAdvanceCaps),
    );
    const result: GenerateNextBeatCardsResult = {
      drawSessionId: `draw_beats_${randomUUID().slice(0, 12)}`,
      projectPath: input.projectPath,
      ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
      effectiveRatingTrack: scope.ratingTrack.track,
      groundedContextTokens: grounded.estimatedTokens,
      cards,
      knownCharacterIds: knownCharacters.map((c) => c.id),
    };
    assertNoSecretLeakInDto(result);
    return result;
  }

  async runDrawVariants(
    input: RunDrawVariantsKernelInput,
    scope: ResolvedSecurityScope,
  ): Promise<DrawVariantsSessionDto> {
    if (input.mode === 'next_beat_cards') {
      const beatRes = await this.generateNextBeatCards(
        {
          projectPath: input.projectPath,
          targetChapterId: input.targetChapterId,
          basePrompt: input.basePrompt,
          baselineText: input.baselineText,
          cardCount: input.variantCount,
          requireAdultTrack: input.requireAdultTrack,
          abort: input.abort,
        },
        scope,
      );
      const { dto, sessionRecord } = buildNextBeatCardsDrawSession({
        drawSessionId: beatRes.drawSessionId,
        projectPath: beatRes.projectPath,
        targetChapterId: beatRes.targetChapterId,
        effectiveRatingTrack: beatRes.effectiveRatingTrack,
        groundedContextTokens: beatRes.groundedContextTokens,
        cards: beatRes.cards,
        basePrompt: input.basePrompt,
        baselineText: input.baselineText,
        requireAdultTrack: input.requireAdultTrack,
      });
      const isShowcase =
        scope.executionPolicy.mode === 'showcase-readonly' ||
        isShowcaseSandboxPath(input.projectPath);
      this.drawScheduler.restoreSession(sessionRecord);
      if (!isShowcase) await persistDrawSessionSnapshotBestEffort(sessionRecord);
      assertNoSecretLeakInDto(dto);
      return dto;
    }

    const isShowcase =
      scope.executionPolicy.mode === 'showcase-readonly' ||
      isShowcaseSandboxPath(input.projectPath);
    const grounded = isShowcase
      ? { markdown: '', estimatedTokens: 0 }
      : await loadGroundedDrawContextForProject({
          projectPath: input.projectPath,
          targetChapterId: input.targetChapterId,
          effectiveRatingTrack: scope.ratingTrack.track,
          basePrompt: input.basePrompt,
          mode: input.mode,
          includeSceneAnchors: input.includeSceneAnchors,
          globalDbPath: this.hindsightGlobalDbPath,
        });
    const session = await this.drawScheduler.draw({
      projectPath: input.projectPath,
      targetChapterId: input.targetChapterId,
      mode: input.mode,
      variantCount: input.variantCount,
      directorConstraints: input.directorConstraints,
      antiClicheBlacklist: input.antiClicheBlacklist,
      maxConcurrency: input.maxConcurrency,
      onVariantProgress: input.onVariantProgress,
      groundedContext: grounded.markdown || undefined,
      groundedContextTokens: grounded.estimatedTokens,
      basePrompt: input.basePrompt,
      baselineText: input.baselineText,
      directions: input.directions,
      generator: this.getDrawGen(input.projectPath, scope.ratingTrack.track, input.targetChapterId),
      judgeLlmRunner: this.drawJudgeRunner,
      abort: input.abort,
      isShowcaseSandbox: isShowcase,
      effectiveRatingTrack: scope.ratingTrack.track,
      requireAdultTrack: input.requireAdultTrack,
    });
    if (!isShowcase) await persistDrawSessionSnapshotBestEffort(session);
    assertNoSecretLeakInDto(session);
    return session;
  }

  resolveDrawSessionTargetChapterId(
    drawSessionId: string,
    projectPath: string,
  ): string | undefined {
    const s =
      this.drawScheduler.getSession(drawSessionId) ??
      loadPersistedDrawSessionBestEffort(projectPath, drawSessionId);
    if (!s || normalizeProjectKey(s.projectPath) !== normalizeProjectKey(projectPath))
      return undefined;
    const raw = s.targetChapterId?.trim();
    return raw ? normalizeChapterIdParam(raw) : undefined;
  }

  async selectDrawVariant(
    input: SelectDrawVariantKernelInput,
    scope: ResolvedSecurityScope,
  ): Promise<SelectDrawVariantKernelResult> {
    const action = input.action ?? 'adopt';
    const resolveOwnedSession = () => {
      let s = this.drawScheduler.getSession(input.drawSessionId);
      if (!s) {
        s = loadPersistedDrawSessionBestEffort(input.projectPath, input.drawSessionId) ?? undefined;
        if (s) this.drawScheduler.restoreSession(s);
      }
      if (!s) throw new Error(`draw-variants: session "${input.drawSessionId}" not found`);
      if (normalizeProjectKey(s.projectPath) !== normalizeProjectKey(input.projectPath))
        throw new Error('draw-variants: project-mismatch');
      return s;
    };

    if (action === 'critique_and_regenerate') {
      const session = resolveOwnedSession();
      if (
        scope.executionPolicy.mode === 'showcase-readonly' ||
        isShowcaseSandboxPath(input.projectPath)
      ) {
        throw new Error('draw-variants: showcase-sandbox-readonly');
      }
      const critique = input.critique?.trim();
      if (!critique)
        throw new Error('draw-variants: critique is required for critique_and_regenerate');
      const opinionReceipt = retainOpeningArenaCritiqueOpinion({
        projectPath: input.projectPath,
        session,
        critique,
        positiveReplacement: input.positiveReplacement,
        targetChapterId: input.targetChapterId,
        requireAdultTrack: input.requireAdultTrack,
        effectiveRatingTrack: scope.ratingTrack.track,
        globalDbPath: this.hindsightGlobalDbPath,
      });
      const nextPrompt =
        `${session.basePrompt ?? ''}\n\n[作者最新批评与迭代要求（必须落实）]\n${critique}`.trim();
      const regenerated = await this.runDrawVariants(
        {
          projectPath: input.projectPath,
          targetChapterId: input.targetChapterId ?? session.targetChapterId,
          mode: session.mode,
          directorConstraints: session.directorConstraints,
          antiClicheBlacklist: session.antiClicheBlacklist,
          basePrompt: nextPrompt,
          baselineText: session.baselineText,
          directions: session.directions,
          requireAdultTrack: input.requireAdultTrack ?? session.requireAdultTrack,
        },
        scope,
      );
      const out: SelectDrawVariantKernelResult = {
        ok: true,
        action: 'critique_and_regenerate',
        drawSessionId: regenerated.drawSessionId,
        winnerVariantId: '',
        discardedVariantIds: [],
        contentSha256: '',
        charCount: 0,
        opinionReceipt,
        regeneratedSession: regenerated,
      };
      assertNoSecretLeakInDto(out);
      return out;
    }

    return withProjectLock(input.projectPath, async () => {
      const session = resolveOwnedSession();
      const sessionAllowsAdult = doesEffectiveRatingTrackAllowAdult(session.effectiveRatingTrack);
      const scopeAllowsAdult = doesEffectiveRatingTrackAllowAdult(scope.ratingTrack.track);
      if (sessionAllowsAdult && !scopeAllowsAdult) {
        throw new Error(
          `draw-variants: rating-track-blocked (cannot commit "${session.effectiveRatingTrack}" variant under "${scope.ratingTrack.track}")`,
        );
      }
      const fallbackChapterId =
        input.targetChapterId?.trim() ||
        session.targetChapterId?.trim() ||
        (session.mode === 'opening' ? 'ch01' : '');
      const fallbackRel = fallbackChapterId
        ? `chapters/${normalizeChapterIdParam(fallbackChapterId)}.md`
        : '';
      const targetRel =
        input.targetRelativePath !== undefined ? input.targetRelativePath.trim() : fallbackRel;
      if (!targetRel) {
        throw new Error(
          'draw-variants: invalid-target-path (targetRelativePath or targetChapterId required)',
        );
      }

      const destChapterId = extractChapterIdFromRelativePath(targetRel);
      const destTrackDecision = resolveProjectEffectiveRatingTrack(
        input.projectPath,
        destChapterId ? { targetChapterId: destChapterId } : undefined,
      );
      if (
        (sessionAllowsAdult || input.requireAdultTrack === true) &&
        !destTrackDecision.allowAdult
      ) {
        throw new Error(
          `draw-variants: rating-track-blocked (cannot write adult variant "${session.effectiveRatingTrack}" to non-adult target "${targetRel}" under "${destTrackDecision.track}")`,
        );
      }
      if (!scopeAllowsAdult) {
        if (destChapterId) {
          const destMeta = readProjectChapterTrackMetadata(input.projectPath, destChapterId);
          if (
            destTrackDecision.allowAdult ||
            shouldExcludeChapterFromTrack(destMeta, scope.ratingTrack.track) ||
            isRestrictedAdultRelativePath(targetRel)
          ) {
            throw new Error(
              `draw-variants: rating-track-blocked (cannot write to adult chapter "${destChapterId}" under "${scope.ratingTrack.track}")`,
            );
          }
        } else {
          const absTarget = resolveSafeRelativeTarget(
            input.projectPath,
            targetRel,
            this.assertWritablePath,
          );
          const projectRoot = existsSync(input.projectPath)
            ? realpathSync.native(path.resolve(input.projectPath))
            : path.resolve(input.projectPath);
          const resolvedTarget = existsSync(absTarget) ? realpathSync.native(absTarget) : absTarget;
          const [{ getDb, isDbOpen }, { getProject, listProjects }] = await Promise.all([
            import('@closure/storage-engine/db'),
            import('@closure/storage-engine/db/projectRepository'),
          ]);
          const dbDeps = isDbOpen() ? { getDb, getProject, listProjects } : undefined;
          const restricted = isProjectFileAdultRestricted({
            projectDir: input.projectPath,
            projectRoot,
            fullPath: absTarget,
            resolvedPath: resolvedTarget,
            getAdultMaterialKeys: () =>
              dbDeps
                ? collectProjectAdultMaterialRelKeys(input.projectPath, projectRoot, dbDeps)
                : new Set(),
            getAdultVisualKeys: () =>
              dbDeps
                ? collectProjectAdultVisualAssetRelKeys(input.projectPath, projectRoot, dbDeps)
                : new Set(),
            shouldCheckDb: Boolean(dbDeps),
          });
          if (restricted) {
            throw new Error(
              `draw-variants: rating-track-blocked (cannot write to restricted target "${targetRel}" under "${scope.ratingTrack.track}")`,
            );
          }
        }
      }

      const isShowcase =
        scope.executionPolicy.mode === 'showcase-readonly' ||
        isShowcaseSandboxPath(input.projectPath);
      let overrideContent: string | undefined;
      let resolvedWinnerId = input.winnerVariantId?.trim() ?? '';
      if (action === 'hybrid_synthesize') {
        const ids = Array.from(
          new Set((input.selectedVariantIds ?? []).map((id) => id.trim()).filter(Boolean)),
        );
        if (ids.length < 2)
          throw new Error(
            'draw-variants: hybrid_synthesize requires at least 2 selectedVariantIds',
          );
        const picked = ids
          .map((id) => session.variants.find((v) => v.variantId === id && v.status === 'ok'))
          .filter((v): v is NonNullable<typeof v> => Boolean(v));
        if (picked.length < 2)
          throw new Error('draw-variants: hybrid_synthesize selected variants missing or failed');
        const grounded = await loadGroundedDrawContextForProject({
          projectPath: input.projectPath,
          targetChapterId: destChapterId ?? session.targetChapterId,
          effectiveRatingTrack: scope.ratingTrack.track,
          basePrompt: session.basePrompt,
          mode: session.mode,
          globalDbPath: this.hindsightGlobalDbPath,
        });
        overrideContent = await synthesizeHybridDrawVariant({
          selectedVariants: picked,
          beatInstructions: input.beatInstructions,
          basePrompt: session.basePrompt ?? '',
          groundedContext: grounded.markdown || undefined,
          effectiveRatingTrack: scope.ratingTrack.track,
          generator: this.getDrawGen(
            input.projectPath,
            scope.ratingTrack.track,
            destChapterId ?? session.targetChapterId,
          ),
        });
        resolvedWinnerId = `hybrid_${ids.slice(0, 3).join('_')}`;
      } else if (!resolvedWinnerId) {
        throw new Error('draw-variants: winnerVariantId is required for adopt');
      }

      const resolvedChId =
        destChapterId ??
        (session.targetChapterId ? normalizeChapterIdParam(session.targetChapterId) : undefined);
      let writtenRelativePath: string | undefined;
      let writtenFinalContent = '';
      const result = await this.drawScheduler.commitWinner({
        drawSessionId: input.drawSessionId,
        winnerVariantId: resolvedWinnerId,
        projectPath: input.projectPath,
        effectiveRatingTrack: scope.ratingTrack.track,
        targetRelativePath: targetRel,
        requireTargetPath: true,
        permissionMode: scope.effectivePermissionMode,
        isShowcaseSandbox: isShowcase,
        expectedBaselineHash: input.expectedBaselineHash,
        ...(overrideContent ? { overrideContent } : {}),
        writer: {
          readCurrentContent: async () => {
            const abs = resolveSafeRelativeTarget(
              input.projectPath,
              targetRel,
              this.assertWritablePath,
            );
            try {
              return await readFile(abs, 'utf8');
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
              throw err;
            }
          },
          writeWinner: async (content) => {
            const abs = resolveSafeRelativeTarget(
              input.projectPath,
              targetRel,
              this.assertWritablePath,
            );
            let existingDisk: string | undefined;
            try {
              existingDisk = await readFile(abs, 'utf8');
            } catch {
              existingDisk = undefined;
            }
            if (
              !scopeAllowsAdult &&
              existingDisk &&
              hasRestrictedFrontmatterDocument(existingDisk, {
                stripAuthorOnly: false,
                stripAdultOnly: true,
              })
            ) {
              throw new Error(
                `draw-variants: rating-track-blocked (cannot overwrite restricted target "${targetRel}" under "${scope.ratingTrack.track}")`,
              );
            }
            writtenFinalContent = preserveChapterFrontmatterForWrite(existingDisk, content);
            await atomicWriteProjectFileUnlocked(input.projectPath, abs, writtenFinalContent);
            writtenRelativePath = targetRel;
            if (resolvedChId)
              captureChapterRevisionSwipesBestEffort({
                projectPath: input.projectPath,
                chapterId: resolvedChId,
                previousRawContent: existingDisk,
                nextRawContent: writtenFinalContent,
                postSource: 'draw_adopt',
                ratingScope:
                  destTrackDecision.allowAdult || sessionAllowsAdult ? 'adult_only' : 'general',
                isShowcaseSandbox: isShowcase,
              });
          },
        },
      });
      let bindingInfo: ReturnType<typeof ensureChapterRegisteredWithBindingsUnlocked> | undefined;
      if (writtenRelativePath) {
        const normalizedRel = writtenRelativePath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (
          resolvedChId &&
          (session.mode === 'opening' || input.autoCreateChapterIfMissing === true)
        ) {
          bindingInfo = ensureChapterRegisteredWithBindingsUnlocked({
            projectPath: input.projectPath,
            chapterId: resolvedChId,
            relativePath: normalizedRel,
            content: writtenFinalContent,
            autoCreateIfMissing: true,
          });
        }
        const mutatedPaths =
          bindingInfo && (bindingInfo.created || bindingInfo.updatedBindings)
            ? [writtenRelativePath, 'project.yaml']
            : [writtenRelativePath];
        await runChapterPostWriteSyncUnlocked(
          input.projectPath,
          [writtenRelativePath],
          'draw_variants',
        );
        notifyProjectFilesMutated(input.projectPath, mutatedPaths);
        this.publishProjectChange(
          input.projectPath,
          'chapters',
          destTrackDecision.allowAdult ? 'adult_only' : 'general',
          resolvedChId ? [resolvedChId] : undefined,
          [normalizedRel],
        );
      }
      return {
        ...result,
        action,
        ...(writtenRelativePath ? { writtenRelativePath } : {}),
        ...(overrideContent ? { synthesizedText: overrideContent } : {}),
        ...(bindingInfo?.created ? { chapterAutoCreated: true } : {}),
        ...(bindingInfo?.episodeRefs ? { episodeRefs: bindingInfo.episodeRefs } : {}),
        ...(bindingInfo ? { sceneSpanBindingsCount: bindingInfo.sceneSpanBindingsCount } : {}),
      };
    });
  }

  private createGuardedEntityRenameStorage(
    projectPath: string,
    writtenPaths?: string[],
    isRestrictedPath?: (relPath: string, content?: string) => boolean,
  ): EntityRenameStorage {
    const base = createFsEntityRenameStorage(projectPath);
    return {
      listChapterFiles: () => base.listChapterFiles(),
      listSettingFiles: () => base.listSettingFiles(),
      readText: (relPath) => base.readText(relPath),
      writeText: async (relPath, content) => {
        if (isRestrictedPath?.(relPath, content)) {
          throw new Error(
            'entity-rename: rating-track-blocked (cannot write restricted file under non-adult rating track)',
          );
        }
        resolveSafeRelativeTarget(projectPath, relPath, this.assertWritablePath, {
          allowProtectedCore: relPath.replace(/\\/g, '/').toLowerCase() === 'project.yaml',
        });
        await base.writeText(relPath, content);
        writtenPaths?.push(relPath);
      },
    };
  }

  async previewEntityRename(
    input: PreviewEntityRenameIpcInput,
    scope: ResolvedSecurityScope,
  ): Promise<EntityRenamePreviewDto> {
    const isShowcase =
      scope.executionPolicy.mode === 'showcase-readonly' ||
      isShowcaseSandboxPath(input.projectPath);
    const guard = createEntityRenameTrackGuard(input.projectPath, scope);
    const preview = await previewEntityRenameEngine({
      projectPath: input.projectPath,
      target: { entityId: input.entityId, kind: input.kind },
      requestedName: input.requestedName,
      actor: input.actor ?? 'author_ui',
      isShowcaseSandbox: isShowcase,
      storage: createFsEntityRenameStorage(input.projectPath),
      allowAdult: guard.allowAdult,
      cardSchema: guard.cardSchema,
      isRestrictedPath: guard.isRestrictedPath,
    });
    return {
      ...preview,
      fileChanges: sanitizeRenameFileChangesForTrack(preview.fileChanges, guard.allowAdult),
    };
  }

  async executeEntityRename(
    input: ExecuteEntityRenameIpcInput,
    scope: ResolvedSecurityScope,
  ): Promise<ExecuteEntityRenameIpcResult> {
    const isShowcase =
      scope.executionPolicy.mode === 'showcase-readonly' ||
      isShowcaseSandboxPath(input.projectPath);
    const guard = createEntityRenameTrackGuard(input.projectPath, scope);
    return withProjectLock(input.projectPath, async () => {
      const writtenPaths: string[] = [];
      const outcome = await executeEntityRenameEngine({
        projectPath: input.projectPath,
        target: { entityId: input.entityId, kind: input.kind },
        newName: input.newName,
        expectedBaselineHash: input.expectedBaselineHash,
        permissionMode: scope.effectivePermissionMode,
        actor: input.actor ?? 'author_ui',
        isShowcaseSandbox: isShowcase,
        storage: this.createGuardedEntityRenameStorage(
          input.projectPath,
          writtenPaths,
          guard.isRestrictedPath,
        ),
        allowAdult: guard.allowAdult,
        cardSchema: guard.cardSchema,
        isRestrictedPath: guard.isRestrictedPath,
      });
      if (this.renameUndoPatches.size >= MAX_RENAME_UNDO_PATCHES) {
        const oldest = this.renameUndoPatches.keys().next().value;
        if (oldest !== undefined) this.renameUndoPatches.delete(oldest);
      }
      // Keep full unredacted patch in main-process registry for CAS-safe undo; redact returned DTO under `!allowAdult`.
      this.renameUndoPatches.set(outcome.undoPatch.patchId, outcome.undoPatch);
      await runChapterPostWriteSyncUnlocked(input.projectPath, writtenPaths, 'entity_rename');
      triggerSettingAndCardReindexBestEffort(input.projectPath, writtenPaths);
      notifyProjectFilesMutated(input.projectPath, writtenPaths);
      this.publishProjectChange(input.projectPath, 'all');
      return {
        ...outcome,
        undoPatch: {
          ...outcome.undoPatch,
          fileChanges: sanitizeRenameFileChangesForTrack(
            outcome.undoPatch.fileChanges,
            guard.allowAdult,
          ),
        },
      };
    });
  }

  async undoEntityRename(
    input: UndoEntityRenameIpcInput,
    scope: ResolvedSecurityScope,
  ): Promise<UndoEntityRenameIpcResult> {
    const isShowcase =
      scope.executionPolicy.mode === 'showcase-readonly' ||
      isShowcaseSandboxPath(input.projectPath);
    const guard = createEntityRenameTrackGuard(input.projectPath, scope);
    return withProjectLock(input.projectPath, async () => {
      // Strictly resolve ONLY from main-process issued registry by patchId (never renderer-supplied patch).
      const resolvedPatch: EntityRenameUndoPatch | undefined =
        this.renameUndoPatches.get(input.patchId) ?? getStoredEntityRenameUndoPatch(input.patchId);
      if (!resolvedPatch) {
        throw new Error(`cocreation-kernel: rename-undo-patch-not-found (${input.patchId})`);
      }
      if (
        normalizeProjectKey(resolvedPatch.projectPath) !== normalizeProjectKey(input.projectPath)
      ) {
        throw new Error('cocreation-kernel: rename-undo-project-mismatch');
      }
      const writtenPaths: string[] = [];
      const outcome = await undoEntityRenameEngine({
        patch: resolvedPatch,
        permissionMode: scope.effectivePermissionMode,
        isShowcaseSandbox: isShowcase,
        storage: this.createGuardedEntityRenameStorage(
          input.projectPath,
          writtenPaths,
          guard.isRestrictedPath,
        ),
        allowAdult: guard.allowAdult,
        cardSchema: guard.cardSchema,
        isRestrictedPath: guard.isRestrictedPath,
      });
      if (outcome.ok && outcome.restoredFiles.length > 0) {
        this.renameUndoPatches.delete(input.patchId);
      }
      const mutated = [...outcome.restoredFiles, ...writtenPaths];
      if (mutated.length > 0) {
        await runChapterPostWriteSyncUnlocked(input.projectPath, mutated, 'entity_rename_undo');
        triggerSettingAndCardReindexBestEffort(input.projectPath, mutated);
        notifyProjectFilesMutated(input.projectPath, mutated);
        this.publishProjectChange(input.projectPath, 'all');
      }
      return outcome;
    });
  }

  listTurnWriteJournals(input: ListTurnWriteJournalsIpcInput): ListTurnWriteJournalsIpcResult {
    const entries = this.turnJournal
      .getTurnEntries(input.sessionId, input.turnId, input.projectPath)
      .map((e) => ({
        entryId: e.entryId,
        sessionId: e.sessionId,
        turnId: e.turnId,
        seq: e.seq,
        toolId: e.toolId,
        targetPath: e.targetPath,
        targetKind: e.targetKind,
        existedBefore: e.existedBefore,
        beforeHash: e.beforeHash,
        afterHash: e.afterHash,
        recordedAt: e.recordedAt,
      }));
    return { sessionId: input.sessionId, turnId: input.turnId, entries };
  }

  async executeTurnReverseUndo(
    input: ExecuteTurnReverseUndoIpcInput,
    scope?: ResolvedSecurityScope,
  ): Promise<ExecuteTurnReverseUndoIpcResult> {
    return withProjectLock(input.projectPath, async () => {
      const base = createFsTurnUndoStorage(input.projectPath);
      const journalEntries = this.turnJournal.getTurnEntries(
        input.sessionId,
        input.turnId,
        input.projectPath,
      );
      const allowProjectYamlUndo = journalEntries.some(
        (e) =>
          e.targetPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === 'project.yaml',
      );
      for (const entry of journalEntries) {
        const isProjectYaml =
          entry.targetPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === 'project.yaml';
        await this.assertMutationAllowedForTrack(
          input.projectPath,
          entry.targetPath,
          entry.existedBefore ? (entry.beforeSnapshot ?? undefined) : undefined,
          scope,
          'turn-reverse-undo',
          { allowProjectYaml: isProjectYaml && allowProjectYamlUndo },
        );
      }
      const mutatedPaths: string[] = [];
      const guardedAdapter: TurnUndoStorageAdapter = {
        read: (targetPath) => base.read(targetPath),
        write: async (targetPath, content) => {
          const isProjectYaml =
            targetPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === 'project.yaml';
          await this.assertMutationAllowedForTrack(
            input.projectPath,
            targetPath,
            content,
            scope,
            'turn-reverse-undo',
            { allowProjectYaml: isProjectYaml && allowProjectYamlUndo },
          );
          resolveSafeRelativeTarget(input.projectPath, targetPath, this.assertWritablePath, {
            allowProtectedCore: isProjectYaml && allowProjectYamlUndo,
          });
          await base.write(targetPath, content);
          mutatedPaths.push(targetPath);
        },
        remove: async (targetPath) => {
          await this.assertMutationAllowedForTrack(
            input.projectPath,
            targetPath,
            undefined,
            scope,
            'turn-reverse-undo',
          );
          const abs = resolveSafeRelativeTarget(
            input.projectPath,
            targetPath,
            this.assertWritablePath,
          );
          await this.safeTrashFile(abs, input.projectPath);
          mutatedPaths.push(targetPath);
        },
      };
      const report = await this.turnJournal.undoTurn(
        input.sessionId,
        input.turnId,
        guardedAdapter,
        { projectPath: input.projectPath },
      );
      if (report.restored.length > 0 || mutatedPaths.length > 0) {
        await runChapterPostWriteSyncUnlocked(input.projectPath, mutatedPaths, 'turn_reverse_undo');
        triggerSettingAndCardReindexBestEffort(input.projectPath, mutatedPaths);
        notifyProjectFilesMutated(input.projectPath, mutatedPaths);
        this.publishProjectChange(input.projectPath, 'all');
      }
      return report;
    });
  }
}

export function createCocreationKernelService(
  deps: CocreationKernelServiceDeps = {},
): CocreationKernelService {
  return new CocreationKernelService(deps);
}
let sharedCocreationKernelService: CocreationKernelService | undefined;
/** Shared singleton for IPC and tool handlers so undo patches and eviction stay unified. */
export function getSharedCocreationKernelService(): CocreationKernelService {
  return (sharedCocreationKernelService ??= createCocreationKernelService());
}
