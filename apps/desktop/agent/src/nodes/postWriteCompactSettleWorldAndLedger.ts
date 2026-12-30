import { createHash } from 'node:crypto';
import {
  arcBeatSchema,
  groundedBeatSourceHint,
  isAdultOnlyAssetCard,
  normalizeArcBeat,
  promiseActionSchema,
  selectScenesForEpisode,
  type ArcBeat,
  type AssetCard,
  type PromiseActionInput,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';
import { executeChainToolCall } from '../gateway';
import { canonicalJsonString } from '../gateway/canonical';
import { logger } from '../logger';
import { registry } from '../tool/registry';
import type { ToolContext } from '../types';
import {
  extractGrowthArcCandidates,
  extractLineArcCandidates,
  extractUnitArcCandidates,
  extractVolumeArcCandidates,
  resolveEpisodeIndex,
  writeArcLedgerActions,
  type ArcEmergenceArtifact,
} from './arc-emergence-node';
import {
  buildCompactWorldWriteRequests,
  sha256TextOrUndefined,
  type CompactWorldPatchLike,
} from './compactChapterChain';
import { applyEpistemicAdmissionGateToWrites } from './epistemicAdmissionBridge';
import { isAbortError } from './llm-node';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { sanitizeRevealLayer } from './characterSchoolAuditHelpers';
import type {
  CompactKnownPromiseHint,
  CompactPostWriteNodeDeps,
  CompactPostWriteResult,
} from './postWriteCompactPipeline';
import { toCompactMergedWrites } from './postWriteCompactRelationWrites';
import {
  isExplicitAdultText,
  resolvePostWriteDualTrackPolicy,
  sanitizeWorldWritesForFactsOnly,
} from './postWriteDualTrackPolicy';
import {
  applyRelationalGraphDeltaAfterMerge,
  runPostWorldMergeWorldSimV2Hooks,
} from './world-extractor-node';

export { toCompactMergedWrites };

export async function settleCompactWorldAndRelations(params: {
  run: RunSnapshot;
  raw: CompactPostWriteResult;
  deps: CompactPostWriteNodeDeps;
  episodeId?: string;
  chapterId: string;
  effectiveTitle: string;
  draftText?: string;
  settlementSummary: Record<string, unknown>;
}): Promise<{
  writeErrors: Array<{ sliceId: string; error: string }>;
  generationSummary?: Record<string, unknown>;
}> {
  const { run, raw, deps, episodeId, chapterId, effectiveTitle, draftText, settlementSummary } =
    params;
  const dualTrackPolicy = resolvePostWriteDualTrackPolicy({
    projectPath: deps.projectPath ?? run.projectPath,
    artifacts: run.artifacts,
    episodeId,
    chapterId,
  });
  if (dualTrackPolicy.shouldSkipPublicPostWrite) {
    settlementSummary.worldDualTrackSkipped = dualTrackPolicy.canonMemoryPolicy;
    run.artifacts['world_state.events'] = {
      writes: [],
      totalPatches: 0,
      totalSubjects: 0,
      writeErrors: [],
      skippedDualTrackPolicy: dualTrackPolicy.canonMemoryPolicy,
    };
    return { writeErrors: [] };
  }
  const rawWorld = raw.artifacts['world_state.events'] as
    | { storyTime?: number; patches?: CompactWorldPatchLike[] }
    | undefined;
  const worldPatchesStale = !raw.ok || raw.primary?.blockStatuses?.worldPatches === 'missing_stale';
  const secondaryChannelFailed =
    raw.entityChannelDegraded && raw.budgetDecision.allowedLlmCalls >= 2;
  const worldCanPublish = raw.ok && !worldPatchesStale && !secondaryChannelFailed;
  const { writes: rawWrites, axisOutcomes } = buildCompactWorldWriteRequests({
    ...(episodeId ? { episodeId } : {}),
    chapterId,
    title: effectiveTitle,
    effectiveStoryTime: raw.effectiveStoryTime,
    patches: Array.isArray(rawWorld?.patches) ? rawWorld.patches : [],
    worldPatchesStale,
    entityChannelDegraded: secondaryChannelFailed,
  });
  const { gatedWrites: admittedWrites, audit: epistemicGateAudit } =
    applyEpistemicAdmissionGateToWrites({
      run,
      writes: rawWrites,
      episodeId,
    });
  const writes = dualTrackPolicy.shouldSanitizePublicPostWrite
    ? sanitizeWorldWritesForFactsOnly(admittedWrites)
    : admittedWrites;
  const writeErrors: Array<{ sliceId: string; error: string }> = [];
  let generationSummary: Record<string, unknown> | undefined;
  let worldPublishSucceeded = false;
  if (raw.budgetDecision.autoApplyAllowed) {
    if (deps.publishWorldGeneration && episodeId) {
      const effectiveOutcomes = worldCanPublish
        ? axisOutcomes
        : (Object.fromEntries(
            Object.entries(axisOutcomes).map(([k, v]) => [
              k,
              { ...v, outcome: 'extraction-failed' as const },
            ]),
          ) as typeof axisOutcomes);
      const basis = sha256TextOrUndefined(draftText);
      try {
        const summary = await deps.publishWorldGeneration({
          generation: {
            episodeId,
            axisOutcomes: effectiveOutcomes,
            ...(basis ? { basis } : {}),
          },
          writes: worldCanPublish ? writes : [],
        });
        if (summary !== undefined) {
          generationSummary = {
            episodeId,
            axisOutcomes: effectiveOutcomes,
            allAxesSucceeded: worldCanPublish,
            ...summary,
          };
          worldPublishSucceeded = worldCanPublish && summary.published !== false;
        } else {
          worldPublishSucceeded = worldCanPublish;
        }
      } catch (err) {
        if (isAbortError(err) || deps.llmDeps?.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ episodeId, err: msg }, 'post-write-settle: publishWorldGeneration failed');
        writeErrors.push({ sliceId: '(generation)', error: msg });
      }
    } else {
      if (deps.writeWorldEvents && worldCanPublish && writes.length > 0) {
        for (const write of writes) {
          try {
            await deps.writeWorldEvents(write);
          } catch (err) {
            if (isAbortError(err) || deps.llmDeps?.signal?.aborted) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(
              { sliceId: write.slice.id, err: msg },
              'post-write-settle: writeWorldEvents failed',
            );
            writeErrors.push({ sliceId: write.slice.id, error: msg });
          }
        }
      }
      worldPublishSucceeded = worldCanPublish && writeErrors.length === 0;
    }
  }

  let relationshipGraphSync:
    | Awaited<ReturnType<typeof applyRelationalGraphDeltaAfterMerge>>
    | undefined;
  let worldSimV2: Awaited<ReturnType<typeof runPostWorldMergeWorldSimV2Hooks>> | undefined;
  if (episodeId && worldPublishSucceeded) {
    const snapshot = run.artifacts['native_chapter_project_snapshot'] as
      | { asset_cards?: unknown }
      | undefined;
    const rawCards = Array.isArray(run.artifacts['asset_cards'])
      ? (run.artifacts['asset_cards'] as AssetCard[])
      : Array.isArray(snapshot?.asset_cards)
        ? (snapshot.asset_cards as AssetCard[])
        : undefined;
    const { mergedWrites, relationalWrites } = toCompactMergedWrites(
      writes,
      episodeId,
      raw.effectiveStoryTime,
      effectiveTitle,
      raw.secondary?.relationshipChanges,
      rawCards,
    );
    relationshipGraphSync = await applyRelationalGraphDeltaAfterMerge({
      run,
      episodeId,
      writes: relationalWrites,
    });
    if (relationshipGraphSync) settlementSummary.relationshipGraphSync = relationshipGraphSync;
    worldSimV2 = await runPostWorldMergeWorldSimV2Hooks({
      run,
      episodeId,
      writes: mergedWrites,
      reconcileHook: deps.reconcileUndercurrentManifestation,
      scheduleHook: deps.scheduleWorldSimTick,
    });
    if (worldSimV2) settlementSummary.worldSimV2 = worldSimV2;
  }

  if (rawWorld) {
    const writeSummaries = writes.map((w) => ({
      sliceId: w.slice.id,
      storyTime: w.slice.storyTime,
      title: w.slice.title,
      patchCount: w.patches.length,
      subjectCount: w.subjects.length,
    }));
    run.artifacts['world_state.events'] = {
      ...rawWorld,
      writes: writeSummaries,
      totalPatches: writeSummaries.reduce((s, w) => s + w.patchCount, 0),
      totalSubjects: writeSummaries.reduce((s, w) => s + w.subjectCount, 0),
      writeErrors,
      ...(generationSummary ? { generation: generationSummary } : {}),
      ...(epistemicGateAudit.evaluatedCount > 0 ? { epistemicGateAudit } : {}),
      ...(relationshipGraphSync ? { relationshipGraphSync } : {}),
      ...(worldSimV2 ? { worldSimV2 } : {}),
    };
  }
  if (run.artifacts['world_events.physical'] === undefined) {
    const physicalPatches = writes.flatMap((w) => w.patches.filter((p) => p.axis === 'physical'));
    if (physicalPatches.length > 0) {
      run.artifacts['world_events.physical'] = {
        storyTime: raw.effectiveStoryTime,
        patches: physicalPatches,
        subjects: writes.flatMap((w) => w.subjects),
      };
    }
  }
  return { writeErrors, generationSummary };
}

export async function settleCompactPromises(params: {
  run: RunSnapshot;
  raw: CompactPostWriteResult;
  episodeId?: string;
  settleToolCtx: ToolContext | null;
  knownPromises: readonly CompactKnownPromiseHint[];
  settlementSummary: Record<string, unknown>;
}): Promise<void> {
  const { run, raw, episodeId, settleToolCtx, knownPromises, settlementSummary } = params;
  const dualTrackPolicy = resolvePostWriteDualTrackPolicy({
    projectPath: run.projectPath,
    artifacts: run.artifacts,
    episodeId,
  });
  if (dualTrackPolicy.shouldSkipPublicPostWrite) {
    run.artifacts['promise_emergence'] = {
      actions: [],
      applied: false,
      skipped: dualTrackPolicy.canonMemoryPolicy,
    };
    return;
  }
  const rawForeshadowDeltas = raw.primary?.foreshadowDeltas ?? [];
  const foreshadowDeltas = dualTrackPolicy.shouldSanitizePublicPostWrite
    ? rawForeshadowDeltas.filter(
        (d) => !isExplicitAdultText(d.label) && !isExplicitAdultText(d.detail),
      )
    : rawForeshadowDeltas;
  if (
    raw.ok &&
    raw.budgetDecision.autoApplyAllowed &&
    raw.primary?.blockStatuses?.foreshadowDeltas === 'present' &&
    episodeId &&
    foreshadowDeltas.length > 0 &&
    settleToolCtx
  ) {
    const promiseTool = registry.get('promise_ledger_update');
    if (promiseTool) {
      const knownById = new Map(knownPromises.map((p) => [p.id.toLowerCase(), p]));
      const knownByTitle = new Map(knownPromises.map((p) => [p.title.toLowerCase(), p]));
      const chapterScenes = selectScenesForEpisode(
        run.artifacts['scene_graph'] as SceneGraph | undefined,
        episodeId,
      );
      const defaultSceneRef = chapterScenes[0]?.id ?? episodeId;
      const actions: PromiseActionInput[] = [];
      for (const delta of foreshadowDeltas) {
        const labelNorm = delta.label.trim().toLowerCase();
        if (!labelNorm) continue;
        const matched = knownById.get(labelNorm) ?? knownByTitle.get(labelNorm);
        const candidate: PromiseActionInput | null = matched
          ? {
              type: 'add_beat',
              beat: {
                promiseId: matched.id,
                kind: delta.action,
                sceneRef: defaultSceneRef,
                episodeId,
                note: delta.detail || delta.label,
              },
            }
          : delta.action === 'plant'
            ? {
                type: 'add_promise',
                promise: {
                  id: `compact-promise-${episodeId}-${actions.length + 1}`,
                  title: delta.label,
                  summary: delta.detail || delta.label,
                  category: 'plot_hook',
                },
                firstBeat: {
                  kind: 'plant',
                  sceneRef: defaultSceneRef,
                  episodeId,
                  note: delta.detail || delta.label,
                },
              }
            : null;
        if (candidate && promiseActionSchema.safeParse(candidate).success) {
          actions.push(candidate);
        }
      }
      if (actions.length > 0) {
        const operation = currentNativeChapterOperation();
        const writeToolCtx =
          operation && operation.projectPath === settleToolCtx.projectPath
            ? operation.derivativeToolContext()
            : settleToolCtx;
        try {
          const res = await executeChainToolCall({
            tool: promiseTool,
            toolId: 'promise_ledger_update',
            params: { actions, autoApply: true },
            ctx: writeToolCtx,
            grant: { workflowId: 'chapter-chain', stage: 'promise-emergence' },
          });
          const meta = res.metadata as { applied?: boolean; ok?: boolean } | undefined;
          const applied = meta?.applied === true || meta?.ok === true;
          settlementSummary.promiseLedger = { applied, actionCount: actions.length };
          run.artifacts['promise_emergence'] = { actions, applied, fieldPatch: res.metadata };
        } catch (err) {
          if (isAbortError(err) || writeToolCtx.abort?.aborted) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn({ episodeId, err: msg }, 'post-write-settle: promise_ledger_update failed');
          settlementSummary.promiseLedger = {
            applied: false,
            actionCount: actions.length,
            error: msg,
          };
          run.artifacts['promise_emergence'] = { actions, applied: false, writeError: msg };
        }
      }
    }
  }
  if (run.artifacts['promise_emergence'] === undefined) {
    run.artifacts['promise_emergence'] = { actions: [], applied: false };
  }
}

export async function settleCompactArcs(params: {
  run: RunSnapshot;
  raw: CompactPostWriteResult;
  episodeId?: string;
  resolvedProjectPath?: string;
  allowAdult: boolean;
  signal?: AbortSignal;
  settlementSummary: Record<string, unknown>;
}): Promise<void> {
  const { run, raw, episodeId, resolvedProjectPath, allowAdult, signal, settlementSummary } =
    params;
  const rawArcDeltas = raw.primary?.arcDeltas ?? [];
  const arcEpisodeIndex = episodeId
    ? resolveEpisodeIndex(run.artifacts['episode_outlines'], episodeId)
    : undefined;
  const normalizedArcBeats: ArcBeat[] = [];
  if (
    raw.ok &&
    raw.primary?.blockStatuses?.arcDeltas === 'present' &&
    episodeId &&
    arcEpisodeIndex !== undefined &&
    rawArcDeltas.length > 0
  ) {
    for (const delta of rawArcDeltas) {
      if (delta.action === 'close' && !delta.grounding) continue;
      const revealLayer = sanitizeRevealLayer(delta.revealLayer);
      const candidate = normalizeArcBeat({
        arcKind: delta.arcKind,
        arcRef: delta.arcRef,
        action: delta.action,
        note: delta.summary,
        ...(delta.grounding ? { grounding: delta.grounding } : {}),
        ...(delta.unitPhase ? { unitPhase: delta.unitPhase } : {}),
        ...(revealLayer ? { revealLayer } : {}),
        episodeId,
        episodeIndex: arcEpisodeIndex,
      });
      const parsed = arcBeatSchema.safeParse(candidate);
      if (parsed.success) normalizedArcBeats.push(parsed.data);
    }
  }
  const visibleAssetCards = Array.isArray(run.artifacts['asset_cards'])
    ? run.artifacts['asset_cards'].filter((c) => allowAdult || !isAdultOnlyAssetCard(c))
    : [];
  const arcArtifact: ArcEmergenceArtifact = {
    beats: normalizedArcBeats,
    lineCandidates: extractLineArcCandidates(run.artifacts['scene_graph'] as SceneGraph | undefined)
      .length,
    volumeCandidates: extractVolumeArcCandidates(run.artifacts['outline_phases']).length,
    growthCandidates: extractGrowthArcCandidates(visibleAssetCards).length,
    unitCandidates: extractUnitArcCandidates({
      outlineV2: run.artifacts['outline_v2'],
      outlinePhases: run.artifacts['outline_phases'],
      storyUnits: run.artifacts['story_units'],
      episodeOutlines: run.artifacts['episode_outlines'],
      episodeId,
    }).length,
    beatsProduced: normalizedArcBeats.length,
  };
  if (raw.budgetDecision.autoApplyAllowed && normalizedArcBeats.length > 0 && resolvedProjectPath) {
    const arcWriteResult = await writeArcLedgerActions(
      normalizedArcBeats,
      resolvedProjectPath,
      groundedBeatSourceHint(run.artifacts, (value) =>
        createHash('sha256').update(canonicalJsonString(value)).digest('hex'),
      ),
      signal,
    );
    if (arcWriteResult?.applied === true) arcArtifact.applied = true;
    if (arcWriteResult?.fieldPatch !== undefined)
      arcArtifact.fieldPatch = arcWriteResult.fieldPatch;
    if (arcWriteResult?.error !== undefined) arcArtifact.writeError = arcWriteResult.error;
    settlementSummary.arcLedger = {
      applied: arcWriteResult?.applied === true,
      beatCount: normalizedArcBeats.length,
      ...(arcWriteResult?.error ? { error: arcWriteResult.error } : {}),
    };
  } else if (normalizedArcBeats.length === 0) {
    arcArtifact.skipped =
      raw.primary?.blockStatuses?.arcDeltas === 'missing_stale'
        ? 'arcDeltas missing_stale'
        : 'no valid arc deltas';
  }
  run.artifacts['arc_emergence'] = arcArtifact;
}
