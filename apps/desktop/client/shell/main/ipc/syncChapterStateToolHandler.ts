import path from 'node:path';
import type { ToolHandler } from './toolHandlers/types';
import { effectApplied, effectNoOp } from './toolHandlers/effectEvidence';
import { FAILED_NO_EFFECT_DISPOSITION } from './toolHandlers/preWriteNoEffect';
import { getLogger } from '@closure/shell-core/logger';

const logger = getLogger();

const SYNC_CHAPTER_STATE_SOURCE_FIELDS = [
  'creative_brief',
  'world_setting',
  'outline',
  'episode_outlines',
  'growth_curve',
  'pacing_curve',
  'emotion_curve',
  'asset_cards',
  'relationship_graph',
  'promise_registry',
  'info_release_map',
  'scene_graph',
  'arc_registry',
  'creative_preferences',
] as const;

type ExecuteSyncFn = typeof import('./closureChainIpc').executeSyncChapterStateForTool;

export function createSyncChapterStateHandler(deps?: { executeSync?: ExecuteSyncFn }): ToolHandler {
  return async (ctx) => {
    const executeSync =
      deps?.executeSync ?? (await import('./closureChainIpc')).executeSyncChapterStateForTool;
    const { getAgentRuntime } = await import('./agentIpc/runLeaseRegistry');
    const {
      assertNativeChapterSourceCurrent,
      nativeChapterSourceMutationSchema,
      readNativeChapterProjectDocumentWithSha,
      readNativeChapterWorldSource,
    } = await import('../runtime/nativeChapterSourceReceipt');
    const { runOutsideNativeOccurrence } = await import('../runtime/piDurable/nativeOperationTool');
    const { runWithActiveSyncChapterStateParent } = await import(
      '../runtime/piDurable/syncChapterStateParentScope'
    );
    const { captureNativeSettingSources } = await import(
      '@closure/storage-engine/db/settingMdConsumedSources'
    );
    const { getProject } = await import('@closure/storage-engine/db/projectRepository');
    const { isProjectLockHeld, withProjectLock } = await import(
      '@closure/storage-engine/fs/projectWriteLock'
    );
    const { canonicalJsonHash } = await import('@closure/shell-core/core/storeRuntimeCore');
    const { OVERVIEW_META_KEYS, observeNativeChapterCreativeSource } = await import(
      '@closure/shell-core/core/creativeFieldBaseline'
    );
    const { reportProjectDocumentSaved } = await import('../fs/sourceObserver');
    type NativeChapterSourceTarget =
      import('../runtime/nativeChapterSourceReceipt').NativeChapterSourceTarget;
    type NativeChapterSourceMutation =
      import('../runtime/nativeChapterSourceReceipt').NativeChapterSourceMutation;

    const hashFact = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
    const projectSourceFacts = (doc: Record<string, unknown>) => {
      const meta = doc.meta as { theme?: unknown } | undefined;
      const outline = doc.outline as { phases?: unknown } | undefined;
      const novel = doc.novel as { story_decisions?: unknown } | undefined;
      return {
        overviewSha256: hashFact(
          Object.fromEntries(
            OVERVIEW_META_KEYS.filter((k) => Object.hasOwn(doc.meta ?? {}, k)).map((k) => [
              k,
              (doc.meta as Record<string, unknown>)[k],
            ]),
          ),
        ),
        fields: Object.fromEntries(
          SYNC_CHAPTER_STATE_SOURCE_FIELDS.map((field) => [
            field,
            observeNativeChapterCreativeSource(doc, field),
          ]),
        ),
        immutable: hashFact({
          theme: typeof meta?.theme === 'string' && meta.theme.length > 0 ? meta.theme : null,
          outlinePhases: Array.isArray(outline?.phases) ? outline.phases : null,
          foreshadowRegistry: doc.foreshadow_registry ?? null,
        }),
        decisionsSha256: hashFact(
          Array.isArray(novel?.story_decisions) ? novel.story_decisions : [],
        ),
      };
    };

    const chapterId =
      typeof ctx.params.chapterId === 'string' && ctx.params.chapterId.trim()
        ? ctx.params.chapterId.trim()
        : undefined;
    const episodeId =
      typeof ctx.params.episodeId === 'string' && ctx.params.episodeId.trim()
        ? ctx.params.episodeId.trim()
        : undefined;
    const autoApply = ctx.params.autoApply === true;
    let permissionMode: import('@closure/desktop-agent').SessionPermissionMode | undefined;
    try {
      permissionMode = getAgentRuntime().getSession(ctx.sessionId, ctx.projectDir)?.permissionMode;
    } catch {
      permissionMode = undefined;
    }

    const native = await assertNativeChapterSourceCurrent(ctx.projectDir);
    const resolvedProjectDir = path.resolve(ctx.projectDir);
    const beforeProjectId = native ? getProject(resolvedProjectDir)?.projectId : undefined;
    const beforeWorld = beforeProjectId ? readNativeChapterWorldSource(beforeProjectId) : undefined;
    const beforeDoc = native ? readNativeChapterProjectDocumentWithSha(ctx.projectDir) : undefined;
    const beforeSettings = native
      ? new Map(
          captureNativeSettingSources(ctx.projectDir).map((item) => [item.relativePath, item]),
        )
      : undefined;

    let recordedMutation: NativeChapterSourceMutation | undefined;
    let mutationRecordFailed = false;
    let res: Awaited<ReturnType<ExecuteSyncFn>>;
    const runSync = () =>
      runOutsideNativeOccurrence(() =>
        executeSync({
          projectPath: ctx.projectDir,
          sessionId: ctx.sessionId,
          ...(chapterId ? { chapterId } : {}),
          ...(episodeId ? { episodeId } : {}),
          autoApply,
          ...(permissionMode ? { permissionMode } : {}),
          ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
          signal: ctx.abort,
        }),
      );
    try {
      res = native
        ? await runWithActiveSyncChapterStateParent(
            { operation: native.operation, occurrenceKey: native.occurrenceKey },
            runSync,
          )
        : await runSync();
    } finally {
      if (native && beforeDoc && beforeSettings) {
        const settleMutation = async () => {
          const targets: NativeChapterSourceTarget[] = [];
          const afterProjectId = getProject(resolvedProjectDir)?.projectId;
          const afterWorld = afterProjectId
            ? readNativeChapterWorldSource(afterProjectId)
            : undefined;
          if (
            beforeProjectId &&
            afterProjectId === beforeProjectId &&
            beforeWorld &&
            afterWorld &&
            hashFact(beforeWorld) !== hashFact(afterWorld)
          ) {
            targets.push({
              kind: 'world-project',
              projectId: afterProjectId,
              before: beforeWorld,
              after: afterWorld,
            });
          }

          const afterDoc = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
          const beforeFacts = projectSourceFacts(beforeDoc.doc);
          const afterFacts = projectSourceFacts(afterDoc.doc);
          for (const field of SYNC_CHAPTER_STATE_SOURCE_FIELDS) {
            if (hashFact(beforeFacts.fields[field]) !== hashFact(afterFacts.fields[field])) {
              targets.push({
                kind: 'creative-field',
                field,
                before: beforeFacts.fields[field],
                after: afterFacts.fields[field],
              });
            }
          }
          if (beforeFacts.decisionsSha256 !== afterFacts.decisionsSha256) {
            targets.push({
              kind: 'story-decisions',
              before: { decisionsSha256: beforeFacts.decisionsSha256 },
              after: { decisionsSha256: afterFacts.decisionsSha256 },
            });
          }
          if (
            beforeFacts.overviewSha256 !== afterFacts.overviewSha256 ||
            beforeFacts.immutable !== afterFacts.immutable
          ) {
            targets.push({
              kind: 'project-meta',
              before: {
                overviewSha256: beforeFacts.overviewSha256,
                immutable: beforeFacts.immutable,
              },
              after: {
                overviewSha256: afterFacts.overviewSha256,
                immutable: afterFacts.immutable,
              },
            });
          }
          const projectDocChanged = hashFact(beforeDoc.source) !== hashFact(afterDoc.source);
          if (projectDocChanged) {
            targets.push({
              kind: 'project-document',
              before: beforeDoc.source,
              after: afterDoc.source,
            });
          }

          const afterSettings = captureNativeSettingSources(ctx.projectDir);
          for (const afterSetting of afterSettings) {
            if (afterSetting.source.sha256 === null) continue;
            const prevSource = beforeSettings.get(afterSetting.relativePath)?.source ?? {
              sha256: null,
              fingerprint: null,
            };
            if (hashFact(prevSource) !== hashFact(afterSetting.source)) {
              targets.push({
                kind: 'setting-file',
                settingId: afterSetting.settingId,
                relativePath: afterSetting.relativePath,
                before: prevSource,
                after: afterSetting.source,
              });
            }
          }

          if (targets.length > 0) {
            const mutation = nativeChapterSourceMutationSchema.parse({ version: 1, targets });
            native.markEffectStarted();
            await native.recordSourceMutation(mutation);
            recordedMutation = mutation;
            if (projectDocChanged) {
              try {
                reportProjectDocumentSaved(ctx.projectDir);
              } catch {
                /* best-effort S3 source observer */
              }
            }
          }
        };
        try {
          const runSettle = () =>
            isProjectLockHeld(ctx.projectDir)
              ? settleMutation()
              : withProjectLock(ctx.projectDir, settleMutation);
          await runWithActiveSyncChapterStateParent(
            { operation: native.operation, occurrenceKey: native.occurrenceKey },
            runSettle,
          );
        } catch (err) {
          mutationRecordFailed = true;
          if (recordedMutation === undefined) {
            try {
              native.markEffectStarted();
            } catch {
              /* already marked */
            }
          }
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), projectDir: ctx.projectDir },
            'sync_chapter_state: failed to record native source mutation receipt',
          );
        }
      }
    }

    if (!res.ok) {
      const partialOrUncertain = recordedMutation !== undefined || mutationRecordFailed;
      return {
        title: `sync_chapter_state${res.chapterId ? `: ${res.chapterId}` : ''}`,
        output: res.reason ?? '章节状态同步未完成，请核对章节 ID 或稍后重试。',
        isError: true,
        metadata: {
          ok: false,
          isError: true,
          ...(res.chapterId ? { chapterId: res.chapterId } : {}),
          ...(res.episodeId ? { episodeId: res.episodeId } : {}),
          ...(res.staleChapters ? { staleChapters: res.staleChapters } : {}),
          ...(res.result ? { result: res.result } : {}),
          ...(partialOrUncertain
            ? {
                possiblePartialEffect: true,
                ...(mutationRecordFailed
                  ? { nativeChapterSourceMutationUncertain: true }
                  : { nativeChapterSourceMutation: recordedMutation }),
              }
            : { applied: false, ...FAILED_NO_EFFECT_DISPOSITION }),
        },
        ...(partialOrUncertain
          ? {}
          : effectNoOp('sync_chapter_state', res.reason ?? 'sync_chapter_state_refused')),
      };
    }

    const stats = res.result?.stats;
    const summaryParts: string[] = [
      `已完成章节 ${res.chapterId} 的衍生状态同步，并清除该章的过期待同步标记。`,
    ];
    if (stats)
      summaryParts.push(
        `统计：世界写入 ${stats.worldWrites} 条（补丁 ${stats.worldPatches}）、伏笔动作 ${stats.promiseActions}、弧节拍 ${stats.arcBeats}、时间漂移告警 ${stats.driftWarnings}。`,
      );
    if (res.result?.storySyncDraft)
      summaryParts.push('同步同时产出了设定反哺草稿，已呈交作者审阅。');
    if (mutationRecordFailed) {
      return {
        title: `sync_chapter_state: ${res.chapterId}`,
        output: summaryParts.join('\n'),
        isError: true,
        metadata: {
          ok: false,
          isError: true,
          possiblePartialEffect: true,
          nativeChapterSourceMutationUncertain: true,
          chapterId: res.chapterId,
          ...(res.episodeId ? { episodeId: res.episodeId } : {}),
          staleCleared: true,
          ...(res.result ? { result: res.result } : {}),
        },
      };
    }
    if (native !== undefined && recordedMutation === undefined) {
      return {
        title: `sync_chapter_state: ${res.chapterId}`,
        output: summaryParts.join('\n'),
        metadata: {
          ok: true,
          applied: false,
          reason: 'no_change',
          chapterId: res.chapterId,
          ...(res.episodeId ? { episodeId: res.episodeId } : {}),
          staleCleared: true,
          ...FAILED_NO_EFFECT_DISPOSITION,
          ...(res.result ? { result: res.result } : {}),
        },
        ...effectNoOp('sync_chapter_state', 'no_source_mutation'),
      };
    }
    return {
      title: `sync_chapter_state: ${res.chapterId}`,
      output: summaryParts.join('\n'),
      metadata: {
        ok: true,
        applied: true,
        chapterId: res.chapterId,
        ...(res.episodeId ? { episodeId: res.episodeId } : {}),
        staleCleared: true,
        ...(recordedMutation !== undefined
          ? {
              nativeChapterSourceMutation: recordedMutation,
              ...(native !== undefined
                ? {
                    nativeLeafDisposition: {
                      status: 'confirmed' as const,
                      evidence: {
                        kind: 'native-chapter-source-mutation' as const,
                        version: 1 as const,
                        operation: native.operation,
                        occurrenceKey: native.occurrenceKey,
                        toolId: native.toolId,
                        paramsHash: native.paramsHash,
                        manifestRevision: native.manifestRevision,
                        mutation: recordedMutation,
                      },
                    },
                  }
                : {}),
            }
          : {}),
        ...(res.result ? { result: res.result } : {}),
      },
      ...effectApplied('sync_chapter_state'),
    };
  };
}

export const syncChapterStateHandler: ToolHandler = createSyncChapterStateHandler();
