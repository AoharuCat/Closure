import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  createNativeEnhancedConversation,
  type NativeEnhancedConversation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { isPlainObject, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { ProjectHostState } from '../types/internalHostState';
import type { ProjectDocument } from '../types/publicContracts';
import {
  chapterRuleOverridesSchema,
  type PersistedContentRatingTag,
  projectDocumentSchema,
} from '@closure/shared-contracts';
import { readProjectDocumentSnapshotSync } from '@closure/storage-engine/sync/projectShardedReader';
import { join, resolve } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { SupportState } from './supportState';

export function createEnhancedConversationLifecycle(kernel: HostKernel, state: SupportState) {
  const { actor, exactOperationBindingInTx, now, projectPath } = kernel;
  const { enhancedConversations, enhancedConversationHooks, enhancedConversationIntakes } = state;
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
  const collectNativeProjectPreflightContext = async (optionsForPreflight: {
    targetChapterId?: string;
    promptText?: string;
  }): Promise<{
    project?: ProjectDocument;
    projectYamlSha256?: string;
    targetChapterId?: string;
    targetChapterText?: string;
    writingRulesR18?: boolean;
    settingDocuments: readonly { settingId: string; content: string }[];
  }> => {
    let project: ProjectDocument | undefined;
    let projectYamlSha256: string | undefined;
    try {
      const snapshot = readProjectDocumentSnapshotSync(projectPath);
      if (snapshot) {
        projectYamlSha256 = snapshot.compositeSha256;
        const loaded = snapshot.doc;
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
      }
    } catch {
      /* ignore unreadable project.yaml */
    }
    const settingDocuments: { settingId: string; content: string }[] = [];
    const settingsDir = join(projectPath, 'settings');
    try {
      for (const entry of await readdir(settingsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const settingId = entry.name.slice(0, -3);
        const content = await readFile(join(settingsDir, entry.name), 'utf8');
        settingDocuments.push({ settingId, content });
      }
    } catch {
      /* ignore unreadable settings dir */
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
      try {
        targetChapterText = await readFile(absFile, 'utf8');
      } catch {
        /* ignore */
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
        try {
          const rawOverrides = JSON.parse(await readFile(chapterOverridesPath, 'utf8')) as unknown;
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
  return {
    enhancedConversationService,
    collectNativeProjectPreflightContext,
  };
}
