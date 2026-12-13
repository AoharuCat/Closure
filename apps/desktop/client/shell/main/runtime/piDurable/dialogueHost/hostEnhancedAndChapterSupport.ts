import {
  evaluateNativePreflightSources,
  resolveNativeEnhancedClassificationPolicy,
  createNativeEnhancedClassification,
} from '../nativeEnhancedClassification';
import { chapterGoalLocator } from '../nativeEnhancedChapter';
import type { SolverVisibility } from '../nativeEnhancedVisibility';
import {
  prepareNativeEnhancedMedia,
  classifyNativeEnhancedInputMedia,
} from '../nativeEnhancedMedia';
import {
  type NativeEnhancedConversation,
  createNativeEnhancedConversation,
  type NativeEnhancedConversationReceipt,
} from '../nativeEnhancedConversation';
import {
  type NativeEnhancedResearchReportIntake,
  installNativeEnhancedResearchReportSchema,
  readNativeEnhancedResearchReportIntake,
} from '../nativeEnhancedResearchReport';
import { createNativeContentRatingStore } from '../nativeContentRatingStore';
import { withdrawStaleQueuedCompactions } from '../compactionInboxHygiene';
import { EnhancedHostStopError } from '@closure/desktop-agent';
import { nativeEnhancedBudgetInTx } from '../nativeEnhancedBudget';
import type {
  PiNativeEnhancedGoalRunInput,
  PiNativeEnhancedGoalRestorer,
  PiNativeEnhancedGoalConsumer,
} from '@closure/shared-contracts';
import {
  nativeEnhancedDecisionOperationId,
  type NativeEnhancedDecisionOriginal,
} from '../nativeEnhancedDecisionAdmission';
import {
  assertNativeEnhancedDecisionModelsCurrent,
  selectNativeDirectAssignments,
} from '../nativeEnhancedCapture';
import { readModelConfigFromDisk } from '../../../ipc/configIpc';
import {
  readNativeEnhancedGoalState,
  nativeEnhancedGoalId,
  type NativeEnhancedGoalState,
  nativeEnhancedGoalView,
} from '../nativeEnhancedGoalStore';
import {
  issueNativeEnhancedAttempt,
  nativeEnhancedRole,
  consumeNativeEnhancedAttempt,
} from '../nativeEnhancedAttempts';
import { readAtlasStepInTx } from '../../../atlas/agentOperationProof';
import { recordArcAuditRequestSchema } from '@closure/shared-contracts';
import {
  readNativeCompletedArcAuditInTx,
  assertNativeArcPublicationTarget,
} from '../nativeArcCompletion';
import { PLAN_MAX_OUTPUT } from '../chatgptPlanNative';
import { resolveProjectWorkIdentity } from '../../../fs/sourceObserver';
import { assertSourceUpdateFamilyRetiredInTx } from '../sourceUpdateResumeFacts';
import {
  isChapterFinalLandingReady,
  chapterFinalSourceText,
} from '@closure/shared-contracts/server';
import { publishWorldGenerationRequestSchema } from '@closure/shared-contracts';
import {
  MANUAL_CHAPTER_REVISION,
  readNativeManualChapterInTx,
  assertNativeManualChapterCurrentInTx,
} from '../nativeManualChapterAction';
import { readNativeSourceUpdateInTx } from '../sourceUpdateActions';
import { currentChainNodeScope } from '@closure/desktop-agent';
import {
  readNativeChapterAcceptedInputInTx,
  assertNativeChapterLedgerScope,
} from '../nativeChapterAcceptedInput';
import type { DiscussionExecutionBudget, DiscussionClaimOrigin } from '../workbenchDiscussionPlans';
import { assertWorkbenchInheritedEffect } from '../workbenchInheritance';
import { readNativeModelRetryCapture, MODEL_RETRY_REVISION } from '../nativeModelRetry';
import {
  qualifyNativeJsonCompletionAllowance,
  JSON_COMPLETION_ALLOWANCE_REVISION,
} from '../nativeJsonCompletion';
import {
  qualifyNativeMarkdownOutputAllocation,
  MARKDOWN_OUTPUT_ALLOCATION_REVISION,
} from '../nativeMarkdownOutputAllocation';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as yaml from 'yaml';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  PiNativeOperationRef,
  PiNativeToolExecute,
  PiNativeTurnInput,
  PiNativeUserContent,
  PiNativeHistoryMessage,
  Json,
  NativeDialoguePorts,
  PiAuthorityBinding,
  PiNativeLiveToolOccurrence,
  PiNativeOperationOneShotInput,
  PiNativePreparationOneShotInput,
  PiNativeOneShotInput,
  PiNativeOccurrenceContext,
} from '@closure/shared-contracts';
import {
  chapterRuleOverridesSchema,
  projectDocumentSchema,
  type PersistedContentRatingTag,
} from '@closure/shared-contracts';
import { resolveModel } from '../../../ipc/modelGatewayIpc';
import { normalizeProjectKey } from '../../../ipc/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../../../ipc/showcaseExecutionPolicy';
import { resolveEnhancedConfigForSessionTrack } from '../../../ipc/dualTrackShellHelpers';
import {
  type NativeOriginalRequestBookendInput,
  type NativeOriginalRequestBookend,
  captureNativeOriginalRequestRecord,
  type NativeOriginalRequestParent,
  captureNativeOriginalRequestParentRecord,
} from '../nativeOriginalRequestBookend';
import { isCliProtocol, cliObservedBudgetSchema } from '@closure/shared-contracts';
import {
  qualifyReadonlyWriterFailure,
  WRITER_READONLY_FALLBACK_REVISION,
} from '../nativeWriterReadonlyFallback';
import { THREE_TOOL_ERROR_ROUNDS } from '../toolErrorRounds';
import {
  parseNativeLiveToolOccurrence,
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  qualifyNativeConfiguredRoleToolProducer,
  qualifyNativeAcceptedToolProducer,
  readNativeCancelledChapterOwner,
  qualifyNativeUncancelledChapterToolProducer,
  type NativeLiveToolProducer,
} from '../nativeOriginalRequestWitness';
import {
  sameRunBudgetBindingBlock,
  isPlainObject,
  readRunBudgetFromBindingJson,
} from '../runBudget';
import {
  isAdmittedM2ReadonlyLoopRole,
  isStrictOneShotRole,
  isZeroToolIsolatedRole,
  parseNativeConfiguredRole,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  resolveConfiguredRoleSelection,
  type NativeOperationSnapshot,
  OPERATION_CALL_KEY_REVISION,
  type NativeConfiguredRole,
  VISION_ROLE_REVISION,
  OPERATION_LINEAGE_REVISION,
} from '../nativeOperation';
import {
  nativeSourceHash,
  assertNativeOperationToolsSettledInTx,
  type NativeToolProducer,
  nativeToolSessionId,
  parseNativeToolProducer,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeProfileAutoOperand,
  executeNativeOperationTool,
} from '../nativeOperationTool';
import {
  captureAuthorProfileTarget,
  qualifyAuthorProfileTarget,
} from '../../researchAuthor/authorProfileScope';
import { sanitizeProfileNoteLines } from '../../../ipc/toolHandlers/authorProfileHandlers';
import {
  createNativeChapterSourceValidator,
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS,
} from '../../nativeChapterSourceReceipt';
import { readNativePreparationFacts } from '../nativePreparationWitness';
import { canonicalJsonHash } from '../../storeRuntimeCore';
import { createNativeChapterCheckpointStore } from '../nativeChapterCheckpoint';
import {
  type NativeChapterAuthorContinuation,
  captureNativeChapterContinuationWitness,
  CHAPTER_AUTHOR_CONTINUATION,
} from '../nativeChapterAuthorContinuation';
import { isNeverAdmittedOperationMap } from '../nativeEmptyOperationMap';
import type { BetterSqliteTransactionContext } from '../sqliteAdapter';
import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import { resolveAssignmentProviderId, type GatewayModelHardLimits } from '../modelsGateway';
import { withNativeReadonlySnapshot } from '../nativeReadonlySnapshot';
import {
  captureNativeToolManifest as captureToolManifest,
  isNativeMentionInvocation,
} from '../nativeOperationTool';
import { readTurnControls } from '../piBlobStore';
import {
  assertConfiguredRoleControls,
  type ChapterAuthor,
  type ConfiguredOrigin,
  type EnhancedPreflightOutcome,
  exactToolSubset,
  isNativePermissionMode,
  liveNativeChapterChainChecks,
  nativeId,
  type NativeTurnControls,
  originalThinkingControl,
  permitsNativeMode,
  type ProjectDocument,
  type ProjectHostState,
  sessionRefusal,
  TURN_CONTROLS_REVISION,
  type TurnOutcome,
} from './typesAndGuards';
import type { HostKernel } from './hostKernel';

export function createHostEnhancedAndChapterSupport(deps: { kernel: HostKernel }) {
  const {
    actor,
    assertFrozenNativeParents,
    assertProject,
    chapterParentSourceGuards,
    characterGraphLifetime,
    enhancedPreflightChecks,
    enhancedPreflightConversations,
    enhancedPreflightOutcomes,
    exactOperationBindingInTx,
    externalTurns,
    late,
    mutable,
    now,
    operationCalls,
    options,
    projectOperationUsageInTx,
    projectPath,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    readOperationSourceReceiptsInTx,
    sourceUpdateClaimInTx,
    sourceValidators,
    toolOriginalRequests,
    toolSelections,
  } = deps.kernel;
  const enhancedGoalRestorers = new Map<
    PiNativeEnhancedGoalRunInput['family'],
    PiNativeEnhancedGoalRestorer
  >();
  const enhancedConversations = new WeakMap<
    ProjectHostState,
    Promise<NativeEnhancedConversation>
  >();
  const enhancedConversationHooks = new WeakMap<ProjectHostState, () => void>();
  const enhancedConversationIntakes = new Map<
    string,
    {
      ref: PiNativeEnhancedGoalRunInput['ref'];
      operation: PiNativeOperationRef;
      streamDeltas?: boolean;
    }
  >();
  const safetyRefusalFallbackConversations = new Set<string>();
  const deferredTurnFinishes = new Map<string, string>();
  const enhancedConversationService = (
    host: ProjectHostState,
  ): Promise<NativeEnhancedConversation> => {
    let opening = enhancedConversations.get(host);
    if (!opening) {
      opening = createNativeEnhancedConversation({
        transactionSyncQueued: (read) => host.runtime.adapter.transactionSyncQueued(read),
        appendBeforeCommitHook: (hook) => host.runtime.adapter.appendBeforeCommitHook(hook),
        qualifyInTx: (tx, operation) => {
          const original = exactOperationBindingInTx(host, tx, operation, 'history');
          let rootOperation = operation,
            root = original;
          while (root.snapshot.parentOperation) {
            rootOperation = root.snapshot.parentOperation.operation;
            root = exactOperationBindingInTx(host, tx, rootOperation, 'history');
          }
          if (
            !root.snapshot.enhancedGeneration ||
            !sameRunBudgetBindingBlock(original.rawBlock, root.rawBlock)
          )
            throw new Error('native-enhanced-conversation-original-mismatch');
          return { conversationId: original.conversationId, rootOperation };
        },
        releasedCandidateInTx: (tx, ref) => {
          exactOperationBindingInTx(host, tx, ref.operation, 'history');
          const goal = readNativeEnhancedGoalState(tx, ref)?.state;
          return goal?.completed && goal.publication.status === 'confirmed'
            ? goal.candidate?.hash
            : undefined;
        },
      }).then((service) => {
        let lastTotalChanges = -1;
        let lastIntakeSnapshot = '';
        enhancedConversationHooks.set(
          host,
          host.runtime.adapter.appendBeforeCommitHook((tx) => {
            if (enhancedConversationIntakes.size === 0) return;
            const totalChanges = tx.getSync<{ n: number }>('SELECT total_changes() AS n')?.n ?? -1;
            let intakeSnapshot = '';
            for (const [conversationId, intake] of enhancedConversationIntakes)
              intakeSnapshot += `${conversationId}:${intake.operation.originalRequestId};`;
            if (totalChanges === lastTotalChanges && intakeSnapshot === lastIntakeSnapshot) return;
            for (const [conversationId, intake] of enhancedConversationIntakes) {
              if (
                !tx.getSync(
                  'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                  conversationId,
                  intake.operation.originalRequestId,
                ) ||
                !tx.getSync(
                  'SELECT 1 FROM submissions WHERE conversation_id=? AND request_id=?',
                  Number(conversationId),
                  intake.operation.originalRequestId,
                )
              )
                continue;
              service.admitInTx(tx, intake);
            }
            lastTotalChanges = tx.getSync<{ n: number }>('SELECT total_changes() AS n')?.n ?? -1;
            lastIntakeSnapshot = intakeSnapshot;
          }),
        );
        return service;
      });
      enhancedConversations.set(host, opening);
    }
    return opening;
  };
  const isNativeSafetyRefusalText = (text: string | undefined): boolean => {
    if (!text) return false;
    return /\btavern-refusal-intercepted\b|\bPROHIBITED_CONTENT\b|\bIMAGE_SAFETY\b|\bcontent_filter\b|\bcontent_policy_violation\b|\bsafety[_\s-]*block(?:ed)?\b|\bsafety[_\s-]*refusal\b|\bblocked[_\s-]*(?:by|due\s+to|for)[_\s-]*safety\b|\bfiltered[_\s-]*by[_\s-]*safety\b|\bfinish[_\s-]*reason['":=\s]*safety\b|\bstop[_\s-]*reason['":=\s]*safety\b|\b(?:finishReason|stopReason|code|reason|status|category)['":=\s]+['"]?SAFETY['"]?(?:\b|$)|^SAFETY$|(?:400|bad\s*request)[\s\S]{0,160}\bsafety\b|\bsafety\b[\s\S]{0,160}(?:400|blocked|refusal|prohibited|filter|violation)/i.test(
      text,
    );
  };
  const isNativeSafetyRefusalAssistantMessage = (
    message: AssistantMessage | undefined,
  ): boolean => {
    if (!message || message.role !== 'assistant') return false;
    const stop = String(message.stopReason ?? '');
    if (/^(?:content_filter|safety|prohibited_content|image_safety)$/i.test(stop)) return true;
    if (stop === 'error' && isNativeSafetyRefusalText(message.errorMessage)) return true;
    const textParts = Array.isArray(message.content)
      ? message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('')
          .trim()
      : '';
    const hasTools =
      Array.isArray(message.content) && message.content.some((part) => part.type === 'toolCall');
    if (
      !textParts &&
      !hasTools &&
      (isNativeSafetyRefusalText(message.errorMessage) ||
        isNativeSafetyRefusalText(
          JSON.stringify((message as { diagnostics?: unknown }).diagnostics ?? []),
        ))
    )
      return true;
    return false;
  };
  const isNativeSafetyRefusalOutcome = async (
    host: ProjectHostState,
    conversationId: string,
    outcome: TurnOutcome,
  ): Promise<boolean> => {
    if (outcome.status === 'error') return isNativeSafetyRefusalText(outcome.error);
    if (outcome.status === 'completed' && outcome.answerEntryId !== undefined) {
      const raw = await host.runtime.adapter.get<{ record: string }>(
        'SELECT record FROM entries WHERE id=? AND conversation_id=?',
        Number(outcome.answerEntryId),
        Number(conversationId),
      );
      const message = raw
        ? (JSON.parse(raw.record)?.model?.[0] as AssistantMessage | undefined)
        : undefined;
      return isNativeSafetyRefusalAssistantMessage(message);
    }
    return false;
  };
  const readLatestChildAnswerEntryId = async (
    host: ProjectHostState,
    childConversationId: string,
    childRequestId: string,
  ): Promise<string | undefined> =>
    host.runtime.adapter.transactionSyncQueued((tx) => {
      const subRow = tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(childConversationId),
        childRequestId,
      );
      const sub = subRow ? (JSON.parse(subRow.record) as { answer?: unknown }) : undefined;
      if (typeof sub?.answer === 'number' && Number.isSafeInteger(sub.answer))
        return String(sub.answer);
      const rows = tx.allSync<{ record: string }>(
        'SELECT record FROM entries WHERE conversation_id=? ORDER BY id DESC LIMIT 16',
        Number(childConversationId),
      );
      for (const row of rows) {
        const entry = JSON.parse(row.record) as { id?: unknown; kind?: unknown };
        if (
          entry.kind === 'pi.assistant' &&
          typeof entry.id === 'number' &&
          Number.isSafeInteger(entry.id)
        )
          return String(entry.id);
      }
      return undefined;
    });
  const collectNativeProjectPreflightContext = (optionsForPreflight: {
    targetChapterId?: string;
    promptText?: string;
  }): {
    project?: ProjectDocument;
    projectYamlSha256?: string;
    targetChapterId?: string;
    targetChapterText?: string;
    writingRulesR18?: boolean;
    settingDocuments: readonly { settingId: string; content: string }[];
  } => {
    let project: ProjectDocument | undefined;
    let projectYamlSha256: string | undefined;
    const projectYamlPath = join(projectPath, 'project.yaml');
    if (existsSync(projectYamlPath)) {
      try {
        const rawText = readFileSync(projectYamlPath, 'utf8');
        projectYamlSha256 = createHash('sha256').update(rawText, 'utf8').digest('hex');
        const loaded = yaml.parse(rawText);
        const parsed = projectDocumentSchema.safeParse(loaded);
        if (parsed.success) {
          project = parsed.data;
        } else if (isPlainObject(loaded)) {
          const meta = isPlainObject(loaded.meta) ? loaded.meta : {};
          const brief = isPlainObject(loaded.creative_brief) ? loaded.creative_brief : undefined;
          const novel = isPlainObject(loaded.novel) ? loaded.novel : undefined;
          const chapters = Array.isArray(novel?.chapters)
            ? novel.chapters
                .filter(isPlainObject)
                .map((ch) => ({
                  id: typeof ch.id === 'string' ? ch.id : '',
                  title: typeof ch.title === 'string' ? ch.title : '',
                  sort_order: typeof ch.sort_order === 'number' ? ch.sort_order : 0,
                  status: 'draft' as const,
                  tags: Array.isArray(ch.tags)
                    ? ch.tags.filter((t): t is string => typeof t === 'string')
                    : [],
                  ...(isPlainObject(ch.content_rating)
                    ? { content_rating: ch.content_rating as unknown as PersistedContentRatingTag }
                    : {}),
                  sections: Array.isArray(ch.sections) ? (ch.sections as never) : [],
                }))
                .filter((ch) => ch.id.length > 0)
            : [];
          project = {
            meta: {
              id:
                typeof meta.id === 'string' && meta.id
                  ? meta.id
                  : '00000000-0000-0000-0000-000000000000',
              name: typeof meta.name === 'string' && meta.name ? meta.name : 'project',
              type: 'novel',
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
              version: 1,
              tags: Array.isArray(meta.tags)
                ? meta.tags.filter((t): t is string => typeof t === 'string')
                : [],
              ...(isPlainObject(meta.content_rating)
                ? { content_rating: meta.content_rating as unknown as PersistedContentRatingTag }
                : {}),
            },
            storyboard: { scenes: [], shots: [] },
            ...(brief
              ? {
                  creative_brief: {
                    genre_tags: Array.isArray(brief.genre_tags)
                      ? brief.genre_tags.filter((t): t is string => typeof t === 'string')
                      : [],
                  } as never,
                }
              : {}),
            ...(chapters.length ? { novel: { chapters } as never } : {}),
          } as unknown as ProjectDocument;
        }
      } catch {
        /* ignore unreadable project.yaml */
      }
    }
    const settingDocuments: { settingId: string; content: string }[] = [];
    const settingsDir = join(projectPath, 'settings');
    if (existsSync(settingsDir)) {
      try {
        for (const entry of readdirSync(settingsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
          const settingId = entry.name.slice(0, -3);
          const content = readFileSync(join(settingsDir, entry.name), 'utf8');
          settingDocuments.push({ settingId, content });
        }
      } catch {
        /* ignore unreadable settings dir */
      }
    }
    let resolvedTargetId = optionsForPreflight.targetChapterId;
    if (!resolvedTargetId && optionsForPreflight.promptText && project?.novel?.chapters) {
      const text = optionsForPreflight.promptText;
      const mentioned = project.novel.chapters.find(
        (ch) =>
          (ch.id && text.includes(ch.id)) ||
          (ch.title && ch.title.trim().length > 0 && text.includes(ch.title)),
      );
      if (mentioned) resolvedTargetId = mentioned.id;
    }
    let targetChapterText: string | undefined;
    if (resolvedTargetId) {
      const chapterEntry = project?.novel?.chapters?.find((ch) => ch.id === resolvedTargetId);
      const relFile =
        chapterEntry?.sections?.[0]?.content_file ?? `chapters/${resolvedTargetId}.md`;
      const absFile = resolve(projectPath, relFile);
      if (existsSync(absFile)) {
        try {
          targetChapterText = readFileSync(absFile, 'utf8');
        } catch {
          /* ignore */
        }
      }
    }
    let writingRulesR18 = false;
    if (!isShowcaseSandboxTarget(projectPath)) {
      const trackDecision = resolveProjectEffectiveRatingTrack(
        projectPath,
        resolvedTargetId ? { targetChapterId: resolvedTargetId } : undefined,
      );
      if (trackDecision.allowAdult) {
        writingRulesR18 = true;
      } else if (
        trackDecision.source === 'fail_closed' &&
        trackDecision.track === 'all_ages' &&
        resolvedTargetId
      ) {
        // Legacy project without explicit bookDistributionProfile: preserve B-01 chapter-override fallback;
        // explicit public_serialized / dual_track_public / showcase projects stay strictly Fail-Closed.
        const chapterOverridesPath = join(settingsDir, 'chapter-rule-overrides.json');
        if (existsSync(chapterOverridesPath)) {
          try {
            const rawOverrides = JSON.parse(readFileSync(chapterOverridesPath, 'utf8')) as unknown;
            const candidateMap = isPlainObject(rawOverrides)
              ? isPlainObject(rawOverrides.overrides)
                ? rawOverrides.overrides
                : rawOverrides
              : undefined;
            const rawTarget = candidateMap ? candidateMap[resolvedTargetId] : undefined;
            if (rawTarget !== undefined) {
              const parsedOverride = chapterRuleOverridesSchema.safeParse(rawTarget);
              const parsedMode = parsedOverride.success
                ? parsedOverride.data.distributionPolicy?.distributionMode
                : undefined;
              const rawPolicy =
                isPlainObject(rawTarget) && isPlainObject(rawTarget.distributionPolicy)
                  ? rawTarget.distributionPolicy
                  : undefined;
              const rawMode =
                parsedMode ??
                rawPolicy?.distributionMode ??
                (isPlainObject(rawTarget) ? rawTarget.distributionMode : undefined);
              if (rawMode === 'internal_unlocked') writingRulesR18 = true;
            }
          } catch {
            /* ignore unreadable chapter-rule-overrides.json */
          }
        }
        if (!writingRulesR18 && project?.novel?.chapters) {
          const chapterEntry = project.novel.chapters.find((ch) => ch.id === resolvedTargetId) as
            | Record<string, unknown>
            | undefined;
          const chMode = chapterEntry?.distribution_mode ?? chapterEntry?.distributionMode;
          if (chMode === 'internal_unlocked') writingRulesR18 = true;
        }
      }
    }
    return {
      ...(project ? { project } : {}),
      ...(projectYamlSha256 ? { projectYamlSha256 } : {}),
      ...(resolvedTargetId ? { targetChapterId: resolvedTargetId } : {}),
      ...(targetChapterText !== undefined ? { targetChapterText } : {}),
      ...(writingRulesR18 ? { writingRulesR18: true } : {}),
      settingDocuments,
    };
  };
  const restoreEnhancedDialogue = async (
    host: ProjectHostState,
    input: Omit<PiNativeEnhancedGoalRunInput, 'abort' | 'validateSource'>,
    signal: AbortSignal,
    tools: {
      executeTool: PiNativeToolExecute;
      resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
      prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
      onEvent?: PiNativeTurnInput['onEvent'];
    },
    initialOutcome?: TurnOutcome,
    restoreOpts?: { emitPublishedAssistant?: boolean },
  ) => {
    const research = input.family === 'research';
    if (
      (input.family !== 'chat' && !research) ||
      input.role !== (research ? 'researcher-agent' : 'dialogue-root') ||
      input.ref.goalKey !==
        `${research ? 'research' : 'dialogue'}:${input.ref.operation.originalRequestId}`
    )
      throw new Error('native-enhanced-dialogue-locator-invalid');
    const service = await enhancedConversationService(host);
    const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const root = exactOperationBindingInTx(host, tx, input.ref.operation, 'history');
      if (
        root.snapshot.rootKind !== (research ? 'child' : 'session') ||
        root.snapshot.rootSource !== (research ? 'research-dispatch' : 'dialogue') ||
        !root.snapshot.enhancedGeneration
      )
        throw new Error('native-enhanced-dialogue-original-unavailable');
      const frozen = JSON.parse(
        root.revisions['closure.enhanced-original-input'] ?? 'null',
      ) as unknown;
      if (
        !isPlainObject(frozen) ||
        typeof frozen.systemPrompt !== 'string' ||
        !Array.isArray(frozen.history) ||
        (typeof frozen.content !== 'string' && !Array.isArray(frozen.content))
      )
        throw new Error('native-enhanced-dialogue-input-unavailable');
      return {
        ...root,
        frozen: frozen as {
          systemPrompt: string;
          content: PiNativeUserContent;
          history: readonly PiNativeHistoryMessage[];
        },
        selection: parseNativeConfiguredRole(root.snapshot.roles[input.role]),
      };
    });
    const source =
      original.revisions.native_chapter_source_basis === undefined
        ? undefined
        : await createNativeChapterSourceValidator({
            projectPath,
            operation: input.ref.operation,
            readOriginalSourceRevisions: async ({ operation }) =>
              host.runtime.adapter.transactionSyncQueued(
                (tx) => exactOperationBindingInTx(host, tx, operation, 'history').revisions,
              ),
            readReceipts: async ({ operation, expectedSourceRevisions }) =>
              host.runtime.adapter.transactionSyncQueued((tx) =>
                readOperationSourceReceiptsInTx(host, tx, operation, expectedSourceRevisions),
              ),
          });
    const validateSource = async () => {
      signal.throwIfAborted();
      await source?.validateSource();
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        const current = exactOperationBindingInTx(host, tx, input.ref.operation, 'history');
        const verdict = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          current.conversationId,
          { actor, expectedProjectPath: projectPath },
        );
        if (!verdict.ok) throw new Error(`native-enhanced-dialogue-${verdict.code}`);
        if (
          current.revisions['closure.enhanced-original-input'] !==
            original.revisions['closure.enhanced-original-input'] ||
          nativeSourceHash(current.snapshot) !== nativeSourceHash(original.snapshot)
        )
          throw new Error('native-enhanced-dialogue-original-changed');
      });
    };
    const conversation = await host.runtime.harness.conversation(
      nativeId(original.conversationId) as ConversationId,
      host.context,
    );
    if (!conversation) throw new Error('native-enhanced-dialogue-conversation-unavailable');
    let first = initialOutcome;
    const publicationMessage = async (
      data: Readonly<Record<string, Json>>,
      candidateSha256: string,
    ): Promise<AssistantMessage> => {
      if (
        Object.keys(data).length !== 1 ||
        typeof data.content !== 'string' ||
        nativeSourceHash(data) !== candidateSha256
      )
        throw new Error('native-enhanced-dialogue-candidate-invalid');
      const state = await host.runtime.adapter.transactionSyncQueued(
        (tx) => readNativeEnhancedGoalState(tx, input.ref)?.state,
      );
      if (
        !state?.candidate ||
        state.candidate.hash !== candidateSha256 ||
        state.publication.status !== 'dispatching'
      )
        throw new Error('native-enhanced-dialogue-candidate-not-dispatching');
      if (!state.engine) {
        const staged = await service.stage({
          ref: input.ref,
          operation: state.decisionOriginal ?? input.ref.operation,
        });
        if (staged.candidateSha256 !== candidateSha256)
          throw new Error('native-enhanced-dialogue-candidate-source-mismatch');
        return staged.message;
      }
      // Published text comes from actual workspace data with same-goal write_data metadata.
      const sessionId = `enhanced-tvd:${nativeEnhancedGoalId(input.ref)}:${state.solverAttempts}`;
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const operation = { projectPath, sessionId, originalRequestId: `${sessionId}:fresh` };
        const member = exactOperationBindingInTx(host, tx, operation, 'history');
        const origin = JSON.parse(
          member.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
        ) as ConfiguredOrigin;
        if (
          origin.kind !== 'operation' ||
          origin.enhanced?.phase !== 'tvd' ||
          nativeSourceHash(origin.enhanced.ref) !== nativeSourceHash(input.ref) ||
          !sameRunBudgetBindingBlock(member.rawBlock, original.rawBlock)
        )
          throw new Error('native-enhanced-dialogue-workspace-source-unavailable');
        const entries = tx.allSync<{ record: string }>(
          'SELECT record FROM entries WHERE conversation_id=? ORDER BY id DESC',
          Number(member.conversationId),
        );
        for (const row of entries) {
          const entry = JSON.parse(row.record);
          if (entry.kind !== 'pi.assistant' || !entry.byTaskId) continue;
          const message = entry.model?.[0] as AssistantMessage | undefined;
          if (
            message?.role !== 'assistant' ||
            !message.content.some(
              (part) =>
                part.type === 'toolCall' &&
                part.name === 'tvd_write_data' &&
                nativeSourceHash(part.arguments.data) === candidateSha256,
            )
          )
            continue;
          const task = JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', entry.byTaskId)
              ?.record ?? 'null',
          );
          if (
            task?.kind !== 'pi.generation' ||
            String(task.conversationId) !== member.conversationId
          )
            throw new Error('native-enhanced-dialogue-workspace-task-mismatch');
          const { errorMessage: _error, ...metadata } = message;
          return {
            ...metadata,
            content: [{ type: 'text' as const, text: data.content as string }],
            stopReason: 'stop' as const,
          };
        }
        throw new Error('native-enhanced-dialogue-workspace-message-unavailable');
      });
    };
    const receipt = (value: Json): NativeEnhancedConversationReceipt | undefined => {
      if (
        !isPlainObject(value) ||
        value.kind !== 'native-enhanced-conversation-publication' ||
        value.version !== 1 ||
        nativeSourceHash(value.ref) !== nativeSourceHash(input.ref)
      )
        return undefined;
      return value as unknown as NativeEnhancedConversationReceipt;
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      executeTool: tools.executeTool,
      resolveTools: tools.resolveTools,
      ...(tools.prepareSolverTools ? { prepareSolverTools: tools.prepareSolverTools } : {}),
      async normal(attempt) {
        if (first) {
          const outcome = first;
          first = undefined;
          if (outcome.status === 'aborted') throw new EnhancedHostStopError({ kind: 'cancelled' });
          if (await isNativeSafetyRefusalOutcome(host, original.conversationId, outcome)) {
            return Object.assign({ kind: 'failed' as const }, { safetyRefusal: true as const });
          }
          if (outcome.status !== 'completed')
            throw new Error(outcome.error ?? 'native-enhanced-dialogue-normal-failed');
          const staged = await service.stage({ ref: input.ref, operation: input.ref.operation });
          return { kind: 'candidate', data: staged.data, operation: input.ref.operation };
        }
        const state = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, input.ref)?.state,
        );
        const ordinal = state?.normalAttempts ?? 1;
        const childSessionId = `enhanced-dialogue:${nativeEnhancedGoalId(input.ref)}:${ordinal}`;
        const token =
          attempt.attempt ??
          issueNativeEnhancedAttempt({
            version: 1,
            ref: input.ref,
            role: input.role,
            phase: 'normal',
          });
        await validateSource();
        const visible = exactToolSubset(
          original.selection.toolCandidates ?? [],
          await tools.resolveTools(),
        );
        const selected = nativeEnhancedRole(
          original.selection,
          original.snapshot.enhancedGeneration!,
          consumeNativeEnhancedAttempt(token, input.ref.operation, input.role),
          readModelConfigFromDisk(),
        );
        const isDirectMode =
          input.forceDirect === true ||
          original.snapshot.enhancedGeneration?.config.executionMode === 'tagged-direct' ||
          !original.snapshot.enhancedGeneration?.evaluator;
        if (
          tools.onEvent &&
          (selected.modelRef.keyId !== original.selection.modelRef.keyId ||
            selected.modelRef.modelId !== original.selection.modelRef.modelId)
        ) {
          tools.onEvent({
            kind: 'model_fallback',
            from: original.selection.modelRef,
            to: selected.modelRef,
            reason: isDirectMode ? 'enhanced-tagged-direct' : 'enhanced-tagged-retry',
            attempt: ordinal,
          });
          tools.onEvent({ kind: 'model_selected', modelRef: selected.modelRef });
        }
        const shouldStreamDirect =
          Boolean(tools.onEvent) && (attempt.strategy === 'normal' || isDirectMode);
        const externalMode = isCliProtocol(
          (options.resolveExternalModel ?? resolveModel)(selected.modelRef).protocol,
        )
          ? ('closure-tools' as const)
          : undefined;
        const answer = await late.ports.runNativeChild(
          {
            projectPath,
            parentSessionId: input.ref.operation.sessionId,
            childSessionId,
            requestId: `${childSessionId}:normal`,
            role: input.role,
            systemPrompt: original.frozen.systemPrompt,
            taskPrompt: typeof original.frozen.content === 'string' ? original.frozen.content : '',
            operation: {
              ref: input.ref.operation,
              role: input.role,
              enhancedAttempt: token,
              source: 'enhanced-dialogue-normal',
              invocationKey: nativeEnhancedGoalId(input.ref),
              attempt: ordinal,
              localRoot: true,
              validateSource,
            },
            tools: visible,
            toolCandidates: original.selection.toolCandidates ?? [],
            resolveTools: tools.resolveTools,
            permissionMode: original.selection.permissionMode ?? 'readonly',
            maxRounds: original.selection.maxRounds ?? 16,
            ...(shouldStreamDirect
              ? {
                  onEvent: (event) => {
                    if (
                      event.kind === 'delta' ||
                      event.kind === 'assistant_start' ||
                      event.kind === 'model_selected' ||
                      event.kind === 'model_fallback'
                    )
                      tools.onEvent!(event);
                  },
                }
              : {}),
            ...(externalMode === undefined ? {} : { externalMode }),
            abort: signal,
          },
          tools.executeTool,
        );
        if (answer.status === 'aborted') throw new EnhancedHostStopError({ kind: 'cancelled' });
        if (answer.status !== 'completed') throw new Error(answer.error);
        if (!answer.operation)
          throw new Error('native-enhanced-dialogue-normal-operation-unavailable');
        const childConvId = answer.nativeConversationId;
        if (childConvId) {
          const childAnswerEntryId = await readLatestChildAnswerEntryId(
            host,
            childConvId,
            `${childSessionId}:normal`,
          );
          if (
            await isNativeSafetyRefusalOutcome(host, childConvId, {
              status: 'completed',
              answerEntryId: childAnswerEntryId,
            })
          ) {
            await host.runtime.adapter.transactionSyncQueued((tx) =>
              service.admitInTx(tx, { ref: input.ref, operation: answer.operation! }),
            );
            return Object.assign({ kind: 'failed' as const }, { safetyRefusal: true as const });
          }
        }
        const staged = await service.stage({ ref: input.ref, operation: answer.operation });
        if (
          !staged.data.content.trim() &&
          isNativeSafetyRefusalText(JSON.stringify(staged.message))
        ) {
          return Object.assign({ kind: 'failed' as const }, { safetyRefusal: true as const });
        }
        return { kind: 'candidate', data: staged.data, operation: answer.operation };
      },
      async publish({ data, candidateSha256 }) {
        await validateSource();
        const message = await publicationMessage(data, candidateSha256);
        const previous = await host.runtime.adapter.transactionSyncQueued(
          (tx) =>
            readNativeEnhancedGoalState(tx, input.ref)?.state.publicationHistory?.at(-1)?.receipt,
        );
        const prior = previous === undefined ? undefined : receipt(previous);
        if (previous !== undefined && !prior)
          throw new Error('native-enhanced-dialogue-previous-receipt-invalid');
        await withdrawStaleQueuedCompactions(host.runtime, conversation.id, host.context, now());
        const published = await service.publish(
          {
            ref: input.ref,
            data: { content: data.content as string },
            candidateSha256,
            message,
            ...(prior ? { previousReceipt: prior } : {}),
          },
          conversation,
          host.context,
        );
        if (published.status !== 'confirmed')
          throw new Error('native-enhanced-dialogue-publication-unknown', {
            cause: published.cause,
          });
        if (restoreOpts?.emitPublishedAssistant && tools.onEvent) {
          const providerKeyId =
            typeof message.provider === 'string'
              ? message.provider.replace(/::bg$/, '')
              : original.selection.modelRef.keyId;
          tools.onEvent({
            kind: 'assistant',
            messageId: `pi@${published.receipt.entryId}`,
            nativeEntryId: String(published.receipt.entryId),
            text: data.content as string,
            toolCalls: [],
            modelRef: {
              keyId: providerKeyId,
              modelId: message.model || original.selection.modelRef.modelId,
            },
            stopReason: message.stopReason,
          });
        }
        return published.receipt as unknown as Json;
      },
      async validatePublished({ data, receipt: value }) {
        const actual = receipt(value);
        if (!actual) return false;
        const result = await service.readPublication({
          ref: input.ref,
          candidateSha256: nativeSourceHash(data),
          receipt: actual,
        });
        return result.status === 'confirmed';
      },
      async reconcilePublication({ candidateSha256 }) {
        const result = await service.readPublication({ ref: input.ref, candidateSha256 });
        return result.status === 'confirmed'
          ? { status: 'confirmed', receipt: result.receipt as unknown as Json }
          : { status: 'unknown' };
      },
      async preparePublishedRevision({ candidateSha256, receipt: value }) {
        const actual = receipt(value);
        return (
          !!actual &&
          (await service.preparePublishedRevision({
            ref: input.ref,
            candidateSha256,
            receipt: actual,
          }))
        );
      },
    };
    await validateSource();
    return {
      validateSource,
      consumer,
      modelRef: original.selection.modelRef,
      readSourceAssistant: (sourceMessageId: string) =>
        late.ports.readNativeOperationAssistantText!({
          operation: input.ref.operation,
          sourceMessageId,
        }),
    };
  };
  type ResearchReportRunner = Parameters<
    NonNullable<NativeDialoguePorts['runNativeEnhancedResearchReport']>
  >[1];
  const researchReportInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    intake: NativeEnhancedResearchReportIntake,
  ) => {
    const root = exactOperationBindingInTx(host, tx, intake.ref.operation, 'history');
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      root.conversationId,
      intake.ref.operation.originalRequestId,
    );
    if (
      !root.snapshot.enhancedGeneration ||
      !root.snapshot.roles['research-report'] ||
      !binding ||
      nativeSourceHash(JSON.parse(binding.binding_json)) !== intake.bindingSha256 ||
      intake.ref.goalKey !== `research-report:${nativeSourceHash(intake.occurrence)}`
    )
      throw new Error('native-enhanced-research-report-original-changed');
    const assistant = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=?',
        Number(intake.occurrence.sourceMessageId.slice(3)),
      )?.record ?? 'null',
    );
    const call = assistant?.model?.[0]?.content?.filter(
      (part: { type: string }) => part.type === 'toolCall',
    )[intake.occurrence.callIndex];
    if (
      assistant?.kind !== 'pi.assistant' ||
      String(assistant.conversationId) !== root.conversationId ||
      call?.name !== 'dispatch_researcher' ||
      call.id !== intake.occurrence.callId ||
      nativeSourceHash(call.arguments) !== nativeSourceHash(intake.params)
    )
      throw new Error('native-enhanced-research-report-occurrence-changed');
    return root;
  };
  const restoreResearchReport = async (
    host: ProjectHostState,
    input: Omit<PiNativeEnhancedGoalRunInput, 'abort' | 'validateSource'>,
    signal: AbortSignal,
    runner: ResearchReportRunner,
  ) => {
    if (
      input.family !== 'research' ||
      input.role !== 'research-report' ||
      input.fields.length !== 1 ||
      input.fields[0]?.name !== 'content' ||
      input.fields[0]?.type !== 'string' ||
      input.materials.length !== 0
    )
      throw new Error('native-enhanced-research-report-locator-invalid');
    const intake = await host.runtime.adapter.transactionSyncQueued((tx) => {
      installNativeEnhancedResearchReportSchema(tx);
      const saved = readNativeEnhancedResearchReportIntake(tx, input.ref);
      if (!saved || nativeSourceHash(saved.occurrence) !== nativeSourceHash(input.toolOccurrence))
        throw new Error('native-enhanced-research-report-intake-unavailable');
      researchReportInTx(host, tx, saved);
      return saved;
    });
    const validateSource = async () => {
      signal.throwIfAborted();
      await host.runtime.adapter.transactionSyncQueued((tx) =>
        researchReportInTx(host, tx, intake),
      );
    };
    const root = await host.runtime.adapter.transactionSyncQueued((tx) =>
      researchReportInTx(host, tx, intake),
    );
    const service = await enhancedConversationService(host);
    const conversation = await host.runtime.harness.conversation(
      nativeId(root.conversationId) as ConversationId,
      host.context,
    );
    if (!conversation) throw new Error('native-enhanced-research-report-conversation-unavailable');
    const receipt = (value: Json): NativeEnhancedConversationReceipt | undefined =>
      isPlainObject(value) &&
      value.kind === 'native-enhanced-conversation-publication' &&
      value.version === 1 &&
      nativeSourceHash(value.ref) === nativeSourceHash(input.ref)
        ? (value as unknown as NativeEnhancedConversationReceipt)
        : undefined;
    const consumer: PiNativeEnhancedGoalConsumer = {
      executeTool: runner.executeTool,
      resolveTools: runner.resolveTools,
      ...(runner.prepareSolverTools ? { prepareSolverTools: runner.prepareSolverTools } : {}),
      async normal(attempt) {
        await validateSource();
        const selected = attempt.attempt
          ? consumeNativeEnhancedAttempt(attempt.attempt, input.ref.operation, input.role)
          : { version: 1 as const, ref: input.ref, role: input.role, phase: 'normal' as const };
        const answer = await runner.normal({
          strategy: attempt.strategy,
          attempts: {
            'search-boost-searcher-agent': issueNativeEnhancedAttempt({
              ...selected,
              role: 'search-boost-searcher-agent',
            }),
            'search-boost-summarizer-agent': issueNativeEnhancedAttempt({
              ...selected,
              role: 'search-boost-summarizer-agent',
            }),
          },
        });
        await validateSource();
        if (answer.kind === 'candidate') {
          if (!answer.operation)
            throw new Error('native-enhanced-research-report-member-unavailable');
          await host.runtime.adapter.transactionSyncQueued((tx) => {
            const member = exactOperationBindingInTx(host, tx, answer.operation!, 'history');
            const origin = JSON.parse(
              member.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
            ) as ConfiguredOrigin;
            if (
              member.snapshot.rootSource !== 'research-report-member' ||
              origin.kind !== 'operation' ||
              !origin.enhanced ||
              nativeSourceHash(origin.enhanced.ref) !== nativeSourceHash(input.ref) ||
              !sameRunBudgetBindingBlock(member.rawBlock, root.rawBlock)
            )
              throw new Error('native-enhanced-research-report-member-mismatch');
          });
          await service.stage({ ref: input.ref, operation: answer.operation });
        }
        return answer;
      },
      async publish({ data, candidateSha256 }) {
        await validateSource();
        const state = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, input.ref)?.state,
        );
        if (
          state?.publication.status !== 'dispatching' ||
          state.candidate?.hash !== candidateSha256 ||
          typeof data.content !== 'string' ||
          Object.keys(data).length !== 1
        )
          throw new Error('native-enhanced-research-report-candidate-not-dispatching');
        const previous = state.publicationHistory?.at(-1)?.receipt;
        const prior = previous === undefined ? undefined : receipt(previous);
        if (previous !== undefined && !prior)
          throw new Error('native-enhanced-research-report-previous-receipt-invalid');
        await withdrawStaleQueuedCompactions(host.runtime, conversation.id, host.context, now());
        const published = await service.publish(
          {
            ref: input.ref,
            data: { content: data.content },
            candidateSha256,
            publication: 'tool-report',
            ...(prior ? { previousReceipt: prior } : {}),
          },
          conversation,
          host.context,
        );
        if (published.status !== 'confirmed')
          throw new Error('native-enhanced-research-report-publication-unknown', {
            cause: published.cause,
          });
        return published.receipt as unknown as Json;
      },
      async validatePublished({ data, receipt: value }) {
        const actual = receipt(value);
        return (
          !!actual &&
          (
            await service.readPublication({
              ref: input.ref,
              candidateSha256: nativeSourceHash(data),
              receipt: actual,
            })
          ).status === 'confirmed'
        );
      },
      async reconcilePublication({ candidateSha256 }) {
        const actual = await service.readPublication({ ref: input.ref, candidateSha256 });
        return actual.status === 'confirmed'
          ? { status: 'confirmed', receipt: actual.receipt as unknown as Json }
          : { status: 'unknown' };
      },
      async preparePublishedRevision({ candidateSha256, receipt: value }) {
        const actual = receipt(value);
        return (
          !!actual &&
          service.preparePublishedRevision({ ref: input.ref, candidateSha256, receipt: actual })
        );
      },
    };
    return { validateSource, consumer };
  };
  const enhancedForceEffectiveRefs = new Set<string>();
  const enhancedInitialOutcomeRefs = new Set<string>();
  const prepareEnhancedDialoguePreflight = async (
    host: ProjectHostState,
    conversationId: string,
    ref: PiNativeEnhancedGoalRunInput['ref'],
    capture: NonNullable<NativeOperationSnapshot['enhancedGeneration']>,
    promptPlainText: string,
    signal: AbortSignal,
  ): Promise<{
    shouldEnterEnhanced: () => boolean;
    forceEffective: () => boolean;
    cleanup: () => void;
  }> => {
    const goalKeyHash = nativeSourceHash(ref);
    const service = await enhancedConversationService(host);
    const savedGoal = await host.runtime.adapter.transactionSyncQueued(
      (tx) => readNativeEnhancedGoalState(tx, ref)?.state,
    );
    let triggered = false;
    let effectiveShortCircuit = false;
    const cleanup = (): void => {
      enhancedPreflightChecks.delete(conversationId);
      enhancedPreflightConversations.delete(conversationId);
      enhancedPreflightOutcomes.delete(goalKeyHash);
    };
    const handle = {
      shouldEnterEnhanced: () => triggered,
      forceEffective: () => effectiveShortCircuit,
      cleanup,
    };
    if (savedGoal) {
      triggered = true;
      effectiveShortCircuit = savedGoal.effective;
      enhancedConversationIntakes.set(conversationId, { ref, operation: ref.operation });
      enhancedPreflightConversations.add(conversationId);
      return handle;
    }
    const preflightContext = collectNativeProjectPreflightContext({ promptText: promptPlainText });
    const { config: effectiveConfig } = resolveEnhancedConfigForSessionTrack(
      projectPath,
      capture.config,
      {
        sessionId: ref.operation.sessionId,
        writingRulesR18: preflightContext.writingRulesR18 === true,
      },
    );
    const store = createNativeContentRatingStore((fn) =>
      host.runtime.adapter.transactionSyncQueued(fn),
    );
    const preflight = await evaluateNativePreflightSources({
      config: effectiveConfig,
      ...preflightContext,
      store,
    });
    if (effectiveConfig.manualEnabled || preflight.shortCircuitEffective) {
      triggered = true;
      effectiveShortCircuit = true;
      enhancedConversationIntakes.set(conversationId, { ref, operation: ref.operation });
      enhancedPreflightConversations.add(conversationId);
      return handle;
    }
    const automatic =
      (effectiveConfig.sexAuto.enabled || effectiveConfig.violenceAuto.enabled) &&
      Boolean(capture.classifier);
    if (!automatic) return handle;
    enhancedPreflightChecks.set(conversationId, async () => {
      const divertToEnhanced = async (outcome: EnhancedPreflightOutcome): Promise<void> => {
        triggered = true;
        if (outcome.kind === 'verdict' && outcome.verdict.effective && !outcome.verdict.pending) {
          effectiveShortCircuit = true;
        }
        enhancedPreflightOutcomes.set(goalKeyHash, outcome);
        enhancedConversationIntakes.set(conversationId, { ref, operation: ref.operation });
        await host.runtime.adapter.transactionSyncQueued((tx) =>
          service.admitInTx(tx, { ref, operation: ref.operation }),
        );
        enhancedPreflightConversations.add(conversationId);
      };
      try {
        const current = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const root = exactOperationBindingInTx(host, tx, ref.operation, true);
          const verdict = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            root.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!verdict.ok) throw new Error(`native-enhanced-${verdict.code}`);
          const original = root.revisions['closure.enhanced-original-input'];
          if (!original) throw new Error('native-enhanced-original-input-unavailable');
          return { root, original, cancelGeneration: verdict.binding.cancelGeneration };
        });
        const media = prepareNativeEnhancedMedia({
          projectPath,
          sessionId: ref.operation.sessionId,
          original: current.original,
        });
        const localRuntime = options.resolveLocalDecisionRuntime
          ? options.resolveLocalDecisionRuntime()
          : options.localDecisionRuntime;
        const classificationPolicy =
          options.enhancedClassificationPolicy ??
          resolveNativeEnhancedClassificationPolicy({
            capture,
            accessScopeKey: nativeSourceHash({ projectPath }),
            ...(localRuntime ? { localRuntime } : {}),
          });
        const assertPreflightCurrent = async () => {
          signal.throwIfAborted();
          media.assertCurrent();
        };
        const executePreflightDecision = (
          request: import('@closure/shared-contracts').DecisionRequest,
        ) =>
          late.ports.runNativeEnhancedDecision!({
            operation: ref.operation,
            request,
            abort: signal,
            validateSource: assertPreflightCurrent,
          });
        const tempState = {
          ref,
          effective: false,
          originalMediaRatings: [] as NonNullable<NativeEnhancedGoalState['originalMediaRatings']>,
        } as unknown as NativeEnhancedGoalState;
        const mediaVerdict = await classifyNativeEnhancedInputMedia({
          state: tempState,
          media,
          capture,
          originalSha256: nativeSourceHash(current.original),
          cancelGeneration: current.cancelGeneration,
          policyIdentity: classificationPolicy && nativeSourceHash(classificationPolicy),
          ...(classificationPolicy ? { policy: classificationPolicy } : {}),
          ...(localRuntime ? { localRuntime } : {}),
          assertCurrent: assertPreflightCurrent,
          executeDecision: executePreflightDecision,
        });
        if (mediaVerdict.effective || mediaVerdict.pending) {
          await divertToEnhanced({
            kind: 'verdict',
            verdict: {
              effective: mediaVerdict.effective,
              pending: mediaVerdict.pending,
              references: [...preflight.reusedReferences, ...mediaVerdict.references],
            },
            ...(tempState.originalMediaRatings?.length
              ? { originalMediaRatings: tempState.originalMediaRatings }
              : {}),
          });
          return;
        }
        const classification = createNativeEnhancedClassification({
          capture,
          operation: {
            operationId: nativeEnhancedDecisionOperationId(current.root.rawBlock),
            budgetRef: current.root.rawBlock.budgetRef,
            cancelGeneration: current.cancelGeneration,
            signal,
          },
          store,
          executeDecision: executePreflightDecision,
          materials: preflight.remainingMaterials,
          exemptedSafeSources:
            preflight.exemptedSafeSources + media.images.length + (media.texts?.length ?? 0),
          reusedReferences: preflight.reusedReferences,
          allowReusableSourceCache: true,
          ...(localRuntime ? { localRuntime } : {}),
          policy: classificationPolicy,
          assertCurrent: assertPreflightCurrent,
          proofPayload: async (proof) => {
            await assertPreflightCurrent();
            if (
              !capture.classifier ||
              nativeSourceHash(proof.selection) !== nativeSourceHash(capture.classifier) ||
              !classificationPolicy ||
              nativeSourceHash(proof.policy) !== nativeSourceHash(classificationPolicy)
            ) {
              return false;
            }
            if (proof.kind === 'prompt') return proof.promptText === media.text;
            return false;
          },
        });
        const contentVerdict = await classification(tempState);
        const combined = {
          effective: mediaVerdict.effective || contentVerdict.effective,
          pending: contentVerdict.pending,
          references: [...mediaVerdict.references, ...contentVerdict.references],
        };
        if (combined.effective || combined.pending) {
          await divertToEnhanced({
            kind: 'verdict',
            verdict: combined,
            ...(tempState.originalMediaRatings?.length
              ? { originalMediaRatings: tempState.originalMediaRatings }
              : {}),
          });
        }
      } catch (cause) {
        if (signal.aborted) throw cause;
        await divertToEnhanced({ kind: 'error', error: cause });
      }
    });
    return {
      shouldEnterEnhanced: () => triggered,
      forceEffective: () => effectiveShortCircuit,
      cleanup,
    };
  };
  const releaseEnhancedDialogue = async (
    host: ProjectHostState,
    ref: PiNativeEnhancedGoalRunInput['ref'],
    family: 'chat' | 'research',
    signal: AbortSignal,
    tools: {
      executeTool: PiNativeToolExecute;
      resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
      prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
      onEvent?: PiNativeTurnInput['onEvent'];
    },
    outcome?: TurnOutcome,
    optionsForRelease?: { forceEffective?: boolean },
  ) => {
    const descriptor = {
      ref,
      family,
      role: family === 'research' ? 'researcher-agent' : 'dialogue-root',
      fields: [{ name: 'content', type: 'string' as const }],
      materials: [],
    };
    const restored = await restoreEnhancedDialogue(host, descriptor, signal, tools, outcome);
    const goalKeyHash = nativeSourceHash(ref);
    if (optionsForRelease?.forceEffective) enhancedForceEffectiveRefs.add(goalKeyHash);
    if (outcome !== undefined) enhancedInitialOutcomeRefs.add(goalKeyHash);
    let goal: Awaited<ReturnType<NonNullable<NativeDialoguePorts['runNativeEnhancedGoal']>>>;
    try {
      goal = await late.ports.runNativeEnhancedGoal!(
        { ...descriptor, abort: signal, validateSource: restored.validateSource },
        restored.consumer,
      );
    } finally {
      enhancedForceEffectiveRefs.delete(goalKeyHash);
      enhancedInitialOutcomeRefs.delete(goalKeyHash);
    }
    if (!goal.view.completed || goal.view.publication !== 'confirmed' || !goal.receipt)
      throw new Error('native-enhanced-dialogue-goal-pending', { cause: goal });
    const publication = goal.receipt as unknown as NativeEnhancedConversationReceipt;
    const raw = await host.runtime.adapter.get<{ record: string }>(
      'SELECT record FROM entries WHERE id=? AND conversation_id=?',
      publication.entryId,
      Number(publication.conversationId),
    );
    const message = raw ? (JSON.parse(raw.record).model?.[0] as AssistantMessage) : undefined;
    if (!message || message.role !== 'assistant')
      throw new Error('native-enhanced-dialogue-released-answer-unavailable');
    return { answerEntryId: String(publication.entryId), message };
  };
  const enhancedGoalControllers = new Map<string, AbortController>();
  const enhancedGoalContinuationControllers = new Map<string, AbortController>();
  const enhancedActivities = new Set<Promise<void>>();
  const enhancedDecisionLifetime = new AbortController();
  const retainEnhancedActivity = () => {
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    enhancedActivities.add(settled);
    return () => {
      enhancedActivities.delete(settled);
      release();
    };
  };
  const enhancedSolverVisibility = new Map<string, SolverVisibility>();
  const enhancedDecisionContinuations = new WeakMap<
    import('@closure/shared-contracts').DecisionRequest,
    NonNullable<NativeEnhancedDecisionOriginal['continuation']>
  >();
  const enhancedPublishedDecisions = new WeakMap<
    import('@closure/shared-contracts').DecisionRequest,
    {
      ref: PiNativeEnhancedGoalRunInput['ref'];
      candidateSha256: string;
      receiptSha256: string;
      prior?: true;
    }
  >();
  const enhancedGoalViewInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeEnhancedGoalRunInput['ref'],
  ) => {
    const root = exactOperationBindingInTx(host, tx, ref.operation, 'history');
    const record = readNativeEnhancedGoalState(tx, ref);
    if (!record) return undefined;
    const key = nativeEnhancedGoalId(ref);
    const running =
      enhancedGoalControllers.has(key) || enhancedGoalContinuationControllers.has(key);
    const base = nativeEnhancedGoalView(ref, record, running);
    const workflowPending = enhancedOriginalWorkflowPendingInTx(host, tx, ref, record.state);
    const view = workflowPending
      ? { ...base, canContinue: !running, originalWorkflowPending: true }
      : base;
    const effectiveBudget = nativeEnhancedBudgetInTx(tx, root.rawBlock);
    const multiUnit = effectiveBudget.multiUnit;
    const usageRoot = root.lineage[root.lineage.length - 1] ?? ref.operation;
    if (multiUnit) {
      const usage = projectOperationUsageInTx(host, tx, [usageRoot]);
      if (!usage.budgetUnits) throw new Error('native-enhanced-budget-projection-unavailable');
      return { ...view, budget: { caps: multiUnit.limits, ...usage.budgetUnits } };
    }
    if (effectiveBudget.ceilingTokens > 0) {
      const usage = projectOperationUsageInTx(host, tx, [usageRoot]);
      return {
        ...view,
        budget: {
          caps: { tokens: effectiveBudget.ceilingTokens },
          known: { tokens: usage.totalTokens },
          held: { tokens: usage.heldTokens },
          hasUnknown: usage.hasUnknown,
          hasViolation: usage.hasViolation,
        },
      };
    }
    return view;
  };

  // Only a durable paused E cursor checkpoint + confirmed body receipt permits Continue.
  const enhancedChapterContinuationPendingInTx = (
    tx: BetterSqliteTransactionContext,
    ref: PiNativeEnhancedGoalRunInput['ref'],
    saved: NativeEnhancedGoalState,
  ): boolean => {
    if (
      !saved.completed ||
      saved.publication.status !== 'confirmed' ||
      !['write', 'revise'].includes(saved.family) ||
      !ref.goalKey.startsWith('chapter:{')
    )
      return false;
    const locator = chapterGoalLocator(ref.goalKey);
    const checkpoint = chapterCheckpoints.read(tx, {
      projectPath,
      parentSessionId: locator.sessionId,
      expectedRunId: locator.runId,
      forCancellation: true,
    });
    if (
      !checkpoint ||
      nativeSourceHash(checkpoint.operation) !== nativeSourceHash(ref.operation) ||
      !isPlainObject(checkpoint.snapshot)
    )
      return false;
    const snapshot = checkpoint.snapshot;
    if (
      snapshot.status !== 'paused' &&
      !(snapshot.status === 'error' && snapshot.resumable === true)
    )
      return false;
    if (!isPlainObject(snapshot.artifacts)) return false;
    const descriptor = snapshot.artifacts.native_enhanced_chapter;
    const landing = snapshot.artifacts.native_manual_pre_extraction_landing;
    return (
      isPlainObject(descriptor) &&
      nativeSourceHash(descriptor.input) === nativeSourceHash(saved.input) &&
      isPlainObject(landing) &&
      nativeSourceHash(landing.result) === nativeSourceHash(saved.publication.receipt)
    );
  };

  const enhancedOriginalWorkflowPendingInTx = (
    _host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeEnhancedGoalRunInput['ref'],
    saved: NativeEnhancedGoalState,
  ): boolean => {
    return enhancedChapterContinuationPendingInTx(tx, ref, saved);
  };

  const chapterAuthorScopes: NativeChapterAuthorContinuation[] = [];
  const chapterAuthorActive = new Map<string, NativeChapterAuthorContinuation>();
  // Metadata closeout guards minted only after a qualified running checkpoint commits.
  const chapterCancellationCaptures = new Map<
    string,
    {
      parentSessionId: string;
      runId: string;
      revision: number;
      snapshotHash: string;
      snapshotSource: object;
    }
  >();
  const chapterCancellationWrites = new Map<string, string>();
  const normalizedHostProjectKey = normalizeProjectKey(resolve(projectPath));
  const isParentChainLiveInHost = (parentSessionId: string): boolean => {
    if (mutable.state?.closed) return false;
    for (const capture of chapterCancellationCaptures.values()) {
      if (capture.parentSessionId === parentSessionId) return true;
    }
    return false;
  };
  mutable.hostLiveChecks = liveNativeChapterChainChecks.get(normalizedHostProjectKey);
  if (!mutable.hostLiveChecks) {
    mutable.hostLiveChecks = new Set();
    liveNativeChapterChainChecks.set(normalizedHostProjectKey, mutable.hostLiveChecks);
  }
  mutable.hostLiveChecks.add(isParentChainLiveInHost);

  const chapterAuthorIntakes: {
    parentSessionId: string;
    author: ChapterAuthor;
    proof?: NativeChapterAuthorContinuation;
  }[] = [];
  const chapterAuthorBinding = (tx: BetterSqliteTransactionContext, ref: PiNativeOperationRef) => {
    if (ref.projectPath !== projectPath || !ref.sessionId || !ref.originalRequestId)
      return sessionRefusal('native-chapter-author-scope-mismatch');
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      ref.sessionId,
    );
    const row =
      maps.length === 1
        ? tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            maps[0].conversation_id,
            ref.originalRequestId,
          )
        : undefined;
    const binding = JSON.parse(row?.binding_json ?? 'null') as unknown;
    if (
      !isPlainObject(binding) ||
      binding.requestId !== ref.originalRequestId ||
      String(binding.conversationId) !== maps[0]?.conversation_id ||
      !isPlainObject(binding.authority) ||
      binding.authority.actor !== actor ||
      binding.authority.projectPath !== projectPath ||
      !isPlainObject(binding.authority.revisions)
    )
      return sessionRefusal('native-chapter-author-binding-unavailable');
    return {
      conversationId: maps[0].conversation_id,
      binding,
      authority: binding.authority,
      revisions: binding.authority.revisions,
    };
  };
  function chapterAuthorWitnessInTx(
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    sessionId: string,
    requestId: string,
  ) {
    const proof = [...chapterAuthorScopes]
      .reverse()
      .find(
        (value) =>
          value.parent.sessionId === sessionId && value.parent.originalRequestId === requestId,
      );
    if (!proof) return undefined;
    const old = chapterAuthorBinding(tx, proof.parent);
    const authorRef = { ...proof.parent, originalRequestId: proof.author.originalRequestId };
    const author = chapterAuthorBinding(tx, authorRef);
    if (
      author.conversationId !== proof.conversationId ||
      old.conversationId !== proof.conversationId ||
      proof.author.originalRequestId === requestId ||
      nativeSourceHash(old.binding) !== proof.originalBindingHash ||
      nativeSourceHash(author.binding) !== proof.authorBindingHash
    )
      return sessionRefusal('native-chapter-author-binding-mismatch');
    const occurrence = parseNativeLiveToolOccurrence(proof.author.toolOccurrence);
    if (
      occurrence.toolName !== 'write_chapter' ||
      !isPlainObject(proof.author.params) ||
      proof.author.params.episodeId !== proof.episodeId ||
      nativeSourceHash(proof.author.params) !== proof.paramsHash
    )
      return sessionRefusal('native-chapter-author-params-mismatch');
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE id=?',
        proof.submissionId,
      )?.record ?? 'null',
    );
    const assistant = chapterRecord(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
    const generation = chapterRecord(tx, 'tasks', proof.taskId);
    const tool = chapterRecord(tx, 'tasks', proof.toolTaskId);
    const base = {
      conversationId: proof.conversationId,
      originalRequestId: authorRef.originalRequestId,
      occurrence,
      submission,
      inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
      assistant,
      generation,
    };
    const isLive =
      isPlainObject(tool) && isPlainObject(tool.state) && tool.state.status === 'running';
    if (isLive) {
      const checkpoint =
        isPlainObject(generation) && isPlainObject(generation.state)
          ? generation.state.checkpoint
          : undefined;
      const tools =
        isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
      if (tools.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
        return sessionRefusal('native-chapter-author-tool-window');
      const producer = qualifyNativeConfiguredRoleToolProducer({
        ...base,
        tools: tools.map((id) => chapterRecord(tx, 'tasks', Number(id))),
      });
      if (
        producer.taskId !== proof.taskId ||
        producer.toolTaskId !== proof.toolTaskId ||
        producer.submissionId !== proof.submissionId ||
        producer.paramsHash !== proof.paramsHash
      )
        return sessionRefusal('native-chapter-author-producer-mismatch');
    } else {
      const outcome =
        isPlainObject(tool) && isPlainObject(tool.state) ? tool.state.outcome : undefined;
      const result =
        isPlainObject(outcome) && isPlainObject(outcome.result)
          ? chapterRecord(tx, 'entries', Number(outcome.result.entryId))
          : undefined;
      qualifyNativeAcceptedToolProducer({
        ...base,
        submissionId: proof.submissionId,
        inputEntryId: proof.inputEntryId,
        taskId: proof.taskId,
        toolTaskId: proof.toolTaskId,
        paramsHash: proof.paramsHash,
        callArgumentsHash: proof.paramsHash,
        tool,
        result,
        preparedOrigin: {
          version: 1,
          conversationId: Number(proof.conversationId),
          requestId: authorRef.originalRequestId,
          submissionId: proof.submissionId,
          inputEntryId: proof.inputEntryId,
          taskId: proof.taskId,
        },
      });
    }
    // This reads the new source independently. It cannot recurse into the old-source exception.
    const currentAuthor = exactOperationBindingInTx(
      host,
      tx,
      authorRef,
      false,
      isLive ? occurrence : undefined,
    );
    const original = parseNativeOperationSnapshot(old.revisions[OPERATION_REVISION]);
    if (
      nativeSourceHash(currentAuthor.snapshot.roles) !== nativeSourceHash(original.roles) ||
      currentAuthor.snapshot.authorPermissionMode !== original.authorPermissionMode
    )
      return sessionRefusal('native-chapter-author-assignment-changed');
    const current = readNativeAuthorityChainInTx(host, tx, old.conversationId, ['readonly'])[0];
    return captureNativeChapterContinuationWitness({
      conversationId: old.conversationId,
      requestId,
      frozen: old.authority as unknown as Omit<
        PiAuthorityBinding,
        'scope' | 'scopeId' | 'basisEpoch'
      >,
      current,
    });
  }
  const chapterOperationKey = (operation: PiNativeOperationRef) =>
    `${operation.sessionId}\0${operation.originalRequestId}`;
  const inChapterAuthorScope = <T>(
    proof: NativeChapterAuthorContinuation | undefined,
    run: () => T,
  ): T => {
    if (!proof) return run();
    chapterAuthorScopes.push(proof);
    try {
      return run();
    } finally {
      chapterAuthorScopes.pop();
    }
  };
  const chapterExecutionRevision = 'closure.chapter-execution';
  type ChapterExecutionOrigin = {
    version: 1;
    executionKey: string;
    parent: PiNativeOperationRef;
    parentBindingHash: string;
    conversationId: string;
    occurrence: PiNativeLiveToolOccurrence;
    submissionId: number;
    inputEntryId: number;
    taskId: number;
    toolTaskId: number;
    paramsHash: string;
    callArgumentsHash: string;
    preparedOrigin: {
      version: 1;
      conversationId: number;
      submissionId: number;
      requestId: string;
      inputEntryId: number;
      taskId: number;
    };
    child: {
      sessionId: string;
      requestId: string;
      invocationKey: string;
      role: string;
      attempt: number;
      nodeId?: string;
      nodeAttempt?: number;
    };
  };
  const chapterRecord = (
    tx: BetterSqliteTransactionContext,
    table: 'entries' | 'tasks',
    id: number,
  ): unknown =>
    JSON.parse(
      tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ??
        'null',
    );
  const captureChapterExecution = (
    tx: BetterSqliteTransactionContext,
    parent: PiNativeOperationRef,
    occurrence: PiNativeLiveToolOccurrence,
    conversationId: string,
    child: ChapterExecutionOrigin['child'],
    oneShot: false | 'initial' | 'readonly-fallback' = false,
  ): string => {
    if (occurrence.toolName !== 'write_chapter')
      return sessionRefusal('native-chapter-checkpoint-origin-tool-unsupported');
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(conversationId),
        parent.originalRequestId,
      )?.record ?? 'null',
    );
    const assistant = chapterRecord(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
    if (!isPlainObject(submission) || !isPlainObject(assistant))
      return sessionRefusal('native-chapter-checkpoint-origin-records-unavailable');
    const generation = chapterRecord(tx, 'tasks', Number(assistant.byTaskId));
    const checkpoint =
      isPlainObject(generation) && isPlainObject(generation.state)
        ? generation.state.checkpoint
        : undefined;
    const tools =
      isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
    if (tools.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
      return sessionRefusal('native-chapter-checkpoint-origin-window-unsupported');
    const producer = qualifyNativeConfiguredRoleToolProducer({
      conversationId,
      originalRequestId: parent.originalRequestId,
      occurrence,
      submission,
      inputEntry: chapterRecord(tx, 'entries', Number(submission.entry)),
      assistant,
      generation,
      tools: tools.map((id) => chapterRecord(tx, 'tasks', Number(id))),
    });
    const parentBinding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      parent.originalRequestId,
    );
    if (!parentBinding || !producer.paramsHash)
      return sessionRefusal('native-chapter-checkpoint-origin-binding-unavailable');
    const executionKey = `chapter:${parent.sessionId}:leaf:${occurrence.sourceMessageId}:${occurrence.callIndex}:${occurrence.callId}`;
    if (child.invocationKey === executionKey) {
      if (child.role !== 'director' || child.attempt !== 1)
        return sessionRefusal('native-chapter-checkpoint-origin-director-mismatch');
    } else {
      // Parse the complete physical locator, then bind every component to the admitted producer.
      const shot = oneShot
        ? /^chain:(.+):node:([^:]+):revision:([1-9][0-9]*):node:([^:]+):([^:]+):revision:(0|[1-9][0-9]*)(?::arbitration)?$/.exec(
            child.invocationKey,
          )
        : null;
      if (shot) {
        // These are the actual model nodes and slots in createChapterChainNodes,
        // not a caller-provided node prefix. The live producer above remains required.
        const roles: Record<string, { agent: string; slot: string }> = {
          'brief-reviewer-node': { agent: 'brief-reviewer-agent', slot: 'plan-review' },
          'revision-optimizer-node': { agent: 'revision-optimizer-agent', slot: 'review-judge' },
          'draft-writer-agent': { agent: 'draft-writer-agent', slot: 'writer-draft' },
          'revision-guard-agent': { agent: 'revision-guard-agent', slot: 'revision-guard' },
          'multi-review-agent': { agent: 'multi-review-agent', slot: 'multi-review' },
          'completeness-verify-node': { agent: 'completeness-verify-agent', slot: 'multi-review' },
          'route-agent': { agent: 'route-agent', slot: 'route-judge' },
        };
        const role = roles[shot[2]];
        if (
          shot[1] !== executionKey ||
          shot[2] !== shot[4] ||
          !role ||
          role.agent !== shot[5] ||
          role.slot !== child.role ||
          child.attempt !== 1 ||
          !Number.isSafeInteger(Number(shot[3])) ||
          !Number.isSafeInteger(Number(shot[6])) ||
          (oneShot === 'initial' && (shot[3] !== '1' || shot[6] !== '0'))
        )
          return sessionRefusal('native-chapter-checkpoint-origin-oneshot-locator-mismatch');
        child = { ...child, nodeId: shot[2], nodeAttempt: Number(shot[3]) };
      } else {
        if (oneShot)
          return sessionRefusal('native-chapter-checkpoint-origin-oneshot-locator-mismatch');
        if (isStrictOneShotRole(child.role) || isZeroToolIsolatedRole(child.role))
          return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
        const physical =
          /^chain:(.+):node:([^:]+):revision:([1-9][0-9]*):(writer-draft|writer-selfcheck):child:([1-9][0-9]*)(?::turn:1)?$/.exec(
            child.invocationKey,
          );
        const consultation = physical
          ? null
          : /^chain:(.+):consultation:(chain-researcher|chain-council-member):([1-9][0-9]*)$/.exec(
              child.invocationKey,
            );
        const m2NodeLoop =
          physical || consultation
            ? null
            : /^chain:(.+):node:(brief-reviewer-node|revision-optimizer-node|multi-review-agent|completeness-verify-node):revision:([1-9][0-9]*):([^:]+):child:([1-9][0-9]*)(?::turn:1)?$/.exec(
                child.invocationKey,
              );
        const m2Dispatch =
          physical || consultation || m2NodeLoop
            ? null
            : /^dispatch:([^\s:][^:]{0,255})$/.exec(child.invocationKey);
        if (physical) {
          if (
            physical[1] !== executionKey ||
            !(
              physical[4] === 'writer-draft'
                ? ['writer-draft', 'writer-selfcheck']
                : ['writer-selfcheck']
            ).includes(child.role) ||
            child.attempt !== 1 ||
            !Number.isSafeInteger(Number(physical[3])) ||
            !Number.isSafeInteger(Number(physical[5]))
          )
            return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
          child = { ...child, nodeId: physical[2], nodeAttempt: Number(physical[3]) };
        } else if (consultation) {
          if (
            consultation[1] !== executionKey ||
            consultation[2] !== child.role ||
            child.attempt !== 1 ||
            !Number.isSafeInteger(Number(consultation[3]))
          )
            return sessionRefusal('native-chapter-checkpoint-origin-consultation-locator-mismatch');
        } else if (m2NodeLoop) {
          const nodeAllowedRoles: Readonly<Record<string, readonly string[]>> = {
            'brief-reviewer-node': ['plan-review', 'brief-reviewer-node', 'brief-reviewer-agent'],
            'revision-optimizer-node': [
              'review-judge',
              'dispatch',
              'revision-optimizer-node',
              'revision-optimizer-agent',
            ],
            'multi-review-agent': ['multi-review', 'multi-review-agent'],
            'completeness-verify-node': [
              'multi-review',
              'completeness-verify-node',
              'completeness-verify-agent',
            ],
          };
          const allowedForNode = nodeAllowedRoles[m2NodeLoop[2]];
          if (
            m2NodeLoop[1] !== executionKey ||
            !allowedForNode?.includes(m2NodeLoop[4]) ||
            child.role !== m2NodeLoop[4] ||
            child.attempt !== 1 ||
            !Number.isSafeInteger(Number(m2NodeLoop[3])) ||
            !Number.isSafeInteger(Number(m2NodeLoop[5]))
          ) {
            return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
          }
          child = { ...child, nodeId: m2NodeLoop[2], nodeAttempt: Number(m2NodeLoop[3]) };
        } else if (m2Dispatch) {
          const dispatchAllowed =
            isAdmittedM2ReadonlyLoopRole(child.role) || child.role === 'route-judge';
          if (!dispatchAllowed || child.attempt !== 1)
            return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
        } else {
          return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
        }
      }
    }
    const origin: ChapterExecutionOrigin = {
      version: 1,
      executionKey,
      parent: { ...parent },
      parentBindingHash: nativeSourceHash(JSON.parse(parentBinding.binding_json)),
      conversationId,
      occurrence: { ...occurrence },
      submissionId: producer.submissionId,
      inputEntryId: Number(submission.entry),
      taskId: producer.taskId,
      toolTaskId: producer.toolTaskId,
      paramsHash: producer.paramsHash,
      callArgumentsHash: producer.paramsHash,
      preparedOrigin: {
        version: 1,
        conversationId: Number(conversationId),
        submissionId: producer.submissionId,
        requestId: parent.originalRequestId,
        inputEntryId: Number(submission.entry),
        taskId: producer.taskId,
      },
      child,
    };
    return JSON.stringify(origin);
  };
  const qualifyChapterExecution = (
    tx: BetterSqliteTransactionContext,
    original: ReturnType<typeof exactOperationBindingInTx>,
    parentSessionId: string,
    cancellationOnly = false,
  ) => {
    const snapshot = original.snapshot;
    if (snapshot.rootKind !== 'child' && original.revisions[chapterExecutionRevision] === undefined)
      return { invocationKey: snapshot.rootInvocationKey };
    const parent = snapshot.parentOperation;
    const text = original.revisions[chapterExecutionRevision];
    if (
      !parent?.toolOccurrence ||
      parent.operation.sessionId !== parentSessionId ||
      typeof text !== 'string'
    )
      return sessionRefusal('native-chapter-checkpoint-origin-unavailable');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return sessionRefusal('native-chapter-checkpoint-origin-corrupt');
    }
    const positiveId = (id: unknown) =>
      typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
    const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    if (
      !isPlainObject(parsed) ||
      parsed.version !== 1 ||
      !isPlainObject(parsed.parent) ||
      !isPlainObject(parsed.occurrence) ||
      !isPlainObject(parsed.child) ||
      !isPlainObject(parsed.preparedOrigin) ||
      typeof parsed.executionKey !== 'string' ||
      !/^[1-9][0-9]*$/.test(String(parsed.conversationId)) ||
      !hash(parsed.parentBindingHash) ||
      !hash(parsed.paramsHash) ||
      !hash(parsed.callArgumentsHash) ||
      ![parsed.submissionId, parsed.inputEntryId, parsed.taskId, parsed.toolTaskId].every(
        positiveId,
      ) ||
      !positiveId(parsed.child.attempt) ||
      typeof parsed.child.invocationKey !== 'string' ||
      (parsed.child.nodeId === undefined) !== (parsed.child.nodeAttempt === undefined) ||
      (parsed.child.nodeId !== undefined &&
        (typeof parsed.child.nodeId !== 'string' ||
          !parsed.child.nodeId ||
          !positiveId(parsed.child.nodeAttempt))) ||
      parsed.preparedOrigin.version !== 1 ||
      parsed.preparedOrigin.conversationId !== Number(parsed.conversationId) ||
      parsed.preparedOrigin.submissionId !== parsed.submissionId ||
      parsed.preparedOrigin.inputEntryId !== parsed.inputEntryId ||
      parsed.preparedOrigin.taskId !== parsed.taskId ||
      parsed.preparedOrigin.requestId !== parsed.parent.originalRequestId
    ) {
      return sessionRefusal('native-chapter-checkpoint-origin-corrupt');
    }
    const proof = parsed as unknown as ChapterExecutionOrigin;
    const storedOrigin = JSON.parse(
      original.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
    ) as ConfiguredOrigin;
    if (!isPlainObject(storedOrigin) || storedOrigin.kind !== 'operation')
      return sessionRefusal('native-chapter-checkpoint-origin-corrupt');
    const ordinaryOrigin = { ...storedOrigin };
    delete ordinaryOrigin.readonlyFallback;
    if (
      proof?.version !== 1 ||
      !proof.child ||
      proof.child.sessionId !== snapshot.sessionId ||
      proof.child.requestId !== snapshot.originalRequestId ||
      proof.child.invocationKey !== snapshot.rootInvocationKey ||
      proof.child.role !== snapshot.rootRole ||
      proof.child.attempt !== snapshot.rootAttempt ||
      snapshot.rootCallKey !== `${proof.child.invocationKey}#${proof.child.attempt}` ||
      original.revisions[OPERATION_CALL_KEY_REVISION] !== proof.child.invocationKey ||
      nativeSourceHash(proof.parent) !== nativeSourceHash(parent.operation) ||
      nativeSourceHash(proof.occurrence) !== nativeSourceHash(parent.toolOccurrence) ||
      nativeSourceHash(ordinaryOrigin) !== nativeSourceHash({ kind: 'operation', ...parent })
    )
      return sessionRefusal('native-chapter-checkpoint-origin-child-mismatch');
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      proof.parent.sessionId,
    );
    const childMap = tx.getSync<{ parent_business_id: string }>(
      'SELECT parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind=?',
      projectPath,
      snapshot.sessionId,
      snapshot.rootKind === 'child' ? 'child' : 'oneshot',
    );
    const parentBinding =
      maps.length === 1
        ? tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            maps[0].conversation_id,
            proof.parent.originalRequestId,
          )
        : undefined;
    if (
      !parentBinding ||
      maps[0].conversation_id !== proof.conversationId ||
      childMap?.parent_business_id !== proof.parent.sessionId ||
      nativeSourceHash(JSON.parse(parentBinding.binding_json)) !== proof.parentBindingHash
    )
      return sessionRefusal('native-chapter-checkpoint-origin-parent-mismatch');
    const derived = `chapter:${proof.parent.sessionId}:leaf:${parent.toolOccurrence.sourceMessageId}:${parent.toolOccurrence.callIndex}:${parent.toolOccurrence.callId}`;
    if (proof.executionKey !== derived)
      return sessionRefusal('native-chapter-checkpoint-origin-execution-mismatch');
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE id=?',
        proof.submissionId,
      )?.record ?? 'null',
    );
    const assistant = chapterRecord(
      tx,
      'entries',
      Number(parent.toolOccurrence.sourceMessageId.slice(3)),
    );
    const generation = chapterRecord(tx, 'tasks', proof.taskId);
    const tool = chapterRecord(tx, 'tasks', proof.toolTaskId);
    let cancelledOwner: true | undefined;
    let acceptedOwner: true | undefined;
    if (
      cancellationOnly &&
      isPlainObject(tool) &&
      isPlainObject(tool.state) &&
      tool.state.status === 'terminal' &&
      isPlainObject(tool.state.outcome) &&
      tool.state.outcome.status === 'aborted'
    ) {
      readNativeCancelledChapterOwner({
        ...proof,
        originalRequestId: proof.parent.originalRequestId,
        occurrence: proof.occurrence,
        submission,
        inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
        assistant,
        generation,
        tool,
        result: undefined,
      });
      cancelledOwner = true;
    } else if (
      cancellationOnly &&
      chapterCancellationWrites.get(
        chapterOperationKey({
          projectPath,
          sessionId: original.snapshot.sessionId,
          originalRequestId: original.snapshot.originalRequestId,
        }),
      ) !== undefined &&
      isPlainObject(tool) &&
      tool.abortRequested === true &&
      isPlainObject(tool.state) &&
      tool.state.status === 'running'
    ) {
      readNativeCancelledChapterOwner(
        {
          ...proof,
          originalRequestId: proof.parent.originalRequestId,
          occurrence: proof.occurrence,
          submission,
          inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
          assistant,
          generation,
          tool,
          result: undefined,
        },
        true,
      );
    } else if (
      isPlainObject(tool) &&
      isPlainObject(tool.state) &&
      tool.state.status === 'running'
    ) {
      const checkpoint =
        isPlainObject(generation) && isPlainObject(generation.state)
          ? generation.state.checkpoint
          : undefined;
      const ids =
        isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
      if (ids.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
        return sessionRefusal('native-chapter-checkpoint-origin-window-unsupported');
      const live = qualifyNativeConfiguredRoleToolProducer({
        conversationId: proof.conversationId,
        originalRequestId: proof.parent.originalRequestId,
        occurrence: proof.occurrence,
        submission,
        inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
        assistant,
        generation,
        tools: ids.map((id) => chapterRecord(tx, 'tasks', Number(id))),
      });
      if (
        live.submissionId !== proof.submissionId ||
        live.taskId !== proof.taskId ||
        live.toolTaskId !== proof.toolTaskId ||
        live.paramsHash !== proof.paramsHash ||
        live.paramsHash !== proof.callArgumentsHash
      )
        return sessionRefusal('native-chapter-checkpoint-origin-live-mismatch');
    } else {
      const outcome =
        isPlainObject(tool) && isPlainObject(tool.state) ? tool.state.outcome : undefined;
      const result =
        isPlainObject(outcome) && isPlainObject(outcome.result)
          ? chapterRecord(tx, 'entries', Number(outcome.result.entryId))
          : undefined;
      const isCompletedSuccess =
        isPlainObject(outcome) &&
        outcome.status === 'completed' &&
        isPlainObject(result) &&
        Array.isArray(result.model) &&
        isPlainObject(result.model[0]) &&
        result.model[0].isError === false;
      if (cancellationOnly || isCompletedSuccess) {
        qualifyNativeAcceptedToolProducer({
          ...proof,
          originalRequestId: proof.parent.originalRequestId,
          occurrence: proof.occurrence,
          submission,
          inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
          assistant,
          generation,
          tool,
          result,
        });
        if (
          isPlainObject(generation) &&
          isPlainObject(generation.state) &&
          generation.state.status === 'terminal'
        )
          acceptedOwner = true;
      } else {
        qualifyNativeUncancelledChapterToolProducer(
          {
            ...proof,
            originalRequestId: proof.parent.originalRequestId,
            occurrence: proof.occurrence,
            submission,
            inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
            assistant,
            generation,
            tool,
            result,
          },
          { tx, projectPath },
        );
      }
    }
    if (storedOrigin.readonlyFallback) {
      if (!mutable.state || mutable.state.closed)
        return sessionRefusal('native-writer-readonly-fallback-host-unavailable');
      const source = storedOrigin.readonlyFallback;
      const captured = readReadonlyFallbackInTx(
        mutable.state,
        tx,
        source.failed,
        source.target,
        snapshot,
        true,
      );
      if (nativeSourceHash(captured.facts) !== nativeSourceHash(source.facts))
        return sessionRefusal('native-writer-readonly-fallback-proof-changed');
    }
    return {
      invocationKey: proof.executionKey,
      ...(cancelledOwner ? { cancelledOwner } : {}),
      ...(acceptedOwner ? { acceptedOwner } : {}),
      ...(proof.child.nodeId === undefined
        ? {}
        : { node: { id: proof.child.nodeId, attempt: proof.child.nodeAttempt! } }),
    };
  };

  const readReadonlyFallbackInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    failedRef: PiNativeOperationRef,
    target: PiNativeOperationRef,
    existing?: NativeOperationSnapshot,
    completedParent = false,
    checkpointPredecessor?: PiNativeOperationRef,
  ) => {
    const maps = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
      "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='child'",
      projectPath,
      failedRef.sessionId,
    );
    if (
      maps.length !== 1 ||
      failedRef.projectPath !== projectPath ||
      target.projectPath !== projectPath
    )
      return sessionRefusal('native-writer-readonly-fallback-origin-unqualified');
    const own = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      maps[0].conversation_id,
      failedRef.originalRequestId,
    );
    const ownBinding = JSON.parse(own?.binding_json ?? 'null');
    if (
      !isPlainObject(ownBinding) ||
      ownBinding.requestId !== failedRef.originalRequestId ||
      String(ownBinding.conversationId) !== maps[0].conversation_id ||
      !isPlainObject(ownBinding.authority) ||
      !isPlainObject(ownBinding.authority.revisions)
    )
      return sessionRefusal('native-writer-readonly-fallback-binding-unavailable');
    const revisions = ownBinding.authority.revisions as Record<string, string>;
    const budget = readRunBudgetFromBindingJson(own?.binding_json);
    if (budget.kind !== 'block')
      return sessionRefusal('native-writer-readonly-fallback-domain-unavailable');
    let root: ReturnType<typeof exactOperationBindingInTx>;
    if (revisions[OPERATION_REVISION] !== undefined)
      root = exactOperationBindingInTx(host, tx, failedRef, 'history');
    else {
      const origin = JSON.parse(revisions[OPERATION_ORIGIN_REVISION] ?? 'null') as ConfiguredOrigin;
      if (
        !isPlainObject(origin) ||
        origin.kind !== 'operation' ||
        origin.readonlyFallback !== undefined ||
        maps[0].parent_business_id !== origin.operation.sessionId
      )
        return sessionRefusal('native-writer-readonly-fallback-member-unqualified');
      root = exactOperationBindingInTx(host, tx, origin.operation, false, origin.toolOccurrence);
      const selection = parseNativeConfiguredRole(root.snapshot.roles[origin.role]);
      assertConfiguredRoleControls(
        selection,
        JSON.parse(revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls,
      );
    }
    if (
      checkpointPredecessor &&
      (checkpointPredecessor.projectPath !== projectPath ||
        checkpointPredecessor.sessionId !== root.snapshot.sessionId ||
        checkpointPredecessor.originalRequestId !== root.snapshot.originalRequestId)
    )
      return sessionRefusal('native-chapter-checkpoint-operation-swapped');
    const failed = {
      ...root,
      conversationId: maps[0].conversation_id,
      revisions,
      block: budget.block,
    };
    const parent = root.snapshot.parentOperation;
    if (
      root.snapshot.rootSource !== 'chapter-chain' ||
      !parent?.toolOccurrence ||
      parent.toolOccurrence.toolName !== 'write_chapter' ||
      !sameRunBudgetBindingBlock(root.block, budget.block)
    )
      return sessionRefusal('native-writer-readonly-fallback-origin-unqualified');
    const parentMap = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      parent.operation.sessionId,
    );
    if (parentMap.length !== 1)
      return sessionRefusal('native-writer-readonly-fallback-parent-unavailable');
    const parentSubmission = tx.getSync<{ status: string }>(
      'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(parentMap[0].conversation_id),
      parent.operation.originalRequestId,
    );
    const parentOriginal = exactOperationBindingInTx(
      host,
      tx,
      parent.operation,
      false,
      completedParent && parentSubmission?.status === 'done' ? undefined : parent.toolOccurrence,
    );
    if (!sameRunBudgetBindingBlock(failed.block, parentOriginal.block))
      return sessionRefusal('native-writer-readonly-fallback-domain-mismatch');
    const targetKey =
      /^oneshot:chapter-chain:chain:(.+):node:(draft-writer-agent):revision:([1-9][0-9]*):node:draft-writer-agent:draft-writer-agent:revision:(0|[1-9][0-9]*)$/.exec(
        target.sessionId,
      );
    const physical =
      /^chain:(.+):node:(draft-writer-agent):revision:([1-9][0-9]*):writer-draft:child:([1-9][0-9]*):turn:([1-9][0-9]*)$/.exec(
        revisions[OPERATION_CALL_KEY_REVISION],
      );
    const executionKey = `chapter:${parent.operation.sessionId}:leaf:${parent.toolOccurrence.sourceMessageId}:${parent.toolOccurrence.callIndex}:${parent.toolOccurrence.callId}`;
    if (
      !targetKey ||
      !physical ||
      targetKey[1] !== executionKey ||
      physical[1] !== executionKey ||
      physical[2] !== targetKey[2] ||
      physical[3] !== targetKey[3] ||
      target.originalRequestId !== `${target.sessionId}#1`
    )
      return sessionRefusal('native-writer-readonly-fallback-target-unqualified');
    if (root.snapshot.sessionId === failedRef.sessionId)
      qualifyChapterExecution(tx, root, parent.operation.sessionId);
    const parentAssistant = chapterRecord(
      tx,
      'entries',
      Number(parent.toolOccurrence.sourceMessageId.slice(3)),
    );
    if (!isPlainObject(parentAssistant))
      return sessionRefusal('native-writer-readonly-fallback-parent-unavailable');
    const parentGeneration = chapterRecord(tx, 'tasks', Number(parentAssistant.byTaskId));
    const checkpoint =
      isPlainObject(parentGeneration) && isPlainObject(parentGeneration.state)
        ? parentGeneration.state.checkpoint
        : undefined;
    const toolIds =
      isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
    if (toolIds.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
      return sessionRefusal('native-writer-readonly-fallback-parent-window');
    if (!completedParent || parentSubmission?.status !== 'done') {
      const live = qualifyNativeConfiguredRoleToolProducer({
        conversationId: parentOriginal.conversationId,
        originalRequestId: parent.operation.originalRequestId,
        occurrence: parent.toolOccurrence,
        submission: JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(parentOriginal.conversationId),
            parent.operation.originalRequestId,
          )?.record ?? 'null',
        ),
        inputEntry: chapterRecord(
          tx,
          'entries',
          Number(
            JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                Number(parentOriginal.conversationId),
                parent.operation.originalRequestId,
              )!.record,
            ).entry,
          ),
        ),
        assistant: parentAssistant,
        generation: parentGeneration,
        tools: toolIds.map((id) => chapterRecord(tx, 'tasks', Number(id))),
      });
      if (!live.paramsHash)
        return sessionRefusal('native-writer-readonly-fallback-parent-not-live');
    }
    const bindingRow = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      failed.conversationId,
      failedRef.originalRequestId,
    );
    const binding = JSON.parse(bindingRow?.binding_json ?? 'null');
    const current = readNativeAuthorityChainInTx(host, tx, failed.conversationId, ['readonly'])[0];
    if (!isPlainObject(binding) || !isPlainObject(binding.authority))
      return sessionRefusal('native-writer-readonly-fallback-binding-unavailable');
    for (const key of [
      'actor',
      'projectPath',
      'inputRevision',
      'cancelGeneration',
      'permissions',
      'role',
      'model',
      'media',
      'revisions',
    ] as const) {
      if (
        nativeSourceHash(binding.authority[key] ?? null) !== nativeSourceHash(current[key] ?? null)
      )
        return sessionRefusal('native-writer-readonly-fallback-source-changed');
    }
    const failedControls = JSON.parse(
      failed.revisions[TURN_CONTROLS_REVISION],
    ) as NativeTurnControls;
    if (failedControls.toolErrorPolicy !== THREE_TOOL_ERROR_ROUNDS)
      return sessionRefusal('native-writer-readonly-fallback-policy-unqualified');
    // Keep immediate captured parent; never substitute grandparent for frozen cancel witness.
    assertFrozenNativeParents(
      host,
      tx,
      failed.conversationId,
      root.snapshot.sessionId === failedRef.sessionId
        ? parentOriginal.conversationId
        : root.conversationId,
      failed.revisions[TURN_CONTROLS_REVISION],
    );
    assertNativeOperationToolsSettledInTx(tx, failed.lineage);
    const facts = qualifyReadonlyWriterFailure(tx, {
      actor,
      conversationId: failed.conversationId,
      requestId: failedRef.originalRequestId,
      binding,
      budgetRef: failed.block.budgetRef,
      ceilingTokens: failed.block.ceilingTokens,
    });
    const claims = tx.allSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE json_extract(binding_json,\'$.authority.revisions."closure.writer-readonly-fallback"\') IS NOT NULL LIMIT 513',
    );
    if (claims.length > 512) return sessionRefusal('native-writer-readonly-fallback-claim-window');
    for (const claim of claims) {
      const saved = JSON.parse(claim.binding_json);
      const proof = JSON.parse(saved.authority.revisions[WRITER_READONLY_FALLBACK_REVISION]);
      if (
        !isPlainObject(proof) ||
        proof.version !== 1 ||
        !isPlainObject(proof.failed) ||
        !isPlainObject(proof.target)
      )
        return sessionRefusal('native-writer-readonly-fallback-claim-corrupt');
      if (nativeSourceHash(proof.failed) !== nativeSourceHash(failedRef)) continue;
      if (
        !existing ||
        existing.sessionId !== target.sessionId ||
        existing.originalRequestId !== target.originalRequestId ||
        nativeSourceHash(proof.target) !== nativeSourceHash(target) ||
        nativeSourceHash(proof.facts) !== nativeSourceHash(facts)
      )
        return sessionRefusal('native-writer-readonly-fallback-consumed');
    }
    return { version: 1 as const, failed: { ...failedRef }, target: { ...target }, facts, parent };
  };

  const isResumableAuthorCheckpointSnapshot = (candidate: Record<string, unknown>) =>
    candidate.status === 'paused' ||
    candidate.status === 'running' ||
    ((candidate.status === 'error' || candidate.status === 'aborted') &&
      candidate.resumable === true);

  const chapterAuthorProof = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    parentSessionId: string,
    value: unknown,
  ): NativeChapterAuthorContinuation | undefined => {
    if (!isPlainObject(value) || !isPlainObject(value.artifacts))
      return sessionRefusal('native-chapter-author-snapshot-invalid');
    const intake = chapterAuthorIntakes.at(-1);
    let raw: unknown =
      chapterAuthorActive.get(chapterOperationKey(operation)) ??
      value.artifacts[CHAPTER_AUTHOR_CONTINUATION];
    if (intake) {
      if (intake.parentSessionId !== parentSessionId || !isResumableAuthorCheckpointSnapshot(value))
        return sessionRefusal('native-chapter-author-not-paused');
      const local = chapterAuthorBinding(tx, operation);
      const captured = parseNativeOperationSnapshot(local.revisions[OPERATION_REVISION]);
      const parent = captured.parentOperation;
      const episode = value.artifacts.chapter_brief_input;
      const previousAuthor = value.artifacts[CHAPTER_AUTHOR_CONTINUATION];
      if (
        isPlainObject(previousAuthor) &&
        isPlainObject(previousAuthor.author) &&
        previousAuthor.author.originalRequestId === intake.author.originalRequestId &&
        nativeSourceHash(previousAuthor.author.toolOccurrence) ===
          nativeSourceHash(intake.author.toolOccurrence)
      )
        return sessionRefusal('native-chapter-author-already-consumed');
      if (
        captured.rootSource !== 'chapter-chain' ||
        local.revisions[chapterExecutionRevision] === undefined ||
        !parent?.toolOccurrence ||
        parent.operation.sessionId !== parentSessionId ||
        parent.toolOccurrence.toolName !== 'write_chapter' ||
        !isPlainObject(episode) ||
        typeof episode.episodeId !== 'string' ||
        !isPlainObject(intake.author.params) ||
        intake.author.params.episodeId !== episode.episodeId
      )
        return sessionRefusal('native-chapter-author-episode-mismatch');
      const old = chapterAuthorBinding(tx, parent.operation);
      const author = chapterAuthorBinding(tx, {
        ...parent.operation,
        originalRequestId: intake.author.originalRequestId,
      });
      const occurrence = parseNativeLiveToolOccurrence(intake.author.toolOccurrence);
      if (
        occurrence.toolName !== 'write_chapter' ||
        occurrence.sourceMessageId === parent.toolOccurrence.sourceMessageId
      )
        return sessionRefusal('native-chapter-author-occurrence-invalid');
      const submission = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(author.conversationId),
          intake.author.originalRequestId,
        )?.record ?? 'null',
      );
      const assistant = chapterRecord(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
      const generation = isPlainObject(assistant)
        ? chapterRecord(tx, 'tasks', Number(assistant.byTaskId))
        : undefined;
      const checkpoint =
        isPlainObject(generation) && isPlainObject(generation.state)
          ? generation.state.checkpoint
          : undefined;
      const tools =
        isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
      if (
        tools.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
        !isPlainObject(submission) ||
        typeof submission.entry !== 'number' ||
        submission.entry <= Number(parent.toolOccurrence.sourceMessageId.slice(3))
      )
        return sessionRefusal('native-chapter-author-input-order-invalid');
      const producer = qualifyNativeConfiguredRoleToolProducer({
        conversationId: author.conversationId,
        originalRequestId: intake.author.originalRequestId,
        occurrence,
        submission,
        inputEntry: chapterRecord(tx, 'entries', submission.entry),
        assistant,
        generation,
        tools: tools.map((id) => chapterRecord(tx, 'tasks', Number(id))),
      });
      if (producer.paramsHash !== nativeSourceHash(intake.author.params))
        return sessionRefusal('native-chapter-author-params-mismatch');
      const current = tx.getSync<{
        run_id: string;
        revision: number;
        snapshot_hash: string;
        status: string;
      }>(
        'SELECT run_id,revision,snapshot_hash,status FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
        projectPath,
        parentSessionId,
      );
      if (
        !current ||
        !['paused', 'error', 'aborted', 'interrupted', 'running'].includes(current.status) ||
        current.run_id !== value.runId
      )
        return sessionRefusal('native-chapter-author-current-mismatch');
      raw = {
        version: 1,
        checkpoint: {
          projectPath,
          parentSessionId,
          runId: current.run_id,
          revision: current.revision,
          snapshotHash: current.snapshot_hash,
        },
        operation: { ...operation },
        parent: { ...parent.operation },
        originalBindingHash: nativeSourceHash(old.binding),
        author: structuredClone(intake.author),
        authorBindingHash: nativeSourceHash(author.binding),
        conversationId: author.conversationId,
        submissionId: producer.submissionId,
        inputEntryId: submission.entry,
        taskId: producer.taskId,
        toolTaskId: producer.toolTaskId,
        paramsHash: producer.paramsHash,
        episodeId: episode.episodeId,
      } satisfies NativeChapterAuthorContinuation;
    }
    if (raw === undefined) return undefined;
    const keysOnly = (object: Record<string, unknown>, keys: readonly string[]) =>
      Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));
    if (
      !isPlainObject(raw) ||
      !keysOnly(raw, [
        'version',
        'checkpoint',
        'operation',
        'parent',
        'originalBindingHash',
        'author',
        'authorBindingHash',
        'conversationId',
        'submissionId',
        'inputEntryId',
        'taskId',
        'toolTaskId',
        'paramsHash',
        'episodeId',
      ]) ||
      raw.version !== 1 ||
      !isPlainObject(raw.checkpoint) ||
      !keysOnly(raw.checkpoint, [
        'projectPath',
        'parentSessionId',
        'runId',
        'revision',
        'snapshotHash',
      ]) ||
      !isPlainObject(raw.operation) ||
      !keysOnly(raw.operation, ['projectPath', 'sessionId', 'originalRequestId']) ||
      !isPlainObject(raw.parent) ||
      !keysOnly(raw.parent, ['projectPath', 'sessionId', 'originalRequestId']) ||
      !isPlainObject(raw.author) ||
      !isPlainObject(raw.author.params) ||
      typeof raw.episodeId !== 'string' ||
      !raw.episodeId ||
      !keysOnly(raw.author, ['originalRequestId', 'toolOccurrence', 'params']) ||
      raw.author.params.episodeId !== raw.episodeId ||
      typeof raw.author.originalRequestId !== 'string' ||
      ![
        raw.submissionId,
        raw.inputEntryId,
        raw.taskId,
        raw.toolTaskId,
        raw.checkpoint.revision,
      ].every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
      ![
        raw.originalBindingHash,
        raw.authorBindingHash,
        raw.paramsHash,
        raw.checkpoint.snapshotHash,
      ].every((hash) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) ||
      typeof raw.conversationId !== 'string' ||
      !/^[1-9][0-9]*$/.test(raw.conversationId) ||
      raw.checkpoint.projectPath !== projectPath ||
      raw.checkpoint.parentSessionId !== parentSessionId ||
      nativeSourceHash(raw.operation) !== nativeSourceHash(operation) ||
      raw.parent.projectPath !== projectPath ||
      raw.parent.sessionId !== parentSessionId ||
      raw.author.originalRequestId === raw.parent.originalRequestId
    )
      return sessionRefusal('native-chapter-author-proof-invalid');
    const proof = raw as unknown as NativeChapterAuthorContinuation;
    parseNativeLiveToolOccurrence(proof.author.toolOccurrence);
    const previous = tx.getSync<{
      snapshot_json: string;
      snapshot_hash: string;
      operation_json: string;
    }>(
      'SELECT snapshot_json,snapshot_hash,operation_json FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
      projectPath,
      parentSessionId,
      proof.checkpoint.runId,
      proof.checkpoint.revision,
    );
    const prior = JSON.parse(previous?.snapshot_json ?? 'null') as unknown;
    const local = chapterAuthorBinding(tx, operation);
    const parent = parseNativeOperationSnapshot(
      local.revisions[OPERATION_REVISION],
    ).parentOperation;
    if (
      !previous ||
      !isPlainObject(prior) ||
      !isResumableAuthorCheckpointSnapshot(prior) ||
      prior.runId !== proof.checkpoint.runId ||
      previous.snapshot_hash !== proof.checkpoint.snapshotHash ||
      nativeSourceHash(prior) !== proof.checkpoint.snapshotHash ||
      nativeSourceHash(JSON.parse(previous.operation_json)) !== nativeSourceHash(operation) ||
      !parent?.toolOccurrence ||
      nativeSourceHash(parent.operation) !== nativeSourceHash(proof.parent) ||
      !isPlainObject(value.artifacts.chapter_brief_input) ||
      value.artifacts.chapter_brief_input.episodeId !== proof.episodeId
    )
      return sessionRefusal('native-chapter-author-checkpoint-mismatch');
    const oldAssistant = chapterRecord(
      tx,
      'entries',
      Number(parent.toolOccurrence.sourceMessageId.slice(3)),
    );
    const message =
      isPlainObject(oldAssistant) && Array.isArray(oldAssistant.model)
        ? oldAssistant.model[0]
        : undefined;
    const calls =
      isPlainObject(message) && Array.isArray(message.content)
        ? message.content.filter((part) => isPlainObject(part) && part.type === 'toolCall')
        : [];
    const oldCall = calls[parent.toolOccurrence.callIndex];
    if (
      !isPlainObject(oldCall) ||
      !isPlainObject(oldCall.arguments) ||
      oldCall.arguments.episodeId !== proof.episodeId
    )
      return sessionRefusal('native-chapter-author-original-episode-mismatch');
    const authorParams = proof.author.params as Record<string, unknown>;
    for (const key of ['chapterId', 'sceneIds'])
      if (
        nativeSourceHash(oldCall.arguments[key] ?? null) !==
        nativeSourceHash(authorParams[key] ?? null)
      )
        return sessionRefusal('native-chapter-author-target-changed');
    if (intake) intake.proof = proof;
    return proof;
  };
  const chapterCheckpoints = createNativeChapterCheckpointStore({
    projectPath,
    now,
    isLiveRunning: (tx, parentSessionId, _row, operation) => {
      const key = chapterOperationKey(operation);
      if (
        chapterCancellationCaptures.has(key) ||
        chapterAuthorActive.has(key) ||
        chapterCancellationWrites.has(key)
      )
        return true;
      const host = mutable.state;
      if (!host || host.closed) return false;
      const checkIds =
        chapterAuthorIntakes.length > 0
          ? [operation.sessionId]
          : [parentSessionId, operation.sessionId];
      const placeholders = checkIds.map(() => '?').join(',');
      const maps = tx.allSync<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id IN (${placeholders}) AND map_kind IN ('session','child','oneshot')`,
        projectPath,
        ...checkIds,
      );
      return maps.some(
        (m) => host.activeTurns.has(m.conversation_id) || externalTurns.has(m.conversation_id),
      );
    },
    qualify: (tx, operation, cancelling, parentSessionId, snapshot) =>
      inChapterAuthorScope(chapterAuthorProof(tx, operation, parentSessionId, snapshot), () => {
        const host = mutable.state;
        if (!host || host.closed)
          return sessionRefusal('native-chapter-checkpoint-host-unavailable');
        const original = exactOperationBindingInTx(
          host,
          tx,
          operation,
          cancelling ? 'history' : false,
        );
        if (original.snapshot.rootSource !== 'chapter-chain')
          return sessionRefusal('native-chapter-checkpoint-source-unsupported');
        if (!cancelling) assertNativeOperationToolsSettledInTx(tx, original.lineage);
        let deadlineMs: number | undefined;
        for (const ref of original.lineage) {
          // The recursive exact qualification above already validated each live occurrence.
          // Re-entering a placed parent without its occurrence would require a final answer.
          const maps = tx.allSync<{ conversation_id: string }>(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
            projectPath,
            ref.sessionId,
          );
          const row =
            maps.length === 1
              ? tx.getSync<{ binding_json: string }>(
                  'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                  maps[0].conversation_id,
                  ref.originalRequestId,
                )
              : undefined;
          const frozen = JSON.parse(row?.binding_json ?? 'null');
          if (
            !isPlainObject(frozen) ||
            !isPlainObject(frozen.authority) ||
            !isPlainObject(frozen.authority.revisions)
          )
            return sessionRefusal('native-chapter-checkpoint-lineage-binding-unavailable');
          if (frozen.authority.revisions[MANUAL_CHAPTER_REVISION] !== undefined) {
            const manual = readNativeManualChapterInTx(tx, ref, actor);
            if (
              manual.conversationId !== maps[0].conversation_id ||
              manual.author.packetSha256 !== frozen.authority.revisions[MANUAL_CHAPTER_REVISION]
            )
              return sessionRefusal('native-manual-chapter-checkpoint-binding-mismatch');
            continue; // A genuine author write has no generation/CLI controls to invent.
          }
          const controls = JSON.parse(
            String(frozen.authority.revisions[TURN_CONTROLS_REVISION]),
          ) as NativeTurnControls;
          if (controls.cliBudget !== undefined) {
            const budget = cliObservedBudgetSchema.parse(controls.cliBudget);
            deadlineMs = Math.min(deadlineMs ?? Infinity, budget.deadlineMs);
          }
        }
        const binding = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          original.conversationId,
          operation.originalRequestId,
        );
        if (!binding) return sessionRefusal('native-chapter-checkpoint-binding-unavailable');
        const cancelled =
          tx.getSync<{ cancelled: number }>(
            "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            original.conversationId,
          )?.cancelled === 1;
        const execution = qualifyChapterExecution(tx, original, parentSessionId, cancelling);
        if (
          execution.cancelledOwner ||
          chapterCancellationWrites.has(chapterOperationKey(operation))
        )
          exactOperationBindingInTx(host, tx, operation, true);
        return {
          actor,
          bindingHash: nativeSourceHash(JSON.parse(binding.binding_json)),
          ...execution,
          cancelled,
          ...(chapterCancellationWrites.has(chapterOperationKey(operation))
            ? { capturedCancellation: true as const }
            : {}),
          ...(deadlineMs === undefined ? {} : { deadlineMs }),
        };
      }),
    qualifyExplicitAbortHistory: (tx, operation, parentSessionId) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('native-chapter-checkpoint-host-unavailable');
      // Requalify the immutable original and its revocation, without requiring its
      // old filesystem basis to become current after a separate author edit.
      const original = exactOperationBindingInTx(host, tx, operation, true);
      if (
        original.snapshot.rootSource !== 'chapter-chain' ||
        qualifyChapterExecution(tx, original, parentSessionId, true).acceptedOwner !== true
      )
        return sessionRefusal('native-chapter-checkpoint-aborted-history-owner-not-accepted');
      assertNativeOperationToolsSettledInTx(tx, original.lineage);
    },
    qualifyReadonlyFallbackTransition: (tx, previous, next) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('native-chapter-checkpoint-host-unavailable');
      const original = exactOperationBindingInTx(host, tx, previous, false);
      const successor = exactOperationBindingInTx(host, tx, next, false);
      const origin = JSON.parse(
        successor.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
      ) as ConfiguredOrigin;
      if (
        !isPlainObject(origin) ||
        origin.kind !== 'operation' ||
        !origin.readonlyFallback ||
        !sameRunBudgetBindingBlock(original.block, successor.block)
      )
        return sessionRefusal('native-chapter-checkpoint-operation-swapped');
      // Captured root must match this checkpoint's immutable previous operation.
      const proof = origin.readonlyFallback;
      const captured = readReadonlyFallbackInTx(
        host,
        tx,
        proof.failed,
        proof.target,
        successor.snapshot,
        true,
        previous,
      );
      if (nativeSourceHash(captured.facts) !== nativeSourceHash(proof.facts))
        return sessionRefusal('native-writer-readonly-fallback-proof-changed');
    },
  });

  const readConfiguredOriginInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    origin: ConfiguredOrigin,
    existingTool = false,
    admittedLocal?: NativeOperationSnapshot,
  ): {
    block: PiRunBudgetBindingBlock;
    conversationId: string;
    revisions: Record<string, string>;
    selection: NativeConfiguredRole;
    lineage?: readonly PiNativeOperationRef[];
    executionBudget?: DiscussionExecutionBudget;
  } => {
    if (origin.kind === 'discussion') return late.discussionPlans.qualify(tx, origin);
    if (origin.kind === 'operation') {
      if (origin.readonlyFallback) {
        const proof = origin.readonlyFallback;
        if (
          !isPlainObject(proof) ||
          proof.version !== 1 ||
          !isPlainObject(proof.failed) ||
          !isPlainObject(proof.target) ||
          !isPlainObject(proof.facts)
        )
          return sessionRefusal('native-writer-readonly-fallback-proof-corrupt');
        const current = readReadonlyFallbackInTx(
          host,
          tx,
          proof.failed,
          proof.target,
          admittedLocal,
        );
        if (
          nativeSourceHash(current.facts) !== nativeSourceHash(proof.facts) ||
          nativeSourceHash(current.parent.operation) !== nativeSourceHash(origin.operation) ||
          nativeSourceHash(current.parent.toolOccurrence) !==
            nativeSourceHash(origin.toolOccurrence) ||
          origin.role !== 'writer-draft'
        )
          return sessionRefusal('native-writer-readonly-fallback-proof-changed');
      }
      let occurrence = origin.toolOccurrence;
      if (
        occurrence !== undefined &&
        admittedLocal?.parentOperation !== undefined &&
        nativeSourceHash(admittedLocal.parentOperation) ===
          nativeSourceHash({
            operation: origin.operation,
            role: origin.role,
            toolOccurrence: origin.toolOccurrence,
          })
      ) {
        const ownMap = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          admittedLocal.sessionId,
        );
        const own =
          ownMap.length === 1
            ? tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                ownMap[0].conversation_id,
                admittedLocal.originalRequestId,
              )
            : undefined;
        const ownBinding = JSON.parse(own?.binding_json ?? '') as {
          authority?: { actor?: string; projectPath?: string; revisions?: Record<string, string> };
        };
        const ownOpText = ownBinding.authority?.revisions?.[OPERATION_REVISION];
        const ownOpMatches =
          ownOpText === JSON.stringify(admittedLocal) ||
          (typeof ownOpText === 'string' &&
            (() => {
              try {
                return (
                  canonicalJsonHash(parseNativeOperationSnapshot(ownOpText) as unknown as Json) ===
                  canonicalJsonHash(admittedLocal as unknown as Json)
                );
              } catch {
                return false;
              }
            })());
        if (
          ownBinding.authority?.actor !== actor ||
          ownBinding.authority.projectPath !== projectPath ||
          !ownOpMatches
        )
          return sessionRefusal('native-operation-member-original-unavailable');
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          origin.operation.sessionId,
        );
        if (maps.length !== 1)
          return sessionRefusal('native-operation-member-parent-map-unavailable');
        if (
          tx.getSync<{ status: string }>(
            'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(maps[0].conversation_id),
            origin.operation.originalRequestId,
          )?.status === 'done'
        )
          occurrence = undefined;
      }
      const root = exactOperationBindingInTx(host, tx, origin.operation, false, occurrence);
      if (root.snapshot.rootKind === 'source-update') {
        const original = readNativeSourceUpdateInTx(tx, { operation: origin.operation, actor });
        sourceUpdateClaimInTx(tx, origin.operation, original.packetHash, true);
        if (origin.role !== 'source-update-world' || origin.toolOccurrence !== undefined)
          return sessionRefusal('native-source-update-model-purpose-denied');
      }
      const resolvedRole = resolveConfiguredRoleSelection(root.snapshot.roles, origin.role);
      if (!resolvedRole) return sessionRefusal('native-operation-role-unavailable');
      if (
        !existingTool &&
        (origin.role === 'chain-mutation' || (origin.role === 'dialogue-root' && !origin.enhanced))
      )
        return sessionRefusal('native-operation-role-model-purpose-denied');
      let selection = parseNativeConfiguredRole(resolvedRole);
      if (origin.enhanced) {
        const enhancement = origin.enhanced;
        const capture = root.snapshot.enhancedGeneration;
        const goal = readNativeEnhancedGoalState(tx, enhancement.ref);
        // P0 B-01: Pre-chain R18 direct trigger runs before a goal row is created.
        // Authorize explicit phase==='direct' using the frozen snapshot's direct pool
        // when no goal row exists yet; still refuse completed/cancelled goals.
        const directAssignments = capture ? selectNativeDirectAssignments(capture.config) : [];
        const preChainDirectEligible =
          enhancement.phase === 'direct' &&
          !goal &&
          Boolean(capture) &&
          (capture!.config.r18TagDirectTrigger ||
            Boolean(capture!.config.tracks?.r18?.r18TagDirectTrigger)) &&
          Number.isSafeInteger(enhancement.directIndex) &&
          (enhancement.directIndex as number) >= 0 &&
          (enhancement.directIndex as number) < directAssignments.length;
        if (
          !capture ||
          enhancement.role !== origin.role ||
          nativeSourceHash(enhancement.ref.operation) !== nativeSourceHash(origin.operation) ||
          (!preChainDirectEligible &&
            (!goal || goal.state.completed || goal.state.stage === 'cancelled'))
        )
          return sessionRefusal('native-enhanced-selection-original-unavailable');
        const currentModels = readModelConfigFromDisk();
        assertNativeEnhancedDecisionModelsCurrent(capture, currentModels);
        selection = nativeEnhancedRole(selection, capture, enhancement, currentModels);
        if (enhancement.phase === 'tvd') {
          if (!goal?.state.solverTools)
            return sessionRefusal('native-enhanced-workspace-manifest-unavailable');
          selection = {
            ...selection,
            toolCandidates: [...(selection.toolCandidates ?? []), ...goal.state.solverTools],
          };
        }
      }
      const allowedEnablers =
        selection.enabledByTools ??
        (selection.enabledByTool !== undefined ? [selection.enabledByTool] : undefined);
      if (allowedEnablers !== undefined && root.snapshot.parentOperation === undefined) {
        const controls = readTurnControls<NativeTurnControls>(
          root.revisions[TURN_CONTROLS_REVISION],
          { projectPath },
        )!;
        const hasManifestGrant = allowedEnablers.every((toolId) =>
          controls.toolManifest?.some((tool) => tool.id === toolId),
        );
        const matchesOccurrence =
          origin.toolOccurrence === undefined ||
          allowedEnablers.includes(
            origin.toolOccurrence.toolName as (typeof allowedEnablers)[number],
          );
        if (!hasManifestGrant || !matchesOccurrence)
          return sessionRefusal('native-operation-role-tool-grant-unavailable');
      }
      return { ...root, selection };
    }
    if (origin.kind === 'preparation') {
      const facts = readNativePreparationFacts(tx, {
        witness: origin.witness,
        authority: host.runtime.authority,
        actor,
        projectPath,
      });
      if (facts.block === undefined) return sessionRefusal('native-preparation-domain-unavailable');
      const mappings = tx.allSync<{ business_id: string; parent_business_id: string | null }>(
        "SELECT business_id,parent_business_id FROM closure_pi_session_map WHERE project_path = ? AND conversation_id = ? AND map_kind IN ('session','child','oneshot')",
        projectPath,
        origin.witness.conversationId,
      );
      if (mappings.length !== 1) return sessionRefusal('native-preparation-map-unsupported');
      let selection: NativeConfiguredRole;
      if (facts.revisions[OPERATION_REVISION] !== undefined) {
        const vision = parseNativeOperationSnapshot(facts.revisions[OPERATION_REVISION]).roles
          .vision;
        if (vision === undefined)
          return sessionRefusal('native-vision-model-unconfigured: 请在模型角色设置中配置识图模型');
        selection = parseNativeConfiguredRole(vision);
      } else {
        if (facts.revisions[VISION_ROLE_REVISION] === undefined)
          return sessionRefusal('native-vision-model-unconfigured: 请在模型角色设置中配置识图模型');
        selection = parseNativeConfiguredRole(JSON.parse(facts.revisions[VISION_ROLE_REVISION]));
      }
      if (facts.revisions[OPERATION_ORIGIN_REVISION] !== undefined) {
        const parentOrigin = JSON.parse(
          facts.revisions[OPERATION_ORIGIN_REVISION],
        ) as ConfiguredOrigin;
        if (parentOrigin.kind !== 'operation')
          return sessionRefusal('native-preparation-nested-origin-unsupported');
        const root = readConfiguredOriginInTx(host, tx, parentOrigin);
        if (!sameRunBudgetBindingBlock(facts.block, root.block))
          return sessionRefusal('native-preparation-domain-mismatch');
      }
      let explicitParent: string | undefined;
      if (mappings[0].parent_business_id !== null) {
        const parents = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          mappings[0].parent_business_id,
        );
        if (parents.length !== 1)
          return sessionRefusal('native-preparation-parent-map-unsupported');
        explicitParent = parents[0].conversation_id;
      }
      assertFrozenNativeParents(
        host,
        tx,
        origin.witness.conversationId,
        explicitParent,
        facts.revisions[TURN_CONTROLS_REVISION],
      );
      readNativeAuthorityChainInTx(host, tx, origin.witness.conversationId, ['readonly']);
      return {
        conversationId: origin.witness.conversationId,
        block: facts.block,
        revisions: facts.revisions,
        selection,
      };
    }
    if (origin.kind !== 'vision') return sessionRefusal('native-operation-origin-unsupported');
    const mappings = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      origin.sessionId,
    );
    if (mappings.length !== 1) return sessionRefusal('native-vision-map-unsupported');
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      mappings[0].conversation_id,
      origin.originalRequestId,
    );
    const original = JSON.parse(binding?.binding_json ?? '') as {
      authority?: { revisions?: Record<string, string> };
    };
    const revisions = original.authority?.revisions;
    if (revisions === undefined) return sessionRefusal('native-vision-binding-unavailable');
    const controls = JSON.parse(revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls;
    const witness = readOneShotOriginInTx(host, tx, {
      sessionId: origin.sessionId,
      originalRequestId: origin.originalRequestId,
      toolOccurrence: origin.toolOccurrence,
      modelRef: controls.modelRef,
      fallbacks: controls.fallbacks,
      thinkingLevel: originalThinkingControl(controls),
      generation: controls.generation ?? undefined,
      maxOutputTokens: controls.outputCapTokens,
      configuredRoleWitness: true,
    });
    // The separate role is available only when the real intake froze the dedicated vision setting.
    if (revisions[VISION_ROLE_REVISION] === undefined)
      return sessionRefusal('native-vision-model-unconfigured: 请在模型角色设置中配置识图模型');
    const selection = parseNativeConfiguredRole(JSON.parse(revisions[VISION_ROLE_REVISION]));
    return { ...witness, revisions, selection };
  };

  const discoverOperationFamilyInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    source: 'decon',
    prefix: string,
  ) => {
    if (source !== 'decon' || !/^decon:decon-[0-9a-f]{12}:$/.test(prefix))
      return sessionRefusal('native-operation-family-locator-invalid');
    const operations: PiNativeOperationRef[] = [];
    const seen = new Set<string>();
    let cursor = Number.MAX_SAFE_INTEGER,
      complete = false;
    for (let page = 0; page < 64; page++) {
      const rows = tx.allSync<{
        rowid: number;
        conversation_id: string;
        request_id: string;
        binding_json: string;
      }>(
        'SELECT rowid,conversation_id,request_id,binding_json FROM closure_pi_bindings WHERE rowid<? ORDER BY rowid DESC LIMIT 512',
        cursor,
      );
      for (const row of rows) {
        const binding = JSON.parse(row.binding_json) as unknown;
        if (
          !isPlainObject(binding) ||
          !isPlainObject(binding.authority) ||
          !isPlainObject(binding.authority.revisions)
        )
          return sessionRefusal('native-operation-family-binding-corrupt');
        const text = binding.authority.revisions[OPERATION_REVISION];
        if (text === undefined) continue;
        const snapshot = parseNativeOperationSnapshot(text);
        if (
          snapshot.parentOperation !== undefined ||
          snapshot.rootSource !== source ||
          !snapshot.rootInvocationKey.startsWith(prefix)
        )
          continue;
        const operation = {
          projectPath,
          sessionId: snapshot.sessionId,
          originalRequestId: snapshot.originalRequestId,
        };
        const original = exactOperationBindingInTx(host, tx, operation, 'history');
        if (
          row.conversation_id !== original.conversationId ||
          row.request_id !== snapshot.originalRequestId
        )
          return sessionRefusal('native-operation-family-root-identity-corrupt');
        const identity = operation.sessionId + '\0' + operation.originalRequestId;
        if (!seen.has(identity)) {
          seen.add(identity);
          operations.push(operation);
        }
      }
      if (rows.length < 512) {
        complete = true;
        break;
      }
      cursor = rows[rows.length - 1].rowid;
    }
    if (!complete) return sessionRefusal('native-operation-family-discovery-exhausted');
    const businessPrefix = `oneshot:${source}:${prefix}`;
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND substr(business_id,1,?)=? LIMIT 32769",
      projectPath,
      businessPrefix.length,
      businessPrefix,
    );
    if (maps.length > 32768)
      return sessionRefusal('native-operation-family-mapping-scan-exhausted');
    for (const mapping of maps) {
      const rows = tx.allSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? LIMIT 129',
        mapping.conversation_id,
      );
      if (
        !rows.length &&
        isNeverAdmittedOperationMap(tx, {
          projectPath,
          actor,
          conversationId: mapping.conversation_id,
        })
      )
        continue;
      if (!rows.length || rows.length > 128)
        return sessionRefusal('native-operation-family-original-bindings-unavailable');
      for (const row of rows) {
        const binding = JSON.parse(row.binding_json) as {
          authority?: { revisions?: Record<string, string> };
        };
        if (
          binding.authority?.revisions?.[OPERATION_REVISION] === undefined &&
          binding.authority?.revisions?.[OPERATION_ORIGIN_REVISION] === undefined
        )
          return sessionRefusal('native-operation-family-original-unmappable');
      }
    }
    return operations;
  };

  const configuredRoleCap = (
    host: ProjectHostState,
    selection: NativeConfiguredRole,
    requested?: number,
    apiDefault?: number,
  ): number | undefined => {
    const plan = host.gateway.chatgptPlan(selection.modelRef);
    if (plan) {
      const explicit = requested ?? selection.maxOutputTokens;
      if (
        explicit !== undefined &&
        (!Number.isSafeInteger(explicit) ||
          plan.hardLimits === undefined ||
          explicit < PLAN_MAX_OUTPUT)
      )
        return sessionRefusal('chatgpt-plan-request-output-cap-unsupported');
      return plan.hardLimits?.maxOutputTokens;
    }
    const resolved = (options.resolveExternalModel ?? resolveModel)(selection.modelRef);
    if (apiDefault !== undefined && (!Number.isSafeInteger(apiDefault) || apiDefault < 1))
      return sessionRefusal('native-operation-output-cap-exceeded');
    if (isCliProtocol(resolved.protocol)) {
      const cap = requested ?? selection.maxOutputTokens;
      if (
        cap !== undefined &&
        (!Number.isSafeInteger(cap) ||
          cap < 1 ||
          (selection.maxOutputTokens !== undefined && cap > selection.maxOutputTokens))
      )
        return sessionRefusal('native-operation-output-cap-exceeded');
      return cap;
    }
    const providerId = resolveAssignmentProviderId(
      selection.modelRef.keyId,
      true,
      selection.fallbacks,
      undefined,
      selection.generation,
    );
    host.gateway.ensureModel({ ...selection.modelRef, background: true, providerId });
    const bound = (
      host.gateway.models.getModel(providerId, selection.modelRef.modelId) as
        | { closureHardLimits?: GatewayModelHardLimits }
        | undefined
    )?.closureHardLimits;
    if (bound === undefined)
      return (
        requested ?? apiDefault ?? selection.maxOutputTokens ?? selection.apiDefaultMaxOutputTokens
      );
    const cap =
      requested ??
      apiDefault ??
      selection.maxOutputTokens ??
      selection.apiDefaultMaxOutputTokens ??
      bound.maxOutputTokens;
    if (
      !Number.isSafeInteger(cap) ||
      cap < 1 ||
      cap > bound.maxOutputTokens ||
      (selection.maxOutputTokens !== undefined && cap > selection.maxOutputTokens)
    )
      return sessionRefusal('native-operation-output-cap-exceeded');
    return cap;
  };
  const retiredModelRetryCaptures = new WeakSet<object>();
  const resolveExplicitModelRetryInTx = (
    tx: BetterSqliteTransactionContext,
    root: ReturnType<typeof exactOperationBindingInTx>,
    input: PiNativeOperationOneShotInput,
  ): { attempt: number; revision?: string } => {
    if (input.modelRetryCapture === undefined) return { attempt: input.attempt };
    const captured = readNativeModelRetryCapture(input.modelRetryCapture, {
      projectPath,
      source: input.source,
      rootInvocationKey: root.snapshot.rootInvocationKey,
      role: input.role,
      callKey: input.invocationKey,
    });
    if (captured === undefined) return { attempt: input.attempt };
    if (retiredModelRetryCaptures.has(input.modelRetryCapture))
      return sessionRefusal('native-model-retry-intent-retired');
    if (![1, 2].includes(input.attempt))
      return sessionRefusal('native-model-retry-relative-attempt-unsupported');
    const businessId = `oneshot:${input.source}:${input.invocationKey}`;
    const prefix = businessId + ':author-attempt:';
    const mappings = tx.allSync<{ conversation_id: string; business_id: string }>(
      "SELECT conversation_id,business_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND (business_id=? OR substr(business_id,1,?)=?) LIMIT 129",
      projectPath,
      businessId,
      prefix.length,
      prefix,
    );
    if (mappings.length > 128) return sessionRefusal('native-model-retry-window-exhausted');
    const rows: Array<{
      request_id: string;
      binding_json: string;
      conversationId: string;
      businessId: string;
    }> = [];
    for (const mapping of mappings) {
      if (
        mapping.business_id !== businessId &&
        !/^[2-9][0-9]*$|^1[0-9]+$/.test(mapping.business_id.slice(prefix.length))
      )
        return sessionRefusal('native-model-retry-map-unqualified');
      if (
        tx.getSync(
          'SELECT 1 FROM closure_pi_occurrences WHERE session_id IN (?,?) LIMIT 1',
          mapping.business_id,
          mapping.conversation_id,
        ) ||
        tx.getSync(
          "SELECT 1 FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')!='pi.generation' LIMIT 1",
          Number(mapping.conversation_id),
        )
      )
        return sessionRefusal('native-model-retry-effect-or-window-unqualified');
      const own = tx.allSync<{ request_id: string; binding_json: string }>(
        'SELECT request_id,binding_json FROM closure_pi_bindings WHERE conversation_id=? LIMIT 129',
        mapping.conversation_id,
      );
      rows.push(
        ...own.map((row) => ({
          ...row,
          conversationId: mapping.conversation_id,
          businessId: mapping.business_id,
        })),
      );
    }
    if (!rows.length) return { attempt: input.attempt };
    if (rows.length > 128) return sessionRefusal('native-model-retry-window-exhausted');
    const providers = new Set<string>();
    let maximum = 0;
    const bases = new Set<number>();
    const selection = parseNativeConfiguredRole(root.snapshot.roles[input.role]);
    for (const row of rows) {
      const binding = JSON.parse(row.binding_json) as Record<string, unknown>;
      if (
        !isPlainObject(binding.authority) ||
        !isPlainObject(binding.authority.revisions) ||
        !isPlainObject(binding.authority.model) ||
        binding.authority.actor !== actor ||
        binding.authority.projectPath !== projectPath
      )
        return sessionRefusal('native-model-retry-binding-unqualified');
      const refs = binding.authority.revisions;
      const snapshot = parseNativeOperationSnapshot(refs[OPERATION_REVISION]);
      const budget = readRunBudgetFromBindingJson(row.binding_json);
      const controls = readTurnControls<NativeTurnControls>(refs[TURN_CONTROLS_REVISION], {
        projectPath,
      });
      if (
        snapshot.rootSource !== input.source ||
        (snapshot.rootInvocationKey !== input.invocationKey &&
          snapshot.rootInvocationKey !==
            `${input.invocationKey}:author-attempt:${snapshot.rootAttempt}`) ||
        snapshot.rootRole !== input.role ||
        snapshot.originalRequestId !== row.request_id ||
        row.request_id !== `${row.businessId}#${snapshot.rootAttempt}` ||
        budget.kind !== 'block' ||
        !sameRunBudgetBindingBlock(budget.block, root.block) ||
        !isPlainObject(controls) ||
        !Array.isArray(controls.toolManifest) ||
        controls.toolManifest.length !== 0 ||
        canonicalJsonHash(controls.modelRef as Json) !==
          canonicalJsonHash(selection.modelRef as unknown as Json) ||
        canonicalJsonHash(snapshot.parentOperation?.operation as unknown as Json) !==
          canonicalJsonHash(input.operation as unknown as Json)
      )
        return sessionRefusal('native-model-retry-source-unqualified');
      providers.add(String(binding.authority.model.provider));
      maximum = Math.max(maximum, snapshot.rootAttempt);
      const submissions = tx.allSync<{ record: string }>(
        "SELECT record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.type')='input' AND json_extract(record,'$.requestId')=? LIMIT 2",
        Number(row.conversationId),
        row.request_id,
      );
      if (submissions.length !== 1) return sessionRefusal('native-model-retry-input-not-retired');
      const submission = JSON.parse(submissions[0].record);
      const user =
        typeof submission.entry === 'number'
          ? JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM entries WHERE id=?',
                submission.entry,
              )?.record ?? 'null',
            )
          : undefined;
      if (
        !isPlainObject(submission) ||
        !['unanswered', 'done'].includes(submission.status as string) ||
        submission.requestId !== row.request_id ||
        String(submission.conversationId) !== row.conversationId ||
        !isPlainObject(user) ||
        user.kind !== 'pi.user' ||
        String(user.conversationId) !== row.conversationId ||
        user.id !== submission.entry
      )
        return sessionRefusal('native-model-retry-input-not-retired');
      if (refs[MODEL_RETRY_REVISION] !== undefined) {
        const action = JSON.parse(String(refs[MODEL_RETRY_REVISION]));
        if (
          !isPlainObject(action) ||
          action.version !== 1 ||
          action.logicalInvocationKey !== input.invocationKey ||
          typeof action.actionId !== 'string' ||
          !Number.isSafeInteger(action.baseAttempt) ||
          (action.baseAttempt as number) < 1 ||
          ![1, 2].includes(action.relativeAttempt as number) ||
          snapshot.rootAttempt !==
            (action.baseAttempt as number) + (action.relativeAttempt as number) - 1
        )
          return sessionRefusal('native-model-retry-action-corrupt');
        if (action.actionId === captured.actionId) bases.add(action.baseAttempt as number);
      }
    }
    const attempts = mappings.flatMap((mapping) =>
      tx.allSync<{
        actor: string;
        phase: string;
        conversation_id: string;
        task_id: string;
        model_provider: string;
        model_id: string;
        status: string;
      }>(
        "SELECT actor,phase,conversation_id,task_id,model_provider,model_id,status FROM closure_pi_attempts WHERE conversation_id=? AND status!='denied' LIMIT 129",
        mapping.conversation_id,
      ),
    );
    if (attempts.length > 128) return sessionRefusal('native-model-retry-attempt-window-exhausted');
    for (const attempt of attempts) {
      const task = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id=?',
          Number(attempt.task_id),
        )?.record ?? 'null',
      );
      if (
        attempt.actor !== actor ||
        attempt.phase !== 'generation' ||
        !providers.has(attempt.model_provider) ||
        attempt.model_id !== selection.modelRef.modelId ||
        !['settled', 'unknown', 'aborted'].includes(attempt.status) ||
        !isPlainObject(task) ||
        task.id !== Number(attempt.task_id) ||
        task.kind !== 'pi.generation' ||
        String(task.conversationId) !== attempt.conversation_id ||
        !isPlainObject(task.state) ||
        task.state.status !== 'terminal'
      )
        return sessionRefusal('native-model-retry-attempt-not-retired');
    }
    if (bases.size > 1 || (input.attempt === 2 && !bases.size))
      return sessionRefusal('native-model-retry-action-unprovable');
    if (input.source === 'source-update')
      assertSourceUpdateFamilyRetiredInTx(tx, input.operation, actor);
    const base = bases.size ? [...bases][0] : maximum + 1;
    const attempt = base + input.attempt - 1;
    if (!Number.isSafeInteger(attempt))
      return sessionRefusal('native-model-retry-ordinal-unsupported');
    return {
      attempt,
      revision: JSON.stringify({
        version: 1,
        actionId: captured.actionId,
        baseAttempt: base,
        relativeAttempt: input.attempt,
        logicalInvocationKey: input.invocationKey,
      }),
    };
  };

  const modelRetryCalls = new WeakMap<object, { revision: string; logicalInvocationKey: string }>();

  const selectedRoleCall = async (
    host: ProjectHostState,
    input: PiNativeOperationOneShotInput | PiNativePreparationOneShotInput | PiNativeOneShotInput,
    origin: ConfiguredOrigin,
  ) => {
    const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
      readConfiguredOriginInTx(host, tx, origin),
    );
    const selection = original.selection;
    const jsonCompletionAllowance = qualifyNativeJsonCompletionAllowance(
      input.jsonCompletionAllowance,
      {
        source: input.source,
        role: origin.role,
        callKey: `${modelRetryCalls.get(input)?.logicalInvocationKey ?? input.invocationKey}#${input.attempt}`,
      },
    );
    const markdownOutputAllocation = qualifyNativeMarkdownOutputAllocation(
      input.markdownOutputAllocation,
      {
        source: input.source,
        role: origin.role,
        callKey: `${modelRetryCalls.get(input)?.logicalInvocationKey ?? input.invocationKey}#${input.attempt}`,
        systemPrompt: input.systemPrompt,
        userContent: input.userContent,
        generation: selection.generation,
        jsonCompletionAllowance: input.jsonCompletionAllowance,
      },
    );
    if (
      jsonCompletionAllowance !== undefined &&
      (origin.kind !== 'operation' ||
        parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).rootSource !==
          input.source)
    )
      return sessionRefusal('native-json-completion-operation-unqualified');
    if (
      markdownOutputAllocation !== undefined &&
      (origin.kind !== 'operation' ||
        parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).rootSource !==
          input.source)
    )
      return sessionRefusal('native-markdown-output-allocation-operation-unqualified');
    const planPreparation = host.gateway.prepareChatgptPlan?.(
      selection.modelRef,
      input.abort ?? new AbortController().signal,
    );
    if (planPreparation) {
      try {
        await planPreparation;
      } catch (error) {
        if (input.abort?.aborted) throw new Error('pi one-shot: aborted', { cause: error });
        throw error;
      }
      if (input.abort?.aborted) throw new Error('pi one-shot: aborted');
    }
    const cap = configuredRoleCap(
      host,
      selection,
      input.maxOutputTokens,
      'apiDefaultMaxOutputTokens' in input ? input.apiDefaultMaxOutputTokens : undefined,
    );
    if (
      cap !== undefined &&
      (!Number.isSafeInteger(cap) ||
        cap < 1 ||
        (selection.maxOutputTokens !== undefined && cap > selection.maxOutputTokens))
    )
      return sessionRefusal('native-operation-output-cap-exceeded');
    const shot: PiNativeOneShotInput = {
      projectPath,
      source: input.source,
      invocationKey: input.invocationKey,
      attempt: input.attempt,
      systemPrompt: input.systemPrompt,
      userContent: structuredClone(input.userContent),
      ...(jsonCompletionAllowance === undefined ? {} : { jsonCompletionAllowance }),
      ...(markdownOutputAllocation === undefined ? {} : { markdownOutputAllocation }),
      ...('history' in input && input.history !== undefined
        ? { history: structuredClone(input.history) }
        : {}),
      modelRef: selection.modelRef,
      fallbacks: selection.fallbacks,
      thinkingLevel: selection.thinkingLevel,
      generation: selection.generation,
      ...(cap === undefined ? {} : { maxOutputTokens: cap }),
      abort: input.abort,
      onDelta: input.onDelta,
      onGenerationDelta: input.onGenerationDelta,
      onFallback: input.onFallback,
      onModelSelected: input.onModelSelected,
    };
    const apiOnlyOutputCap =
      cap !== undefined &&
      input.maxOutputTokens === undefined &&
      selection.maxOutputTokens === undefined
        ? true
        : undefined;
    const sourceRevisions = 'sourceRevisions' in input ? input.sourceRevisions : undefined;
    if (
      sourceRevisions !== undefined &&
      Object.entries(sourceRevisions).some(
        ([key, value]) =>
          key.startsWith('closure.') || key.startsWith('origin-') || typeof value !== 'string',
      )
    )
      return sessionRefusal('native-operation-source-revisions-invalid');
    const refs: Record<string, string> = {
      ...sourceRevisions,
      [OPERATION_ORIGIN_REVISION]: JSON.stringify(origin),
      'origin-parent-conversation': original.conversationId,
      [OPERATION_CALL_KEY_REVISION]: input.invocationKey,
      ...(('validateSource' in input && input.validateSource !== undefined) ||
      sourceRevisions?.native_chapter_source_basis !== undefined ||
      original.revisions['closure.operation-source-validation'] === 'required'
        ? { 'closure.operation-source-validation': 'required' }
        : {}),
      ...(original.lineage === undefined
        ? {}
        : { [OPERATION_LINEAGE_REVISION]: JSON.stringify(original.lineage) }),
      ...(origin.kind === 'operation' ? { 'origin-session': origin.operation.sessionId } : {}),
      ...(origin.kind === 'operation'
        ? parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).roles.vision ===
          undefined
          ? {}
          : {
              [VISION_ROLE_REVISION]: JSON.stringify(
                parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).roles.vision,
              ),
            }
        : { [VISION_ROLE_REVISION]: JSON.stringify(selection) }),
    };
    // The complete business goal was frozen at the original native intake.
    // A chapter's first reviewer/writer call is a member generation, not a new
    // goal. Keep its own physical prompt while retaining the original privately.
    if (
      origin.kind === 'operation' &&
      original.revisions['closure.enhanced-original-input'] !== undefined
    )
      refs['closure.enhanced-original-input'] =
        original.revisions['closure.enhanced-original-input'];
    let local: NativeOperationSnapshot | undefined;
    if (origin.kind === 'operation') {
      const root = parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]);
      const sessionId = `oneshot:${input.source}:${input.invocationKey}`;
      local = {
        version: 1,
        projectPath,
        planId: root.planId,
        ceilingTokens: root.ceilingTokens,
        roles: { ...root.roles, [origin.role]: selection },
        authorPermissionMode: root.authorPermissionMode,
        ...(root.modelBilling === undefined ? {} : { modelBilling: root.modelBilling }),
        ...(root.multiUnitLimits === undefined ? {} : { multiUnitLimits: root.multiUnitLimits }),
        ...(root.enhancedGeneration === undefined
          ? {}
          : { enhancedGeneration: root.enhancedGeneration }),
        ...(root.projectFiles === undefined ? {} : { projectFiles: root.projectFiles }),
        sessionId,
        originalRequestId: `${sessionId}#${input.attempt}`,
        rootRole: origin.role,
        rootCallKey: `${input.invocationKey}#${input.attempt}`,
        rootSource: input.source,
        rootInvocationKey: input.invocationKey,
        rootAttempt: input.attempt,
        parentOperation: {
          operation: origin.operation,
          role: origin.role,
          ...(origin.toolOccurrence === undefined ? {} : { toolOccurrence: origin.toolOccurrence }),
        },
        parentLineage: original.lineage,
      };
      refs[OPERATION_REVISION] = JSON.stringify(local);
    }
    delete refs[MODEL_RETRY_REVISION];
    const retryRevision = modelRetryCalls.get(input);
    if (retryRevision !== undefined) refs[MODEL_RETRY_REVISION] = retryRevision.revision;
    delete refs[JSON_COMPLETION_ALLOWANCE_REVISION];
    if (jsonCompletionAllowance !== undefined)
      refs[JSON_COMPLETION_ALLOWANCE_REVISION] = JSON.stringify(jsonCompletionAllowance);
    delete refs[MARKDOWN_OUTPUT_ALLOCATION_REVISION];
    if (markdownOutputAllocation !== undefined)
      refs[MARKDOWN_OUTPUT_ALLOCATION_REVISION] = JSON.stringify(markdownOutputAllocation);
    if (
      origin.kind === 'operation' &&
      local &&
      input.source === 'chapter-chain' &&
      origin.toolOccurrence !== undefined &&
      (origin.readonlyFallback !== undefined ||
        (sourceRevisions?.native_chapter_source_basis !== undefined &&
          'onOperationBound' in input &&
          input.onOperationBound !== undefined))
    ) {
      if (origin.readonlyFallback)
        refs[WRITER_READONLY_FALLBACK_REVISION] = JSON.stringify(origin.readonlyFallback);
      refs[chapterExecutionRevision] = await host.runtime.adapter.transactionSyncQueued((tx) =>
        captureChapterExecution(
          tx,
          origin.operation,
          origin.toolOccurrence!,
          original.conversationId,
          {
            sessionId: local!.sessionId,
            requestId: local!.originalRequestId,
            invocationKey: local!.rootInvocationKey,
            role: origin.role,
            attempt: local!.rootAttempt,
          },
          origin.readonlyFallback ? 'readonly-fallback' : 'initial',
        ),
      );
    }
    if (apiOnlyOutputCap) refs['closure.api-only-output-cap'] = String(cap);
    if (selection.apiOnlyGenerationKeys?.length)
      refs['closure.api-only-generation-keys'] = JSON.stringify(selection.apiOnlyGenerationKeys);
    operationCalls.set(shot, {
      ...(jsonCompletionAllowance === undefined ? {} : { jsonCompletionAllowance }),
      ...(markdownOutputAllocation === undefined ? {} : { markdownOutputAllocation }),
      ...(local === undefined ? {} : { snapshot: local }),
      origin,
      block: original.block,
      role: origin.role,
      sourceRevisions: refs,
      ...(apiOnlyOutputCap ? { apiOnlyOutputCap } : {}),
      ...(selection.apiOnlyGenerationKeys?.length
        ? { apiOnlyGenerationKeys: selection.apiOnlyGenerationKeys }
        : {}),
      ...(selection.maxRounds === undefined ? {} : { cliVisibleRoundsCap: selection.maxRounds }),
      parentConversationId: original.conversationId,
      ...('onOperationBound' in input && input.onOperationBound !== undefined
        ? { onOperationBound: input.onOperationBound }
        : {}),
      validateSource:
        'validateSource' in input && input.validateSource !== undefined
          ? input.validateSource
          : sourceValidators.get(original.conversationId),
    });
    const result = await late.ports.runNativeOneShot(shot);
    return local === undefined
      ? result
      : {
          ...result,
          operation: {
            projectPath,
            sessionId: local.sessionId,
            originalRequestId: local.originalRequestId,
          },
        };
  };

  const readProfileAutoSourceInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    input: {
      sessionId: string;
      originalRequestId: string;
      toolOccurrence: PiNativeLiveToolOccurrence;
      params: unknown;
    },
  ) => {
    const maps = tx.allSync<{ conversation_id: string }>(
      `SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')`,
      projectPath,
      input.sessionId,
    );
    if (maps.length !== 1) return sessionRefusal('native-profile-original-map-unsupported');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      maps[0].conversation_id,
      input.originalRequestId,
    );
    const binding = JSON.parse(row?.binding_json ?? '') as {
      authority?: { revisions?: Record<string, string> };
    };
    const controls = readTurnControls<NativeTurnControls>(
      binding.authority?.revisions?.[TURN_CONTROLS_REVISION],
      { projectPath },
    )!;
    if (
      !isPlainObject(input.params) ||
      !['discussion', 'execution'].includes(controls.permissionMode ?? '') ||
      input.toolOccurrence.toolName !== 'author_profile_update'
    )
      return sessionRefusal('native-profile-auto-permission-denied');
    // The shell may normalize only the retired transport flag. Recover the exact
    // original model arguments before qualifying the live tool witness/hash.
    const assistant = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=?',
        Number(input.toolOccurrence.sourceMessageId.slice(3)),
      )?.record ?? 'null',
    );
    const calls = assistant?.model?.[0]?.content?.filter(
      (part: unknown) => isPlainObject(part) && part.type === 'toolCall',
    );
    const call = Array.isArray(calls) ? calls[input.toolOccurrence.callIndex] : undefined;
    const params =
      isPlainObject(call) && isPlainObject(call.arguments) ? call.arguments : undefined;
    if (
      !params ||
      call.id !== input.toolOccurrence.callId ||
      call.name !== 'author_profile_update' ||
      (nativeSourceHash(params) !== nativeSourceHash(input.params) &&
        nativeSourceHash({ ...params, autoApply: true }) !== nativeSourceHash(input.params)) ||
      (params.autoApply !== undefined && typeof params.autoApply !== 'boolean') ||
      typeof params.note !== 'string'
    )
      return sessionRefusal('native-profile-auto-original-payload-mismatch');
    const note = sanitizeProfileNoteLines(params.note.trim());
    if (!note || note.length > 4000) return sessionRefusal('native-profile-auto-note-unsupported');
    const spec = captureToolManifest(controls.toolManifest ?? []).find(
      (tool) => tool.id === 'author_profile_update',
    );
    const selected =
      host.toolVisibility.get(maps[0].conversation_id)?.selection ??
      toolSelections.get(maps[0].conversation_id);
    if (
      !spec ||
      toolOriginalRequests.get(maps[0].conversation_id) !== input.originalRequestId ||
      !selected?.some((candidate) => JSON.stringify(candidate) === JSON.stringify(spec))
    )
      return sessionRefusal('native-profile-auto-manifest-unavailable');
    const witness = readOneShotOriginInTx(host, tx, {
      sessionId: input.sessionId,
      originalRequestId: input.originalRequestId,
      modelRef: controls.modelRef,
      fallbacks: controls.fallbacks,
      thinkingLevel: originalThinkingControl(controls),
      generation: controls.generation ?? undefined,
      toolOccurrence: input.toolOccurrence,
      configuredRoleWitness: true,
      nativeAuthorParamsHash: canonicalJsonHash(params as Json),
    });
    const withinWorkbenchCap = (permissions: readonly string[]) =>
      permissions.some((mode) => mode === 'discussion' || mode === 'execution');
    if (!withinWorkbenchCap(witness.authority.permissions) || !witness.liveProducer)
      return sessionRefusal('native-profile-auto-original-permission-denied');
    for (const ancestor of readNativeAuthorityChainInTx(host, tx, witness.conversationId))
      if (!withinWorkbenchCap(ancestor.permissions))
        return sessionRefusal('native-profile-auto-ancestor-permission-denied');
    const workId = options.resolveWorkbenchIdentity?.().workId;
    if (!workId) return sessionRefusal('native-profile-work-identity-unavailable');
    assertWorkbenchInheritedEffect(tx, host.runtime.authority, {
      projectPath,
      sessionId: input.sessionId,
      conversationId: witness.conversationId,
      workId,
      actor,
      originalRequestId: input.originalRequestId,
      effect: {
        taskId: input.originalRequestId,
        toolId: 'author_profile_update',
        targets: [{ domain: 'profile', id: 'author' }],
      },
    });
    return { witness, spec, note, bindingHash: nativeSourceHash(binding) };
  };

  const runOperationTool = async <T>(
    host: ProjectHostState,
    input: {
      operation: PiNativeOperationRef;
      role: string;
      invocationKey: string;
      toolId: string;
      params: unknown;
      validateSource?: () => void | Promise<void>;
      rootToolOccurrence?: PiNativeLiveToolOccurrence;
      conversationId?: string;
      requestId?: string;
      toolOccurrence?: PiNativeLiveToolOccurrence;
      discussionOrigin?: DiscussionClaimOrigin;
    },
    execute: (context: PiNativeOccurrenceContext) => Promise<T>,
  ): Promise<T> => {
    if (input.role === 'author-profile-auto') {
      if (input.toolId !== 'author_profile_update' || !input.toolOccurrence)
        return sessionRefusal('native-profile-original-live-source-required');
      const originalInput = {
        sessionId: input.operation.sessionId,
        originalRequestId: input.operation.originalRequestId,
        toolOccurrence: structuredClone(input.toolOccurrence),
        params: structuredClone(input.params),
      };
      const operation = Object.freeze({ ...input.operation });
      const read = (tx: BetterSqliteTransactionContext) => {
        const source = readProfileAutoSourceInTx(host, tx, originalInput);
        const live = source.witness.liveProducer!;
        const producer: NativeToolProducer = {
          version: 1,
          operation,
          role: 'author-profile-auto',
          conversationId: source.witness.conversationId,
          requestId: operation.originalRequestId,
          invocationKey: `pi.tool:${live.toolTaskId}`,
          toolId: 'author_profile_update',
          paramsHash: '',
          params: null,
          manifestRevision: source.spec.manifestRevision ?? nativeSourceHash(source.spec),
          lineage: [operation],
          toolOccurrence: originalInput.toolOccurrence,
          toolTaskId: live.toolTaskId,
          generationTaskId: live.taskId,
          submissionId: live.submissionId,
          profileAutoSource: JSON.parse(
            JSON.stringify({ bindingHash: source.bindingHash, witness: source.witness }),
          ) as Json,
        };
        return { producer, note: source.note };
      };
      const producer = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const current = read(tx);
        const sessionId = nativeToolSessionId(current.producer);
        const row = tx.getSync<{ revisions_json: string }>(
          "SELECT revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
          sessionId,
        );
        const target = captureAuthorProfileTarget();
        if (row) {
          const saved = parseNativeToolProducer(
            (JSON.parse(row.revisions_json) as Record<string, string>)[
              NATIVE_TOOL_PRODUCER_REVISION
            ],
          );
          const operand = nativeProfileAutoOperand(saved);
          qualifyAuthorProfileTarget(operand.target);
          if (
            operand.note !== current.note ||
            nativeSourceHash({ ...saved, params: null, paramsHash: '' }) !==
              nativeSourceHash(current.producer)
          )
            return sessionRefusal('native-profile-auto-original-marker-conflict');
          return saved;
        }
        if (
          tx.getSync(
            'SELECT 1 FROM closure_pi_occurrences WHERE occurrence_key=?',
            `${sessionId}:leaf`,
          )
        )
          return sessionRefusal('native-profile-auto-original-marker-unavailable');
        const params = JSON.parse(
          JSON.stringify({ version: 1, note: current.note, target, atMs: now() }),
        ) as Json;
        return { ...current.producer, params, paramsHash: nativeSourceHash(params) };
      });
      const operand = nativeProfileAutoOperand(producer);
      return executeNativeOperationTool({
        adapter: host.runtime.adapter,
        authority: host.runtime.authority,
        services: host.runtime.services,
        actor,
        projectPath,
        producer,
        params: producer.params,
        execute,
        validateSource: sourceValidators.get(producer.conversationId),
        ...(options.onAuthorApplyPreSettle
          ? {
              beforeSettle: (occurrenceKey: string) =>
                options.onAuthorApplyPreSettle!({
                  occurrenceKey,
                  targetId: 'author_profile',
                  targetKind: 'author-profile-note',
                }),
            }
          : {}),
        qualify: (tx) => {
          const current = read(tx);
          qualifyAuthorProfileTarget(operand.target);
          if (
            current.note !== operand.note ||
            nativeSourceHash({
              ...current.producer,
              params: producer.params,
              paramsHash: producer.paramsHash,
            }) !== nativeSourceHash(producer)
          )
            return sessionRefusal('native-profile-auto-source-drift');
        },
      });
    }
    if (
      !input.invocationKey ||
      ![
        ...NATIVE_CHAPTER_SOURCE_TOOL_IDS,
        ...NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS,
        'record_episode_mentions',
        'record_arc_audit',
        'atlas_edit',
        'atlas_operation',
      ].includes(input.toolId)
    )
      return sessionRefusal('native-operation-tool-purpose-unsupported');
    input = {
      ...input,
      operation: Object.freeze({ ...input.operation }),
      params: JSON.parse(JSON.stringify(input.params)),
    };
    const read = (tx: BetterSqliteTransactionContext): NativeToolProducer => {
      if (input.toolId === 'atlas_edit' || input.toolId === 'atlas_operation') {
        const { step } = readAtlasStepInTx(tx, input.operation, actor);
        if (
          step.role !== input.role ||
          (step.role === 'atlas-design' ? 'atlas_edit' : 'atlas_operation') !== input.toolId ||
          !input.toolOccurrence ||
          !input.rootToolOccurrence ||
          nativeSourceHash(input.toolOccurrence) !== nativeSourceHash(input.rootToolOccurrence)
        )
          return sessionRefusal('native-atlas-purpose-required');
      }
      if (input.discussionOrigin && input.toolId !== 'chapter_read')
        return sessionRefusal('workbench-discussion-readonly-source-required');
      const original = input.discussionOrigin
        ? late.discussionPlans.qualify(tx, input.discussionOrigin)
        : readConfiguredOriginInTx(
            host,
            tx,
            {
              kind: 'operation',
              operation: input.operation,
              role: input.role,
              toolOccurrence: input.rootToolOccurrence,
            },
            true,
          );
      const spec = captureToolManifest(original.selection.toolCandidates ?? []).find(
        (candidate) => candidate.id === input.toolId,
      );
      if (spec === undefined) return sessionRefusal('native-operation-tool-manifest-unavailable');
      if (
        original.selection.permissionMode === undefined ||
        !isNativePermissionMode(original.selection.permissionMode)
      )
        return sessionRefusal('native-operation-tool-permission-denied');
      const authorityChain = readNativeAuthorityChainInTx(host, tx, original.conversationId);
      const localRootOp = original.revisions[OPERATION_REVISION]
        ? parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION])
        : undefined;
      let permissionChain = authorityChain;
      if (localRootOp?.rootKind === 'child' && localRootOp.rootSource === 'chapter-chain') {
        if (authorityChain.length > 1) {
          permissionChain = authorityChain.slice(1);
        } else if (localRootOp.parentOperation?.operation) {
          const parentMaps = tx.allSync<{ conversation_id: string }>(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
            projectPath,
            localRootOp.parentOperation.operation.sessionId,
          );
          if (parentMaps.length === 1)
            permissionChain = readNativeAuthorityChainInTx(host, tx, parentMaps[0].conversation_id);
        }
      }
      for (const authority of permissionChain)
        if (!permitsNativeMode(authority.permissions, original.selection.permissionMode))
          return sessionRefusal('native-operation-tool-ancestor-permission-denied');
      let live: NativeLiveToolProducer | undefined;
      const conversationId = input.conversationId ?? original.conversationId;
      const requestId = input.requestId ?? input.operation.originalRequestId;
      if (input.toolOccurrence !== undefined) {
        const own = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          conversationId,
          requestId,
        );
        const binding = JSON.parse(own?.binding_json ?? '') as {
          authority: { revisions: Record<string, string> };
        };
        const controls = readTurnControls<NativeTurnControls>(
          binding.authority.revisions[TURN_CONTROLS_REVISION],
          { projectPath },
        )!;
        const selected =
          host.toolVisibility.get(conversationId)?.selection ?? toolSelections.get(conversationId);
        if (
          toolOriginalRequests.get(conversationId) !== requestId ||
          !selected?.some((candidate) => JSON.stringify(candidate) === JSON.stringify(spec))
        )
          return sessionRefusal('native-operation-tool-current-selection-denied');
        const mappings = tx.allSync<{ business_id: string }>(
          "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          conversationId,
        );
        if (mappings.length !== 1)
          return sessionRefusal('native-operation-tool-own-map-unsupported');
        const ownOrigin = readOneShotOriginInTx(host, tx, {
          sessionId: mappings[0].business_id,
          originalRequestId: requestId,
          modelRef: controls.modelRef,
          thinkingLevel: originalThinkingControl(controls),
          fallbacks: controls.fallbacks,
          generation: controls.generation ?? undefined,
          maxOutputTokens: controls.outputCapTokens,
          toolOccurrence: input.toolOccurrence,
          configuredRoleWitness: true,
        });
        if (
          !sameRunBudgetBindingBlock(ownOrigin.block, original.block) ||
          !controls.toolManifest?.some(
            (candidate) => JSON.stringify(candidate) === JSON.stringify(spec),
          )
        )
          return sessionRefusal('native-operation-tool-own-assignment-mismatch');
        live = ownOrigin.liveProducer;
        if (live === undefined)
          return sessionRefusal('native-operation-tool-live-producer-unavailable');
        if (live.paramsHash !== nativeSourceHash(input.params))
          return sessionRefusal('native-operation-tool-live-params-mismatch');
      }
      if (input.toolId === 'record_arc_audit') {
        if (input.role !== 'chain-mutation' || !isPlainObject(input.params))
          return sessionRefusal('native-arc-publication-purpose');
        const request = recordArcAuditRequestSchema.parse(input.params);
        const completed = readNativeCompletedArcAuditInTx(tx, request.nativeCompletedInput!);
        assertNativeArcPublicationTarget(completed, request);
        if (
          nativeSourceHash(completed.witness.locator.operation) !==
          nativeSourceHash(input.operation)
        )
          return sessionRefusal('native-arc-publication-foreign-operation');
      }
      const root = exactOperationBindingInTx(
        host,
        tx,
        input.operation,
        false,
        input.rootToolOccurrence,
      );
      if (input.toolId === 'record_episode_mentions') {
        const accepted = readNativeChapterAcceptedInputInTx(tx, {
          operation: input.operation,
          actor,
          readOriginal: () => root,
          readAcceptReceipts: (paramsHash) =>
            readOperationSourceReceiptsInTx(host, tx, input.operation, undefined, { paramsHash }),
        });
        const scope = currentChainNodeScope();
        if (
          input.role !== 'chain-mutation' ||
          input.toolOccurrence ||
          input.rootToolOccurrence ||
          conversationId !== root.conversationId ||
          requestId !== input.operation.originalRequestId ||
          !scope ||
          !isPlainObject(input.params) ||
          !isNativeMentionInvocation(accepted.executionKey, input.invocationKey)
        )
          return sessionRefusal('native-mention-original-node-required');
        assertNativeChapterLedgerScope(accepted, scope, input.toolId, input.params);
        const parent =
          accepted.original.kind === 'manual-chapter'
            ? accepted.original.author.operation
            : accepted.original.parent;
        const parents = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
          projectPath,
          parent.sessionId,
        );
        if (parents.length !== 1) return sessionRefusal('native-mention-workbench-parent-required');
        const identity = resolveProjectWorkIdentity(projectPath);
        if (!identity.ok) return sessionRefusal('native-mention-work-required');
        assertWorkbenchInheritedEffect(tx, host.runtime.authority, {
          projectPath,
          sessionId: parent.sessionId,
          conversationId: parents[0].conversation_id,
          workId: identity.identity.workId,
          actor,
          originalRequestId: parent.originalRequestId,
          effect: {
            taskId: parent.originalRequestId,
            toolId: input.toolId,
            targets: [{ domain: 'derived', id: accepted.episodeId }],
          },
        });
        if (!scope.nativeExecution)
          return sessionRefusal('native-mention-original-attempt-required');
        const prefix = `chain:${accepted.executionKey}:node:mention-ledger-node:revision:${scope.nativeExecution.attempt}:tool:`;
        if (!input.invocationKey.startsWith(prefix))
          return sessionRefusal('native-mention-original-attempt-required');
      }
      if (root.snapshot.rootKind === 'manual-chapter' && input.toolId === 'write_world_events') {
        const manual = assertNativeManualChapterCurrentInTx(tx, input.operation, actor);
        if (
          input.role !== 'chain-mutation' ||
          input.toolOccurrence ||
          input.rootToolOccurrence ||
          conversationId !== manual.conversationId ||
          requestId !== input.operation.originalRequestId ||
          !new RegExp(
            `^chain:chapter:${input.operation.sessionId}:node:world-merge-node:revision:[1-9][0-9]*:tool:[1-9][0-9]*:write_world_events$`,
          ).test(input.invocationKey)
        )
          return sessionRefusal('native-manual-chapter-world-node-required');
        const saved = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: input.operation.sessionId,
          forCancellation: true,
        });
        const snapshot = saved?.snapshot;
        const artifacts =
          isPlainObject(snapshot) && isPlainObject(snapshot.artifacts)
            ? snapshot.artifacts
            : undefined;
        const accepted =
          artifacts && isPlainObject(artifacts.chapter_accept)
            ? artifacts.chapter_accept
            : undefined;
        const draft =
          artifacts && isPlainObject(artifacts['draft.initial'])
            ? artifacts['draft.initial']
            : undefined;
        const landed =
          artifacts && isPlainObject(artifacts.native_manual_pre_extraction_landing)
            ? artifacts.native_manual_pre_extraction_landing
            : undefined;
        const parsed = publishWorldGenerationRequestSchema.safeParse(input.params);
        const native =
          artifacts && isPlainObject(artifacts.native_chain_execution)
            ? artifacts.native_chain_execution
            : undefined;
        const nodes = native && isPlainObject(native.nodes) ? native.nodes : undefined;
        const failedWorld =
          nodes && isPlainObject(nodes['world-merge-node']) ? nodes['world-merge-node'] : undefined;
        const attempt =
          /^chain:chapter:.*:node:world-merge-node:revision:([1-9][0-9]*):tool:[1-9][0-9]*:write_world_events$/.exec(
            input.invocationKey,
          );
        const claimed = tx.getSync<{
          status: string;
          claim_id: string | null;
          run_id: string;
          revision: number;
          snapshot_hash: string;
        }>(
          'SELECT status,claim_id,run_id,revision,snapshot_hash FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
          projectPath,
          input.operation.sessionId,
        );
        // A real UI retry has consumed this exact retained checkpoint. Its body
        // keeps the original accept run and still needs the actual receipt below.
        const retry =
          !!saved &&
          isPlainObject(snapshot) &&
          snapshot.status === 'paused' &&
          snapshot.currentNodeId === 'world-merge-node' &&
          claimed?.status === 'consumed' &&
          !!claimed.claim_id &&
          claimed.run_id === saved.ref.runId &&
          claimed.revision === saved.ref.revision &&
          claimed.snapshot_hash === saved.ref.snapshotHash &&
          failedWorld?.completed === false &&
          Number.isSafeInteger(failedWorld.attempt) &&
          !!attempt &&
          Number(attempt[1]) === Number(failedWorld.attempt) + 1;
        const postLandingRunning =
          isChapterFinalLandingReady(snapshot) ||
          (isPlainObject(snapshot) &&
            snapshot.status === 'running' &&
            isChapterFinalLandingReady({ ...snapshot, currentNodeId: 'route-agent' }));
        if (
          !saved ||
          !artifacts ||
          nativeSourceHash(saved.operation) !== nativeSourceHash(input.operation) ||
          (!postLandingRunning && !retry) ||
          !accepted ||
          !landed ||
          !parsed.success ||
          nativeSourceHash(landed.candidate) !== nativeSourceHash(accepted) ||
          accepted.chapterId !== manual.artifact.packet.chapterId ||
          (!retry && accepted.runId !== saved.ref.runId) ||
          typeof draft?.text !== 'string' ||
          parsed.data.generation.episodeId !== manual.artifact.packet.request.episodeId ||
          parsed.data.generation.basis?.draftSha256 !==
            createHash('sha256')
              .update(chapterFinalSourceText(artifacts, draft.text) ?? '', 'utf8')
              .digest('hex')
        )
          return sessionRefusal('native-manual-chapter-world-saved-candidate-required');
        const params = {
          chapterId: accepted.chapterId,
          runId: accepted.runId,
          candidate: accepted.candidate,
          ...(Array.isArray(accepted.storyDecisions) && accepted.storyDecisions.length
            ? { storyDecisions: accepted.storyDecisions }
            : {}),
          ...(manual.artifact.packet.createPlan
            ? {
                createPlan: manual.artifact.packet.createPlan,
                episodeId: manual.artifact.packet.request.episodeId,
              }
            : {}),
        };
        const receipts = readOperationSourceReceiptsInTx(host, tx, input.operation, undefined, {
          paramsHash: nativeSourceHash(params),
        });
        if (receipts.length !== 1 || receipts[0].kind !== 'native-chapter-source-mutation')
          return sessionRefusal('native-manual-chapter-world-body-receipt-required');
      }
      return {
        version: 1,
        ...(input.discussionOrigin
          ? { discussionSource: JSON.parse(JSON.stringify(input.discussionOrigin)) as Json }
          : {}),
        operation: input.operation,
        role: input.role,
        conversationId,
        requestId,
        invocationKey: input.invocationKey,
        toolId: input.toolId,
        paramsHash: nativeSourceHash(input.params),
        params: input.params as import('@closure/shared-contracts').Json,
        manifestRevision:
          spec.manifestRevision ?? nativeSourceHash(JSON.parse(JSON.stringify(spec))),
        lineage: root.lineage,
        ...(input.rootToolOccurrence === undefined
          ? {}
          : { rootToolOccurrence: input.rootToolOccurrence }),
        ...(input.toolOccurrence === undefined ? {} : { toolOccurrence: input.toolOccurrence }),
        ...(live === undefined
          ? {}
          : {
              generationTaskId: live.taskId,
              toolTaskId: live.toolTaskId,
              submissionId: live.submissionId,
            }),
      };
    };
    const producer = await host.runtime.adapter.transactionSyncQueued(read);
    const validateSource = input.validateSource ?? sourceValidators.get(producer.conversationId);
    if (validateSource === undefined) {
      const required = await host.runtime.adapter.transactionSyncQueued(
        (tx) =>
          exactOperationBindingInTx(host, tx, input.operation, false, input.rootToolOccurrence)
            .revisions['closure.operation-source-validation'] === 'required',
      );
      if (required) return sessionRefusal('native-operation-source-validator-unavailable');
    }
    if (
      input.toolId === 'accept_chapter_candidate' ||
      (input.toolId === 'story_sync_apply' && input.role === 'chain-mutation') ||
      (input.toolId === 'write_world_events' &&
        producer.role === 'chain-mutation' &&
        producer.lineage.length === 1 &&
        producer.operation.sessionId.startsWith('manual-chapter-'))
    ) {
      if (!validateSource)
        return sessionRefusal('native-chapter-parent-source-validator-unavailable');
      const parent = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const bound = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          false,
          input.rootToolOccurrence,
        );
        const origin = bound.snapshot.parentOperation;
        if (bound.snapshot.rootKind === 'manual-chapter') {
          const manual = assertNativeManualChapterCurrentInTx(tx, input.operation, actor);
          return { conversationId: manual.conversationId, operation: input.operation };
        }
        if (!origin?.toolOccurrence || origin.toolOccurrence.toolName !== 'write_chapter')
          return sessionRefusal('native-chapter-parent-original-unavailable');
        const live = readConfiguredOriginInTx(
          host,
          tx,
          {
            kind: 'operation',
            operation: origin.operation,
            role: origin.role,
            toolOccurrence: origin.toolOccurrence,
          },
          true,
        );
        if (toolOriginalRequests.get(live.conversationId) !== origin.operation.originalRequestId)
          return sessionRefusal('native-chapter-parent-turn-inactive');
        return { conversationId: live.conversationId, operation: origin.operation };
      });
      const current = chapterParentSourceGuards.get(parent.conversationId);
      if (current && current.requestId !== parent.operation.originalRequestId)
        return sessionRefusal('native-chapter-parent-source-owner-conflict');
      if (!current) {
        chapterParentSourceGuards.set(parent.conversationId, {
          requestId: parent.operation.originalRequestId,
          anchor: input.operation,
          family: parent.operation,
        });
        const prior = sourceValidators.get(parent.conversationId);
        sourceValidators.set(parent.conversationId, async () => {
          await prior?.();
          await validateSource();
        });
      }
    }
    return executeNativeOperationTool({
      adapter: host.runtime.adapter,
      authority: host.runtime.authority,
      services: host.runtime.services,
      actor,
      projectPath,
      producer,
      params: input.params as import('@closure/shared-contracts').Json,
      validateSource,
      execute,
      qualify: (tx) => {
        const current = read(tx);
        if (nativeSourceHash(current) !== nativeSourceHash(producer))
          return sessionRefusal('native-operation-tool-source-drift');
      },
    });
  };

  const readSessionWitness = (
    host: ProjectHostState,
    sessionId: string,
    revisions?: Record<string, string>,
  ) =>
    host.runtime.adapter.transactionSyncQueued((tx) => {
      const mappings = tx.allSync<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session', 'child') AND business_id = ?`,
        projectPath,
        sessionId,
      );
      if (mappings.length !== 1)
        return sessionRefusal(
          mappings.length === 0 ? 'native-session-missing' : 'native-session-map-ambiguous',
        );
      const conversationId = mappings[0].conversation_id;
      const chain = readNativeAuthorityChainInTx(host, tx, conversationId);
      for (const [key, revision] of Object.entries(revisions ?? {})) {
        if (chain[0].revisions[key] !== revision)
          return sessionRefusal('native-session-revision-mismatch');
      }
      return { conversationId, chain };
    });

  const assertSessionWitness = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    sessionId: string,
    witness: { conversationId: string; chain: readonly PiAuthorityBinding[] },
  ): void => {
    const mappings = tx.allSync<{ conversation_id: string }>(
      `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session', 'child') AND business_id = ?`,
      projectPath,
      sessionId,
    );
    if (mappings.length !== 1 || mappings[0].conversation_id !== witness.conversationId) {
      return sessionRefusal('native-session-map-drift');
    }
    const current = readNativeAuthorityChainInTx(host, tx, witness.conversationId);
    if (
      current.length !== witness.chain.length ||
      current.some((binding, index) => {
        const original = witness.chain[index];
        return (
          binding.scopeId !== original.scopeId ||
          binding.inputRevision !== original.inputRevision ||
          binding.cancelGeneration !== original.cancelGeneration ||
          binding.basisEpoch !== original.basisEpoch
        );
      })
    )
      return sessionRefusal('native-session-authority-drift');
  };

  const assertLiveOwnerLease = (
    host: ProjectHostState,
    assertActiveTurn: () => void,
    captured: { assertCurrent(): void },
  ) => {
    assertActiveTurn();
    withNativeReadonlySnapshot(projectPath, (tx) => {
      host.runtime.owner.guard(tx);
      const lease = tx.getSync<{ lease_expires_at_ms: number }>(
        'SELECT lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1',
      );
      if (!lease || lease.lease_expires_at_ms <= now())
        throw new Error('native-original-request-live-owner-unavailable');
    });
    captured.assertCurrent();
  };
  const captureOriginalRequestBookend = (
    input: NativeOriginalRequestBookendInput,
  ): NativeOriginalRequestBookend => {
    assertProject(input.projectPath);
    const captured = captureNativeOriginalRequestRecord({ ...input, actor: input.actor ?? actor });
    const host = mutable.state,
      token = host?.activeTurns.get(captured.original.conversationId);
    if (
      input.toolOccurrence === undefined &&
      token?.requestId !== captured.original.originalRequestId
    )
      return captured;
    if (!host || !token || token.requestId !== captured.original.originalRequestId)
      throw new Error('native-original-request-live-owner-unavailable');
    const assertActiveTurn = () => {
      if (token.abort.aborted) throw new Error('native-original-request-cancelled');
      if (
        mutable.state !== host ||
        host.closed ||
        host.activeTurns.get(captured.original.conversationId) !== token ||
        token.requestId !== captured.original.originalRequestId
      )
        throw new Error('native-original-request-live-owner-unavailable');
    };
    assertActiveTurn();
    host.runtime.owner.renew(host.runtime.adapter);
    const assertCurrent = () => assertLiveOwnerLease(host, assertActiveTurn, captured);
    assertCurrent();
    return Object.freeze({ original: captured.original, assertCurrent });
  };
  const captureOriginalRequestBookendQueued = async (
    input: NativeOriginalRequestBookendInput,
  ): Promise<NativeOriginalRequestBookend> => {
    assertProject(input.projectPath);
    const captured = captureNativeOriginalRequestRecord({ ...input, actor: input.actor ?? actor });
    const host = mutable.state,
      token = host?.activeTurns.get(captured.original.conversationId);
    if (
      input.toolOccurrence === undefined &&
      token?.requestId !== captured.original.originalRequestId
    )
      return captured;
    if (!host || !token || token.requestId !== captured.original.originalRequestId)
      throw new Error('native-original-request-live-owner-unavailable');
    const assertActiveTurn = () => {
      if (token.abort.aborted) throw new Error('native-original-request-cancelled');
      if (
        mutable.state !== host ||
        host.closed ||
        host.activeTurns.get(captured.original.conversationId) !== token ||
        token.requestId !== captured.original.originalRequestId
      )
        throw new Error('native-original-request-live-owner-unavailable');
    };
    assertActiveTurn();
    await host.runtime.owner.renewQueued(host.runtime.adapter);
    const assertCurrent = () => assertLiveOwnerLease(host, assertActiveTurn, captured);
    assertCurrent();
    return Object.freeze({ original: captured.original, assertCurrent });
  };
  const captureOriginalRequestParentQueued = async (
    input: NativeOriginalRequestBookendInput,
  ): Promise<NativeOriginalRequestParent> => {
    assertProject(input.projectPath);
    characterGraphLifetime.signal.throwIfAborted();
    const captured = captureNativeOriginalRequestParentRecord({
      ...input,
      actor: input.actor ?? actor,
    });
    const host = mutable.state,
      token = host?.activeTurns.get(captured.original.conversationId);
    if (!host || !token || token.requestId !== captured.original.originalRequestId)
      throw new Error('native-original-request-live-owner-unavailable');
    const assertActiveTurn = () => {
      characterGraphLifetime.signal.throwIfAborted();
      token.abort.throwIfAborted();
      token.lifetime.signal.throwIfAborted();
      if (
        mutable.state !== host ||
        host.closed ||
        mutable.closing ||
        mutable.restoreOwner ||
        host.activeTurns.get(captured.original.conversationId) !== token
      )
        throw new Error('native-original-request-live-owner-unavailable');
    };
    assertActiveTurn();
    await host.runtime.owner.renewQueued(host.runtime.adapter);
    const assertCurrent = () => assertLiveOwnerLease(host, assertActiveTurn, captured);
    assertCurrent();
    return Object.freeze({
      original: captured.original,
      assertCurrent,
      signal: AbortSignal.any([token.abort, characterGraphLifetime.signal, token.lifetime.signal]),
    });
  };

  late.chapterAuthorActive = chapterAuthorActive;
  late.chapterAuthorWitnessInTx = chapterAuthorWitnessInTx;
  late.chapterOperationKey = chapterOperationKey;
  late.enhancedConversationService = enhancedConversationService;
  late.enhancedGoalContinuationControllers = enhancedGoalContinuationControllers;
  late.enhancedGoalControllers = enhancedGoalControllers;
  late.inChapterAuthorScope = inChapterAuthorScope;
  late.readConfiguredOriginInTx = readConfiguredOriginInTx;

  return {
    assertSessionWitness,
    captureChapterExecution,
    captureOriginalRequestBookend,
    captureOriginalRequestBookendQueued,
    captureOriginalRequestParentQueued,
    chapterAuthorActive,
    chapterAuthorBinding,
    chapterAuthorIntakes,
    chapterAuthorProof,
    chapterCancellationCaptures,
    chapterCancellationWrites,
    chapterCheckpoints,
    chapterExecutionRevision,
    chapterOperationKey,
    chapterRecord,
    collectNativeProjectPreflightContext,
    configuredRoleCap,
    deferredTurnFinishes,
    discoverOperationFamilyInTx,
    enhancedActivities,
    enhancedConversationHooks,
    enhancedConversationIntakes,
    enhancedConversationService,
    enhancedConversations,
    enhancedDecisionContinuations,
    enhancedDecisionLifetime,
    enhancedForceEffectiveRefs,
    enhancedGoalContinuationControllers,
    enhancedGoalControllers,
    enhancedGoalRestorers,
    enhancedGoalViewInTx,
    enhancedInitialOutcomeRefs,
    enhancedOriginalWorkflowPendingInTx,
    enhancedPublishedDecisions,
    enhancedSolverVisibility,
    isNativeSafetyRefusalAssistantMessage,
    isNativeSafetyRefusalOutcome,
    isNativeSafetyRefusalText,
    isParentChainLiveInHost,
    modelRetryCalls,
    normalizedHostProjectKey,
    prepareEnhancedDialoguePreflight,
    readConfiguredOriginInTx,
    readProfileAutoSourceInTx,
    readReadonlyFallbackInTx,
    readSessionWitness,
    releaseEnhancedDialogue,
    researchReportInTx,
    resolveExplicitModelRetryInTx,
    restoreEnhancedDialogue,
    restoreResearchReport,
    retainEnhancedActivity,
    retiredModelRetryCaptures,
    runOperationTool,
    safetyRefusalFallbackConversations,
    selectedRoleCall,
  };
}

export type HostEnhancedAndChapterSupport = ReturnType<typeof createHostEnhancedAndChapterSupport>;
