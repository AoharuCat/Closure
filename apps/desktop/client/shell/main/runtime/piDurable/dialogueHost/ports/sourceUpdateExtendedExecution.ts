import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import type { Json, PiNativeOperationRef } from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { reportProjectDocumentSaved } from '../../../../fs/sourceObserver';
import {
  captureChapterSourceMutationSnapshot,
  diffChapterSourceMutationSnapshot,
} from '../../../nativeChapterSourceSnapshot';
import {
  readSourceUpdateStageState,
  type SourceUpdateEpisodeStages,
  type SourceUpdateStage,
} from '../../../sourceUpdates/sourceUpdateProducer';
import {
  currentNativeToolOccurrence,
  executeNativeOperationTool,
  nativeSourceHash,
  nativeSourceJson,
  runOutsideNativeOccurrence,
  type NativeToolProducer,
} from '../../nativeOperationTool';
import {
  assertNativeSourceUpdateCurrentInTx,
  type NativeSourceUpdateArtifact,
} from '../../sourceUpdateActions';
import {
  SOURCE_UPDATE_EXTENDED_MANIFEST_REVISION,
  SOURCE_UPDATE_EXTENDED_ROLE,
  SOURCE_UPDATE_EXTENDED_STAGES,
  SOURCE_UPDATE_EXTENDED_TOOL_ID,
} from '../../sourceUpdateExtendedReceipt';
import { runWithActiveSourceUpdateExtendedScope } from '../../syncChapterStateParentScope';
import type { ProjectHostState } from '../types/internalHostState';
import type { DomainPortsDeps } from './domainPortsDeps';

const logger = getLogger();

export async function executeSourceUpdateExtendedReExtract(input: {
  deps: DomainPortsDeps;
  host: ProjectHostState;
  operation: PiNativeOperationRef;
  artifact: NativeSourceUpdateArtifact;
  packetHash: string;
  conversationId: string;
  nonce: string;
  stage: SourceUpdateStage;
  chapterId: string;
  episodeId: string;
  signal?: AbortSignal;
  validate: () => Promise<void>;
  worldAlreadyFresh: boolean;
}): Promise<{ ok: boolean; detail: string }> {
  const {
    deps,
    host,
    operation,
    artifact,
    packetHash,
    conversationId,
    nonce,
    stage,
    chapterId,
    episodeId,
    signal,
    validate,
    worldAlreadyFresh,
  } = input;
  const { actor, projectPath, qualifySourceUpdateProducerInTx, sourceUpdateClaimInTx } =
    deps.kernel;
  const params = nativeSourceJson({ chapterId, episodeId });
  const producer: NativeToolProducer = {
    version: 1,
    operation,
    conversationId,
    requestId: operation.originalRequestId,
    role: SOURCE_UPDATE_EXTENDED_ROLE,
    toolId: SOURCE_UPDATE_EXTENDED_TOOL_ID,
    invocationKey: `extended:${chapterId}:${nonce}`,
    lineage: [operation],
    params,
    paramsHash: nativeSourceHash(params),
    manifestRevision: SOURCE_UPDATE_EXTENDED_MANIFEST_REVISION,
    sourceUpdateSource: {
      version: 1,
      kind: 'extended-stage',
      packetHash,
      nonce,
      chapterId,
      episodeId,
    } as Json,
  };

  const wrapped = await executeNativeOperationTool<{
    ok: boolean;
    detail: string;
    metadata?: Record<string, unknown>;
  }>({
    adapter: host.runtime.adapter,
    authority: host.runtime.authority,
    services: host.runtime.services,
    actor,
    projectPath,
    producer,
    params,
    validateSource: validate,
    qualify: (tx) => {
      qualifySourceUpdateProducerInTx(tx, producer);
      sourceUpdateClaimInTx(tx, operation, packetHash, true);
      assertNativeSourceUpdateCurrentInTx(tx, {
        operation,
        actor,
        expectedPacketHash: packetHash,
      });
    },
    execute: async (occurrence) => {
      const liveOccurrence = currentNativeToolOccurrence();
      if (!liveOccurrence) throw new Error('native-source-update-extended-occurrence-unavailable');
      const [
        { acquireProjectRun, getAgentRuntime },
        { clearChapterStaleAfterReExtractBestEffort },
        { ensureEpisodeSummaryMaterializedBestEffort, ensureReExtractChapterHostBridgeRegistered },
        { settleStorySyncSettingMdPatches },
        { captureStorySyncBaselinesFromDisk },
      ] = await Promise.all([
        import('../../../../ipc/agentIpc/runLeaseRegistry'),
        import('../../../../ipc/closureChainIpc'),
        import('../../../../ipc/reExtractHostBridge'),
        import('../../../../ipc/toolHandlers/settingMdSurgicalGuardBridge'),
        import('../../../../ipc/toolHandlers/storySyncAuthorPreserve'),
      ]);
      const runGate = acquireProjectRun(
        projectPath,
        `source-update:${operation.originalRequestId}:${nonce}`,
      );
      if (!runGate.ok) {
        return {
          ok: false,
          detail: `project_run_active|heldBy=${runGate.held.sessionId}|project=${runGate.held.projectPath}`,
          metadata: { nativeLeafDisposition: { status: 'failed-no-effect' } },
        };
      }
      const before = captureChapterSourceMutationSnapshot(projectPath);
      const runtime = getAgentRuntime();
      const stub = runtime.createSession({
        agentName: 'chapter-reextract',
        projectPath,
        mode: 'suggest',
      });
      let ok = false;
      let detail = `${stage} synchronized`;
      let recordedMutation:
        | ReturnType<typeof diffChapterSourceMutationSnapshot>['mutation']
        | undefined;
      let mutationRecordFailed = false;
      try {
        ensureReExtractChapterHostBridgeRegistered();
        captureStorySyncBaselinesFromDisk(projectPath);
        const res = await runOutsideNativeOccurrence(() =>
          runWithActiveSourceUpdateExtendedScope(
            {
              projectPath,
              operationId: operation.originalRequestId,
              source: 'source-update-extended',
            },
            () =>
              runtime.reExtractChapter(stub.id, {
                chapterId,
                ...(worldAlreadyFresh ? { skipWorldExtraction: true } : {}),
                ...(signal ? { abort: signal } : {}),
              }),
          ),
        );
        if (!res.ok) {
          detail = res.reason ?? 're-extract failed';
        } else {
          await ensureEpisodeSummaryMaterializedBestEffort({
            projectPath,
            chapterId,
            episodeId: res.episodeId ?? episodeId,
            logLabel: 'source-update-extended',
          });
          const settled = await settleStorySyncSettingMdPatches(projectPath, chapterId, res);
          if (settled.blocked) {
            detail = settled.detail;
          } else {
            await clearChapterStaleAfterReExtractBestEffort(projectPath, chapterId);
            ok = true;
          }
        }
      } finally {
        try {
          runtime.deleteSession(stub.id);
        } catch {}
        try {
          const settleMutation = async () => {
            const diff = diffChapterSourceMutationSnapshot(projectPath, before);
            if (!diff.mutation) return;
            liveOccurrence.markEffectStarted();
            await liveOccurrence.recordSourceMutation(diff.mutation);
            recordedMutation = diff.mutation;
            if (diff.projectDocChanged) {
              try {
                reportProjectDocumentSaved(projectPath);
              } catch {
                /* best-effort S3 observer */
              }
            }
          };
          await (isProjectLockHeld(projectPath)
            ? settleMutation()
            : withProjectLock(projectPath, settleMutation));
        } catch (err) {
          mutationRecordFailed = true;
          if (recordedMutation === undefined) {
            try {
              liveOccurrence.markEffectStarted();
            } catch {}
          }
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), projectPath, chapterId },
            'source-update extended stage: failed to record native source mutation receipt',
          );
        }
        runGate.release();
      }
      if (mutationRecordFailed) {
        return {
          ok: false,
          detail: 'native-source-update-extended-mutation-receipt-failed',
          metadata: { nativeLeafDisposition: { status: 'unknown' } },
        };
      }
      if (recordedMutation) {
        return {
          ok,
          detail,
          metadata: {
            ok,
            nativeChapterSourceMutation: recordedMutation,
            nativeLeafDisposition: {
              status: 'confirmed',
              evidence: {
                kind: 'native-chapter-source-mutation',
                version: 1,
                operation,
                occurrenceKey: occurrence.occurrenceKey,
                toolId: producer.toolId,
                paramsHash: producer.paramsHash,
                manifestRevision: producer.manifestRevision,
                mutation: recordedMutation,
              },
            },
          },
        };
      }
      return {
        ok,
        detail,
        metadata: {
          ok,
          nativeLeafDisposition: { status: 'failed-no-effect' },
        },
      };
    },
  });
  return { ok: wrapped.ok, detail: wrapped.detail };
}

/**
 * True ONLY when an extended re-extract stage succeeded in this run, `validate()`
 * already verified every mutation via confirmed own receipts (zero external drift),
 * and post-stage `readSourceUpdateStageState` reports `stale` solely because the
 * upstream `world-generation` row still cites pre-extended `project-document`.
 */
export function isExtendedStageSettledUnderOwnProjectDocReceipt(input: {
  stage: SourceUpdateStage;
  reExtracted: boolean;
  qualification: SourceUpdateEpisodeStages | undefined;
  stageResult: ReadonlyArray<{ outcome: string }>;
}): boolean {
  const { stage, reExtracted, qualification, stageResult } = input;
  if (!reExtracted || !(SOURCE_UPDATE_EXTENDED_STAGES as readonly string[]).includes(stage)) {
    return false;
  }
  if (!stageResult.every((item) => item.outcome === 'rebuilt' || item.outcome === 'current-reused'))
    return false;
  const stageState = qualification?.[stage];
  const worldState = qualification?.world;
  return (
    stageState?.status === 'stale' &&
    stageState.reason === 'dependencies-drifted' &&
    worldState?.status === 'stale' &&
    worldState.reason === 'dependency-not-current' &&
    Boolean(worldState.detail?.includes('dependency project-document/project.yaml is stale'))
  );
}

export async function isWorldStageCurrentlyFresh(
  projectPath: string,
  registryId: string,
  episodeId: string,
  artifact: NativeSourceUpdateArtifact,
): Promise<boolean> {
  if (artifact.packet.stages.includes('world')) return true;
  const state = await readSourceUpdateStageState(projectPath, registryId, [episodeId]);
  return state[0]?.world.status === 'current';
}
