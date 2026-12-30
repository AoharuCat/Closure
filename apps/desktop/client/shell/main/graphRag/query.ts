import type { NarrativeReadScope } from '../db/narrativeReadQualification';
import type { SdkNwmSettingsErrorCode } from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { resolveAuthoritativeProjectId } from '@closure/storage-engine/db/projectDatabase';
import { SdkNwmApplicationError } from '@closure/storage-engine/graphRag/configuration';
import { assertSdkNwmGenerationActive } from '@closure/storage-engine/graphRag/generationRepository';
import {
  ensureLocalEmbeddingReadyForRead,
  publishedVectorIntegrationOwner,
} from '../db/vectorIntegration';
import { retrieveSdkNwmEvidence, type SdkNwmRetrievalSelection } from './retrieval';
import { tryQueryThreeWayProjectRetrieval } from './threeWayProductionBridge';
import type { ThreeWayPovContext } from '@closure/storage-engine/graphRag/threeWayGenCache';
import type { ThreeWayRetrievalResult } from '@closure/storage-engine/graphRag/threeWayRetrieval';

export function deriveThreeWayPovContextFromScope(
  context: NarrativeReadScope['context'] | undefined,
  fallbackHorizonOrdinal: number,
): ThreeWayPovContext {
  if (!context) return { kind: 'author' };
  const t = context.t;
  const parsed = t.kind === 'actual-ordinal-bound' ? Number(t.point) : Number.NaN;
  const ord =
    t.kind === 'ordinal-bound'
      ? t.ceiling
      : Number.isFinite(parsed)
        ? Math.floor(parsed)
        : fallbackHorizonOrdinal;
  const pov = context.pov;
  if (pov.kind !== 'character') return { kind: pov.kind, storyTimeOrdinal: ord };
  return {
    kind: 'character',
    subjectId: pov.subjectId,
    ...(pov.cardId ? { cardId: pov.cardId } : {}),
    storyTimeOrdinal: ord,
  };
}

export type SdkNwmQueryStatus =
  | { state: 'disabled' }
  | { state: 'unavailable'; reason: SdkNwmSettingsErrorCode | 'native-read-authority-required' }
  | { state: 'index-required'; reason: 'absent' | 'source-set-changed' | 'recipe-changed' }
  | { state: 'ready'; generationId: string; candidates: Record<'multipath' | 'neighbors', number> };
export interface SdkNwmStoryChannel {
  status: SdkNwmQueryStatus;
  selection?: SdkNwmRetrievalSelection;
  threeWay?: ThreeWayRetrievalResult | null;
  signal: AbortSignal;
}

/** The existing story producer still owns answer assembly. The application
 * owns worker lifetime; the native owner owns callback admission and budget. */
export async function withSdkNwmStoryChannel<T>(
  input: {
    scope: NarrativeReadScope;
    query: string;
    topK: number;
  },
  consume: (channel: SdkNwmStoryChannel) => Promise<T>,
): Promise<T> {
  const { scope } = input,
    signal = scope.host.abort;
  signal.throwIfAborted();
  // Wake an idle-unloaded local embedding runtime before three-way/SDK-NWM/reranker start,
  // avoiding carrier contention or stale sdk-nwm/embedding-changed aborts after 5-min idle unload.
  if (!publishedVectorIntegrationOwner()) {
    await ensureLocalEmbeddingReadyForRead(signal);
    signal.throwIfAborted();
  }
  let threeWay: ThreeWayRetrievalResult | null = null;
  if (scope.host?.projectDir && scope.chapterOrdinalById && scope.effectiveRatingTrack) {
    const chapterOrder = [...scope.chapterOrdinalById.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([id]) => id);
    const horizonOrdinal =
      scope.context?.h.kind === 'chapter-bounded'
        ? Math.max(0, scope.context.h.targetOrdinal)
        : Math.max(0, chapterOrder.length - 1);
    const povContext = deriveThreeWayPovContextFromScope(scope.context, horizonOrdinal);
    threeWay = await tryQueryThreeWayProjectRetrieval({
      projectDir: scope.host.projectDir,
      projectId: resolveAuthoritativeProjectId(scope.host.projectDir, scope.projectId),
      query: input.query,
      chapterOrder,
      chapterTimeHorizon: horizonOrdinal,
      targetTrack: scope.effectiveRatingTrack.track,
      topK: input.topK,
      povContext,
      signal,
    }).catch((err) => {
      if (signal.aborted) throw err;
      return null;
    });
    signal.throwIfAborted();
  }
  const consumeWithThreeWay = (channel: Omit<SdkNwmStoryChannel, 'threeWay'>): Promise<T> =>
    consume({ ...channel, ...(threeWay ? { threeWay } : {}) });
  // Keep the disabled baseline independent of the native SDK callback adapter.
  const appProd = await import('./applicationProduction');
  let application, enabled;
  try {
    application = appProd.getSdkNwmApplication();
  } catch (error) {
    if (!(error instanceof SdkNwmApplicationError) || error.code !== 'runtime-not-started')
      throw error;
    if (appProd.isUnstartedSdkNwmDisabled?.() === true)
      return consumeWithThreeWay({ signal, status: { state: 'disabled' } });
    return consumeWithThreeWay({
      signal,
      status: { state: 'unavailable', reason: 'runtime-not-started' },
    });
  }
  try {
    enabled = application.read().enabled;
  } catch (error) {
    if (!(error instanceof SdkNwmApplicationError)) throw error;
    return consumeWithThreeWay({ signal, status: { state: 'unavailable', reason: error.code } });
  }
  if (!enabled) return consumeWithThreeWay({ signal, status: { state: 'disabled' } });
  // A historical/manual recall context is not a live model-operation grant.
  if (!scope.host.nativeTurnReference) {
    return consumeWithThreeWay({
      signal,
      status: { state: 'unavailable', reason: 'native-read-authority-required' },
    });
  }
  const { captureSdkNwmProjectBasis, withSdkNwmQueryAuthority } = await import('./nativeAuthority');
  let consumeStarted = false;
  const runProjectRead = () =>
    application.withProject(scope.projectId, async (project) => {
      const ownedSignal = AbortSignal.any([signal, project.signal]);
      const basis = captureSdkNwmProjectBasis({
        projectId: scope.projectId,
        projectPath: scope.host.projectDir,
        embeddingRecipeId: project.embedding.recipeId,
      });
      let availability = await project.generations.acquire({
        scope,
        branchId: basis.branchId,
        recipes: basis.recipes,
      });
      if (
        availability.state === 'index-required' &&
        (availability.reason === 'absent' || availability.reason === 'source-set-changed') &&
        scope.context?.pov?.kind !== undefined &&
        scope.context.pov.kind !== 'character' &&
        typeof project.generations.acquireCompatibleSuperset === 'function'
      ) {
        const superset = await project.generations.acquireCompatibleSuperset({
          scope,
          branchId: basis.branchId,
          recipes: basis.recipes,
          preparedCapture: availability.capture,
        });
        if (superset.state === 'ready') {
          availability = superset;
        }
      }
      if (availability.state === 'index-required') {
        // Cold-start non-blocking background build when prose exists and NWM graph is absent.
        // Never blocks or mutates the current read request.
        if (availability.reason === 'absent') {
          try {
            appProd.scheduleSdkNwmColdStartIfAbsent?.({
              projectPath: scope.host.projectDir,
              projectId: scope.projectId,
              reason: 'query_story:absent',
              application,
            });
          } catch {
            // Non-blocking best-effort scheduling.
          }
        }
        // Query tools do not create persistent indexes inline. Report the missing view
        // while the still-qualified existing retrieval channels remain usable.
        consumeStarted = true;
        const result = await consumeWithThreeWay({
          signal: ownedSignal,
          status: { state: 'index-required', reason: availability.reason },
        });
        basis.assertCurrent();
        availability.capture.assertCurrent();
        project.assertCurrent();
        return result;
      }
      const lease = availability.lease;
      const isSuperset = availability.superset === true;
      const assertCurrent = () => {
        ownedSignal.throwIfAborted();
        project.assertCurrent();
        basis.assertCurrent();
        scope.assertSourcesCurrent();
        assertSdkNwmGenerationActive(getDb(), lease.generationId);
      };
      try {
        return await withSdkNwmQueryAuthority(
          { scope, binding: lease.binding, embedding: project.embedding, signal: ownedSignal },
          async (authority) => {
            let selection: SdkNwmRetrievalSelection;
            try {
              selection = await retrieveSdkNwmEvidence({
                lease,
                authority,
                query: input.query,
                topK: input.topK,
                proofs: scope.proofs,
                pruneOutsideScope: isSuperset,
                assertCurrent,
              });
            } catch (error) {
              ownedSignal.throwIfAborted();
              // SDK/DB exception prose may contain connection details. The actual
              // runtime retains the failure; the tool exposes a stable code only.
              throw new Error('sdk-nwm/retrieval-failed', { cause: error });
            }
            const candidates = { multipath: 0, neighbors: 0 };
            for (const channel of selection.channels)
              candidates[channel.kind] = channel.chunks.length;
            consumeStarted = true;
            const result = await consumeWithThreeWay({
              signal: ownedSignal,
              selection,
              status: { state: 'ready', generationId: lease.generationId, candidates },
            });
            lease.assertCurrent();
            assertCurrent();
            return result;
          },
        );
      } finally {
        lease.release();
      }
    });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await runProjectRead();
    } catch (error) {
      // Never repeat retrieval/assembly once consume() has begun.
      if (consumeStarted || !(error instanceof SdkNwmApplicationError)) throw error;
      signal.throwIfAborted();
      if (
        attempt === 0 &&
        (error.code === 'embedding-changed' || error.code === 'embedding-unavailable') &&
        (await ensureLocalEmbeddingReadyForRead(signal))
      ) {
        continue;
      }
      return consumeWithThreeWay({ signal, status: { state: 'unavailable', reason: error.code } });
    }
  }
  return consumeWithThreeWay({
    signal,
    status: { state: 'unavailable', reason: 'embedding-unavailable' },
  });
}
