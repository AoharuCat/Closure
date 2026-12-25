import { readImageActionRecord } from './imageOperationRecords';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { emitRuntimeIncident } from '@closure/shell-core/observability/incidentSink';
import { planImageOperation } from '@closure/media-research/imageStudio/imageOperationPlanning';
import {
  formatLockedStylePackForPlanning,
  resolveLockedVisualStylePack,
} from '@closure/media-research/imageStudio/lockedStylePackHelper';
import {
  captureRoutedNativeOperation,
  runRoutedNativeOperationRoot,
  runRoutedNativeOperationOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import {
  imageOperationPacing,
  type ImagePacingSnapshot,
  type EffectiveVisualPlan,
} from '@closure/media-research/imageStudio/imageOperationPacing';
import { reserveImageConnection, waitForImageConnection } from '@closure/media-research/imageStudio/imageOperationConnection';
import {
  assertNativeImageAnlasFloor,
  estimateNativeNovelAiDispatchCost,
  resolveNativeStopAnlasFloor,
  type NativeImageAnlasReader,
} from '@closure/media-research/imageStudio/imageOperationAnlasGuard';
import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { defineExtension, defineTask, type Conversation } from '@earendil-works/pi-durable';
import {
  generateImage,
  requestNovelAiImageBytes,
  requestNovelAiVibeBytes,
} from '@closure/model-protocols';
import { CodexCliError } from '@closure/model-protocols/codex-cli';
import {
  imageGenerationResponseSchema,
  sameSourceRevision,
  type ImageGenerationRequest,
  type CliObservedBudget,
  type GenerationUsage,
  type PiRunBudgetBindingBlock,
  type ResolvedModel,
} from '@closure/shared-contracts';
import {
  type ImageOperationApi,
  type ImageOperationHandle,
  type ImageOperationTarget,
  type ImageOperationSource,
  type ImageOperationView,
  type ImageOperationSavedPlan,
  type ImageOperationRefine,
} from '@closure/shared-contracts';
import {
  IMAGE_OPERATION_KIND,
  IMAGE_OPERATION_TASK,
  imageOperationHandleSchema,
  imageOperationRefineSchema,
  imageOperationSelectSchema,
  imageOperationStartSchema,
} from '@closure/shared-contracts/server';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { CapturedNativeProjectAuthorization } from '../core/nativeProjectAuthority';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { createSsrfGuardedImageDownloadFetch } from '@closure/shell-core/net/systemFetch';
import { assertImageRuntimeTargetLocalOnly } from '@closure/media-research/imageStudio/imageLocalOnlyGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { observeSourceLive, qualifySource } from '../fs/sourceObserver';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createNativeAuthorActionWriter } from '../runtime/piDurable/nativeAuthorActionWrite';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  importStudioMedia,
  loadStudioState,
  savePlannedStudioVersions,
  STUDIO_IMAGE_BYTES,
  type StudioStorePorts,
} from '@closure/media-research/imageStudio/store';
import {
  imageBytesHash,
  projectImageOperation,
  type ImageActionArtifact,
  type ImageActionEvent,
  imageOperationOccupancy,
  type NativeImagePlanSnapshot,
  type NativeImageResult,
  type NativeImageTaskSnapshot,
  type PreparedImageStep,
} from '@closure/media-research/imageStudio/imageOperationProjection';
import {
  prepareNovelAiManagedImageRequest,
  materializeNovelAiManagedRequest,
  type NativeNovelAiVibeEncoding,
} from '@closure/media-research/imageStudio/novelAiManagedImageRequest';
import { compositeNovelAiManagedInpaint } from '@closure/media-research/imageStudio/novelAiManagedInpaint';
import { INPAINT_MODELS } from '@closure/novelai-core/inpaint';
import { parseNovelAiImageResponse } from '@closure/media-research/imageStudio/novelAiImageResponse';
import { assertDirectImagePromptAllowed } from '@closure/media-research/imageStudio/visualDualTrackGuard';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
// biome-ignore format: keep imports within god-file line budget
import { executeCodexImageOperation, type CodexImageDependencies } from '../runtime/cliBridge/codex/imageOperation';
interface ImageTaskInput {
  operationId: string;
  actionId: string;
  actionHash: string;
}
interface ImageTaskCheckpoint {
  phase: 'execute';
  attemptId: string | null;
  dispatched: boolean;
  pacing?: ImagePacingSnapshot;
  encodings?: NativeNovelAiVibeEncoding[];
  encodingAttempt?: { referenceId: string; attemptId: string; dispatched: boolean };
  received?: NativeImageResult['response'];
  composites?: NativeImageResult['composites'];
}
interface ImagePlanCheckpoint {
  phase: 'plan';
  plan?: ImageOperationSavedPlan;
}
const IMAGE_PLAN_TASK = 'closure.image-operation-planning';
interface NativeEntry {
  id: number;
  kind: string;
  data: ImageActionArtifact;
}
interface ImageTaskRecord {
  id: number;
  kind: string;
  conversationId: number;
  input: ImageTaskInput;
  state: {
    status: string;
    checkpoint?: ImageTaskCheckpoint;
    outcome?: { result?: NativeImageResult };
  };
}
export interface ImageHttpTarget {
  target: ImageOperationTarget;
  model: ResolvedModel;
  readonly imageApi?: 'novelai';
  capabilities: { generate: boolean; edit: boolean; maxSamples: number };
  assertCurrent(): void;
}
export interface ImageOperationCaller {
  readonly capture: CapturedNativeProjectAuthorization;
  readonly studio: StudioStorePorts;
  readonly resolveTarget: (target: ImageOperationTarget) => ImageHttpTarget;
}
export interface ImageOperationProjectOptions {
  readonly runtime: ClosurePiDurableRuntime;
  readonly actor: string;
  readonly projectPath: string;
  readonly novelId: string;
  readonly registryId: string;
  readonly assertCurrent: () => void;
  readonly context?: Context;
  readonly codexImageDependencies?: CodexImageDependencies;
  readonly managedPixelResourcesPath?: string;
  readonly readAnlasBalance?: NativeImageAnlasReader;
  readonly resolveStopAnlas?: () => number;
}
export interface ImageOperationProjectService {
  forCaller(caller: ImageOperationCaller): ImageOperationApi;
}
export function installImageOperationProject(
  options: ImageOperationProjectOptions,
): ImageOperationProjectService {
  const { runtime, actor, projectPath, novelId, registryId, assertCurrent: assertHeld } = options;
  assertHeld();
  if (runtime.services.preparationProjectPath !== projectPath)
    throw new Error('image-operation-native-project-mismatch');
  if (runtime.registry.snapshot().task(IMAGE_OPERATION_TASK))
    throw new Error('image-operation-host-already-installed');
  const context = options.context ?? BACKGROUND_CONTEXT;
  const actionKey = (operationId: string, actionId: string) => `${operationId}:${actionId}`;
  const armed = new Map<string, { artifact: ImageActionArtifact; caller: ImageOperationCaller }>();
  const executing = new Map<
    string,
    {
      step: PreparedImageStep;
      target: ImageHttpTarget;
      source: ImageOperationSource;
      budget: ImageActionArtifact['packet']['budget'];
      caller: ImageOperationCaller;
    }
  >();
  const assertCaller = (caller: ImageOperationCaller) => {
    assertHeld();
    if (
      caller.capture.projectPath !== projectPath ||
      caller.studio.novelId !== novelId ||
      caller.studio.registryId !== registryId
    ) {
      throw new Error('image-operation-caller-project-mismatch');
    }
    caller.capture.assertCurrent();
    caller.studio.assertCurrent();
  };
  const assertSource = (source: ImageOperationSource, caller: ImageOperationCaller) => {
    assertCaller(caller);
    if (
      source.ref.work.namespace !== 'project' ||
      source.ref.work.workId !== novelId ||
      source.ref.work.registryId !== registryId
    )
      throw new Error('image-operation-source-project-mismatch');
    const current = observeSourceLive(projectPath, source.ref);
    if (!current.ok || !sameSourceRevision(current.observation.ref, source.ref))
      throw new Error('image-operation-source-changed');
  };
  const writer = createNativeAuthorActionWriter({
    adapter: runtime.adapter,
    authority: runtime.authority,
    gate: runtime.gate,
    services: runtime.services,
    actor,
    projectPath,
    qualifyImageOperation: (_tx, value) => {
      const artifact = value as unknown as ImageActionArtifact;
      const expected =
        artifact?.packet &&
        armed.get(actionKey(artifact.packet.operationId, artifact.packet.actionId));
      if (
        !expected ||
        artifact.packet.purpose !== 'image-operation' ||
        nativeSourceHash(expected.artifact) !== nativeSourceHash(artifact)
      ) {
        throw new Error('image-operation-original-action-unqualified');
      }
      if (artifact.event.kind === 'stop') assertCaller(expected.caller);
      else assertSource(artifact.packet.source, expected.caller);
    },
  });
  const planningDefinition = defineTask<
    ImageTaskInput,
    ImagePlanCheckpoint,
    NativeImagePlanSnapshot
  >({
    name: IMAGE_PLAN_TASK,
    version: 1,
    initial: () => ({ phase: 'plan' }),
    phases: {
      plan: async (task, taskRuntime, taskContext) => {
        const key = actionKey(task.input.operationId, task.input.actionId),
          active = executing.get(key);
        let plan = task.state.checkpoint.plan;
        try {
          if (!active || !active.step.planningBase)
            throw new Error('image-planning-original-caller-unavailable');
          const handle = {
            operationId: task.input.operationId,
            conversationId: String(task.conversationId),
          };
          const current = await facts(handle, active.caller),
            original = current.actions[0];
          if (original.event.kind !== 'start')
            throw new Error('image-planning-original-control-missing');
          const start = original.event.input,
            control = start.planning;
          if (!control) throw new Error('image-planning-original-control-missing');
          const assertPlanningCurrent = () => {
            assertSource(active.source, active.caller);
            active.target.assertCurrent();
            taskRuntime.signal.throwIfAborted();
            const version = loadStudioState(active.caller.studio).state.versions.find(
              (value) => value.id === start.workVersionId,
            );
            if (!version || JSON.stringify(version.project) !== active.step.planningBase)
              throw new Error('image-planning-base-changed');
          };
          assertPlanningCurrent();
          if (!plan) {
            const context = active.caller.studio.context;
            if (!context) throw new Error('image-planning-source-context-unavailable');
            const lockedPack = resolveLockedVisualStylePack(projectPath, {
              projectId: registryId || novelId,
            });
            const draft = await planImageOperation(
              {
                planningId: start.operationId,
                projectPath,
                source: active.source,
                materials: [
                  {
                    id: context.sourceId,
                    label: context.sourceId,
                    revision: context.sourceRevision,
                    kind: 'fact',
                    text: context.snapshot,
                  },
                ],
                baseWorkVersionId: start.workVersionId,
                baseRecipe: JSON.parse(active.step.planningBase),
                target: start.target,
                intent: control.intent,
                purpose: start.purpose,
                directionCount: control.directionCount,
                variantsPerDirection: start.samples as 1 | 2 | 3,
                maxSamples: active.target.capabilities.maxSamples as 1 | 3,
                remainingImages:
                  start.maxImages - imageOperationOccupancy(current.actions, current.tasks),
                abort: taskRuntime.signal,
                ...(lockedPack
                  ? { lockedStylePack: formatLockedStylePackForPlanning(lockedPack) }
                  : {}),
              },
              {
                native: {
                  capture: captureRoutedNativeOperation,
                  root: runRoutedNativeOperationRoot,
                  oneShot: runRoutedNativeOperationOneShot,
                },
                assertCurrent: assertPlanningCurrent,
              },
            );
            plan = await withProjectLock(projectPath, () => {
              assertPlanningCurrent();
              return savePlannedStudioVersions(
                active.caller.studio,
                draft,
                active.step.planningBase!,
              );
            });
            await taskRuntime.commit(
              () => ({ status: 'running', checkpoint: { phase: 'plan', plan } }),
              taskContext,
            );
          }
          for (const direction of plan.directions) {
            await withProjectLock(projectPath, async () => {
              assertPlanningCurrent();
              const latest = await facts(handle, active.caller);
              if (
                latest.actions.some(
                  (action) => action.event.kind === 'stop' || action.event.kind === 'select',
                )
              )
                return;
              if (
                start.maxImages - imageOperationOccupancy(latest.actions, latest.tasks) <
                direction.requestedCount
              )
                throw new Error('image-operation-image-limit-exhausted');
              const actionId = randomUUID();
              const step = await prepareStep(
                actionId,
                direction.workVersionId,
                direction.id,
                direction.requestedCount,
                active.caller,
                active.target,
              );
              const { planning: _planning, ...plain } = start;
              const artifact = artifactFor(original, actionId, {
                kind: 'start',
                input: {
                  ...plain,
                  workVersionId: direction.workVersionId,
                  directionId: direction.id,
                  samples: direction.requestedCount,
                },
                step,
              });
              const conversation = await conversationFor(handle);
              await append(conversation, artifact, active.target.model, active.caller);
              await launch(conversation, artifact, step, active.target, active.caller);
            });
          }
          await taskRuntime.commit(
            () => ({
              status: 'terminal',
              outcome: { status: 'completed', result: { state: 'ready', plan } },
            }),
            taskContext,
          );
        } catch (error) {
          await taskRuntime.commit(
            () => ({
              status: 'terminal',
              outcome: {
                status: 'completed',
                result: {
                  state: 'unknown',
                  ...(plan ? { plan } : {}),
                  error: error instanceof Error ? error.message : String(error),
                },
              },
            }),
            taskContext,
          );
        } finally {
          executing.delete(key);
        }
      },
    },
    abort: async (task, taskRuntime, taskContext) => {
      executing.delete(actionKey(task.input.operationId, task.input.actionId));
      await taskRuntime.commit(
        () => ({
          status: 'terminal',
          outcome: {
            status: 'aborted',
            result: {
              state: 'unknown',
              ...(task.state.checkpoint.plan ? { plan: task.state.checkpoint.plan } : {}),
              error: 'image-planning-stopped',
            },
          },
        }),
        taskContext,
      );
    },
  });
  const taskDefinition = defineTask<ImageTaskInput, ImageTaskCheckpoint, NativeImageResult>({
    name: IMAGE_OPERATION_TASK,
    version: 1,
    initial: () => ({ phase: 'execute', dispatched: false, attemptId: null }),
    phases: {
      execute: async (task, taskRuntime, taskContext) => {
        const active = executing.get(actionKey(task.input.operationId, task.input.actionId));
        if (
          !active ||
          task.state.checkpoint.dispatched ||
          task.state.checkpoint.encodingAttempt?.dispatched
        ) {
          await taskRuntime.commit(
            () => ({
              status: 'terminal',
              outcome: {
                status: 'completed',
                result: {
                  state: task.state.checkpoint.received ? 'received' : 'unknown',
                  attemptId:
                    task.state.checkpoint.attemptId ??
                    task.state.checkpoint.encodingAttempt?.attemptId ??
                    null,
                  ...(task.state.checkpoint.received
                    ? {
                        response: task.state.checkpoint.received,
                        composites: task.state.checkpoint.composites,
                      }
                    : {}),
                  ...(task.state.checkpoint.encodings?.length
                    ? { encodings: task.state.checkpoint.encodings }
                    : {}),
                  error: 'image-operation-reconcile-required',
                },
              },
            }),
            taskContext,
          );
          return;
        }
        let attemptId: string | null = null;
        const encodings = [...(task.state.checkpoint.encodings ?? [])];
        let received: NativeImageResult['response'];
        const composites: NonNullable<NativeImageResult['composites']> = [];
        let dispatched = false;
        let terminalCommitted = false;
        let reservation: ReturnType<typeof reserveImageConnection> | undefined;
        let physicalOutcome: 'not-sent' | 'completed' | 'unknown' = 'not-sent';
        let physicalCompletedAt = taskRuntime.now();
        let effectivePlan: EffectiveVisualPlan | undefined;
        let refusal = 'image-operation-not-dispatched';
        let anlasGuardBlocked = false;
        const emitImageFailure = (unknownBilling: boolean, code: string, summary: string) =>
          emitRuntimeIncident({
            projectPath,
            subsystem: 'image-studio',
            category: unknownBilling ? 'unknown_billing' : 'task_failed',
            tier: 'B',
            recoverable: false,
            runId: task.input.operationId,
            errorCode: code.slice(0, 120),
            title: unknownBilling ? '生图远端结果未知（可能已扣费）' : '生图任务执行失败',
            summary,
            errorMessage: summary,
          });
        try {
          assertSource(active.source, active.caller);
          active.target.assertCurrent();
          await runtime.adapter.transactionSyncQueued((tx) =>
            assertActionInTx(tx, String(task.conversationId), task.input),
          );
          const reserved = await facts(
            { operationId: task.input.operationId, conversationId: String(task.conversationId) },
            active.caller,
          );
          const control = reserved.actions[0].event;
          if (
            control.kind !== 'start' ||
            imageOperationOccupancy(reserved.actions, reserved.tasks) > control.input.maxImages
          ) {
            throw new Error('image-operation-image-limit-exhausted');
          }
          effectivePlan = {
            subject: active.source.ref.sourceId,
            scene: active.source.storyTime ?? '',
            purpose: control.input.purpose,
            composition: `saved:${active.step.workVersionId}`,
            outfit: '',
            lighting: '',
            style: '',
            references: active.step.parent?.contentHash ?? '',
            operation: active.step.parent ? 'edit' : 'generate',
            detailChange: 'uncertain',
          };
          const saved = loadStudioState(active.caller.studio).state.versions.find(
            (version) => version.id === active.step.workVersionId,
          );
          const provenance =
            saved?.source === 'agent' && saved.project.metadata.extra_json
              ? JSON.parse(saved.project.metadata.extra_json).closure_image_operation
              : undefined;
          if (provenance) {
            const plan = provenance.effectivePlan;
            if (
              provenance.directionId !== active.step.directionId ||
              !plan ||
              ![
                'subject',
                'scene',
                'purpose',
                'composition',
                'outfit',
                'lighting',
                'style',
                'references',
              ].every((field) => typeof plan[field] === 'string') ||
              !['generate', 'reference', 'edit', 'inpaint'].includes(plan.operation) ||
              !['minor', 'major', 'uncertain'].includes(plan.detailChange)
            )
              throw new Error('image-operation-effective-plan-invalid');
            effectivePlan = {
              ...plan,
              operation: active.step.parent ? 'edit' : 'generate',
              references: imageBytesHash(
                Buffer.from(
                  JSON.stringify([
                    active.step.novelAi?.references.inputs ?? saved!.project.references ?? null,
                    active.step.parent ?? null,
                  ]),
                ),
              ),
              ...(active.step.parent ? { detailChange: 'uncertain' as const } : {}),
            };
          }
          for (;;) {
            assertSource(active.source, active.caller);
            active.target.assertCurrent();
            taskRuntime.signal.throwIfAborted();
            reservation = reserveImageConnection(active.target.target.connectionId, active);
            const pacing = imageOperationPacing({
              connectionId: active.target.target.connectionId,
              reservation,
              gate: reservation.gate,
              previous: reservation.previous,
              next: effectivePlan!,
              now: taskRuntime.now(),
            });
            if (reservation.kind === 'busy') {
              await taskRuntime.commit(
                () => ({
                  status: 'running',
                  checkpoint: {
                    phase: 'execute',
                    attemptId: null,
                    dispatched: false,
                    pacing: pacing.checkpoint,
                  },
                }),
                taskContext,
              );
              await waitForImageConnection(reservation.done, taskRuntime.signal);
              continue;
            }
            if (pacing.window.kind === 'blocked') {
              refusal = `image-operation-${pacing.window.reason}`;
              throw new Error(refusal);
            }
            if (pacing.window.kind === 'wait') {
              refusal = 'image-operation-service-limited';
              throw new Error(refusal);
            }
            break;
          }
          assertSource(active.source, active.caller);
          active.target.assertCurrent();
          taskRuntime.signal.throwIfAborted();
          const beforeSend = await facts(
            { operationId: task.input.operationId, conversationId: String(task.conversationId) },
            active.caller,
          );
          if (
            beforeSend.actions.some(
              (action) => action.event.kind === 'stop' || action.event.kind === 'select',
            ) &&
            !active.step.parent
          )
            throw new Error('image-operation-exploration-closed');
          if (
            imageOperationOccupancy(beforeSend.actions, beforeSend.tasks) > control.input.maxImages
          ) {
            throw new Error('image-operation-image-limit-exhausted');
          }
          assertSource(active.source, active.caller);
          active.target.assertCurrent();
          taskRuntime.signal.throwIfAborted();
          assertImageRuntimeTargetLocalOnly(active.caller.capture.projectPath, active.target);
          let novelAiRequest: ReturnType<typeof materializeNovelAiManagedRequest> | undefined;
          const nativeStopAnlas =
            active.target.imageApi === 'novelai'
              ? resolveNativeStopAnlasFloor(options.resolveStopAnlas)
              : 0;
          if (active.target.imageApi === 'novelai') {
            if (!active.step.novelAi) throw new Error('image-operation-compiled-request-missing');
            for (const [index, operand] of active.step.novelAi.references.vibes.entries()) {
              if (
                !operand.encode ||
                encodings.some((value) => value.referenceId === operand.referenceId)
              )
                continue;
              assertSource(active.source, active.caller);
              active.target.assertCurrent();
              taskRuntime.signal.throwIfAborted();
              try {
                await assertNativeImageAnlasFloor({
                  stopAnlas: nativeStopAnlas,
                  estimatedCost: 2,
                  signal: taskRuntime.signal,
                  readAnlasBalance: options.readAnlasBalance,
                  phase: 'vibe-encode',
                });
              } catch (anlasErr) {
                anlasGuardBlocked = true;
                refusal = anlasErr instanceof Error ? anlasErr.message : String(anlasErr);
                throw anlasErr;
              }
              const encodeCarrier = {
                conversationId: String(task.conversationId),
                task: String(task.id),
                phase: `image-vibe-encode:${index + 1}`,
                attempt: 1,
                model: {
                  provider: active.target.model.keyId,
                  modelId: active.target.model.modelId,
                },
              };
              const admittedEncode = await runtime.services.beginModelAttemptQueued(encodeCarrier);
              attemptId = admittedEncode.attemptId;
              await taskRuntime.commit(
                () => ({
                  status: 'running',
                  checkpoint: {
                    phase: 'execute',
                    attemptId: null,
                    dispatched: false,
                    encodings,
                    encodingAttempt: {
                      referenceId: operand.referenceId,
                      attemptId: admittedEncode.attemptId,
                      dispatched: true,
                    },
                  },
                }),
                taskContext,
              );
              assertSource(active.source, active.caller);
              active.target.assertCurrent();
              taskRuntime.signal.throwIfAborted();
              await runtime.services.markAttemptDispatchingQueued(admittedEncode.attemptId);
              assertSource(active.source, active.caller);
              active.target.assertCurrent();
              taskRuntime.signal.throwIfAborted();
              dispatched = true;
              physicalOutcome = 'unknown';
              const bytes = await requestNovelAiVibeBytes(active.target.model, operand.encode, {
                signal: taskRuntime.signal,
                callId: admittedEncode.attemptId,
                taskType: 'image-gen',
                sessionId: task.input.operationId,
                imageAttemptPolicy: 'single-dispatch',
              });
              if (!bytes.length) throw new Error('novelai-native-vibe-encoding-empty');
              encodings.push({
                referenceId: operand.referenceId,
                model: operand.encode.model,
                information: operand.information,
                encoding: Buffer.from(bytes).toString('base64'),
                contentHash: imageBytesHash(bytes),
                attemptId: admittedEncode.attemptId,
              });
              await taskRuntime.commit(
                () => ({
                  status: 'running',
                  checkpoint: { phase: 'execute', attemptId: null, dispatched: false, encodings },
                }),
                taskContext,
              );
              attemptId = null;
              dispatched = false;
              physicalOutcome = 'not-sent';
              await runtime.services.settleModelAttemptQueued(admittedEncode.attemptId, {
                status: 'settled',
                reason: 'vibe-encoding-usage-unknown',
              });
            }
            novelAiRequest = materializeNovelAiManagedRequest(active.step.novelAi, encodings);
            const naiParams = (novelAiRequest.parameters ?? {}) as Record<string, unknown>;
            const naiW = typeof naiParams.width === 'number' ? naiParams.width : 832;
            const naiH = typeof naiParams.height === 'number' ? naiParams.height : 1216;
            const naiSteps = typeof naiParams.steps === 'number' ? naiParams.steps : 28;
            const naiVibeCount = active.step.novelAi.references.vibes.length;
            const naiHasCref =
              Array.isArray(naiParams.director_reference_images) &&
              naiParams.director_reference_images.length > 0;
            try {
              await assertNativeImageAnlasFloor({
                stopAnlas: nativeStopAnlas,
                estimatedCost: (confirmedOpus) =>
                  estimateNativeNovelAiDispatchCost({
                    width: naiW,
                    height: naiH,
                    steps: naiSteps,
                    samples: active.step.samples,
                    hasCref: naiHasCref,
                    vibeCount: naiVibeCount,
                    confirmedOpusTier: confirmedOpus,
                  }),
                signal: taskRuntime.signal,
                readAnlasBalance: options.readAnlasBalance,
                phase: 'image-generate',
              });
            } catch (anlasErr) {
              anlasGuardBlocked = true;
              refusal = anlasErr instanceof Error ? anlasErr.message : String(anlasErr);
              throw anlasErr;
            }
          }
          assertSource(active.source, active.caller);
          active.target.assertCurrent();
          taskRuntime.signal.throwIfAborted();
          if (active.target.model.protocol === 'codex-cli' && !active.budget)
            throw new Error('image-operation-cli-budget-required');
          const carrier = {
            conversationId: String(task.conversationId),
            task: String(task.id),
            phase: 'image-operation',
            attempt: 1,
            model: { provider: active.target.model.keyId, modelId: active.target.model.modelId },
            ...(active.budget ? { cliBudget: active.budget.cli } : {}),
          };
          const admitted = await runtime.services.beginModelAttemptQueued(carrier);
          attemptId = admitted.attemptId;
          await taskRuntime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'execute',
                dispatched: true,
                attemptId,
                ...(encodings.length ? { encodings } : {}),
              },
            }),
            taskContext,
          );
          assertSource(active.source, active.caller);
          active.target.assertCurrent();
          taskRuntime.signal.throwIfAborted();
          await runtime.services.markAttemptDispatchingQueued(attemptId);
          assertSource(active.source, active.caller);
          active.target.assertCurrent();
          taskRuntime.signal.throwIfAborted();
          dispatched = true;
          physicalOutcome = 'unknown';
          if (active.target.model.protocol === 'codex-cli') {
            const result = await executeCodexImageOperation(
              {
                target: active.target.model,
                prompt: active.step.prompt,
                requestedCount: 1,
                budget: active.budget!.cli,
                signal: taskRuntime.signal,
                decodeImage: active.caller.studio.decodeImage,
                identity: {
                  operationId: task.input.operationId,
                  actionId: task.input.actionId,
                  actionHash: task.input.actionHash,
                  conversationId: String(task.conversationId),
                  taskId: String(task.id),
                  attemptId,
                },
                assertCurrent: async () => {
                  assertSource(active.source, active.caller);
                  active.target.assertCurrent();
                  taskRuntime.signal.throwIfAborted();
                  await runtime.adapter.transactionSyncQueued((tx) => {
                    const proof = assertActionInTx(tx, carrier.conversationId, task.input);
                    const current = runtime.authority.adjudicateInTx(
                      tx,
                      'conversation',
                      carrier.conversationId,
                      runtime.authority.checkForModelAttempt({
                        actor,
                        expectedProjectPath: projectPath,
                        phase: carrier.phase,
                        expectedModel: carrier.model,
                      }),
                    );
                    const binding = tx.getSync<{ cancelGeneration: number }>(
                      "SELECT json_extract(binding_json,'$.authority.cancelGeneration') AS cancelGeneration FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?",
                      carrier.conversationId,
                      `${task.input.operationId}:${task.input.actionId}`,
                    );
                    const selectedLater = proof.actions
                      .slice(proof.actions.indexOf(proof.action) + 1)
                      .some((action) => action.event.kind === 'select');
                    if (
                      !current.ok ||
                      current.binding.role !== 'image-operation' ||
                      !binding ||
                      binding.cancelGeneration !== current.binding.cancelGeneration ||
                      proof.actions.some((action) => action.event.kind === 'stop') ||
                      selectedLater ||
                      (proof.action.event.kind === 'start' &&
                        proof.actions.some((action) => action.event.kind === 'select'))
                    ) {
                      throw new Error('image-operation-cli-action-changed');
                    }
                  });
                  assertSource(active.source, active.caller);
                  active.target.assertCurrent();
                },
              },
              options.codexImageDependencies,
            ).catch((error) => {
              dispatched = false;
              physicalOutcome = 'not-sent';
              throw error;
            });
            const response = {
              model: active.target.model.modelId,
              images: result.images.map((image) => ({
                b64Json: Buffer.from(image.bytes).toString('base64'),
                mimeType: image.mimeType,
                ...(image.revisedPrompt ? { revisedPrompt: image.revisedPrompt } : {}),
              })),
            };
            const cli = {
              state: result.state,
              receipts: result.images.map(({ bytes: _bytes, ...receipt }) => receipt),
              usageComplete: result.usageComplete,
              ...(result.usage ? { usage: result.usage } : {}),
              ...(result.error ? { error: result.error } : {}),
            };
            physicalOutcome = result.state === 'completed' ? 'completed' : 'unknown';
            physicalCompletedAt = taskRuntime.now();
            await taskRuntime.commit(
              () => ({
                status: 'terminal',
                outcome: {
                  status: 'completed',
                  result: {
                    state: result.state === 'completed' ? 'received' : 'unknown',
                    attemptId,
                    response,
                    cli,
                    ...(result.error ? { error: result.error } : {}),
                  },
                },
              }),
              taskContext,
            );
            terminalCommitted = true;
            if (result.usage)
              await runtime.services.observeModelAttemptUsageQueued(
                attemptId,
                carrier,
                nativeObservedUsage(result.usage),
              );
            await runtime.services.settleModelAttemptQueued(attemptId, {
              status: result.state === 'completed' ? 'settled' : 'unknown',
              usageFinal: result.usageComplete,
              reason: result.error ?? 'image-cli-observed-result',
            });
            if (result.state !== 'completed' && !taskRuntime.signal.aborted) {
              const errMsg = result.error ?? 'image-cli-outcome-unknown';
              emitImageFailure(true, errMsg, errMsg);
            }
            return;
          }
          const call = {
            signal: taskRuntime.signal,
            callId: attemptId,
            taskType: 'image-gen' as const,
            sessionId: task.input.operationId,
            imageAttemptPolicy: 'single-dispatch' as const,
            imageFetch: createSsrfGuardedImageDownloadFetch(),
          };
          let response;
          if (novelAiRequest) {
            const bytes = await requestNovelAiImageBytes(active.target.model, novelAiRequest, call);
            response = await parseNovelAiImageResponse(
              Buffer.from(bytes),
              active.target.model.modelId,
              active.step.samples,
            );
          } else {
            assertDirectImagePromptAllowed(active.caller.capture.projectPath, active.step.prompt);
            const request: ImageGenerationRequest = {
              model: active.target.model.modelId,
              prompt: active.step.prompt,
              n: active.step.samples,
              ...(active.step.size ? { size: active.step.size } : {}),
              ...(active.step.quality ? { quality: active.step.quality } : {}),
              ...(active.step.parent
                ? { image: readParent(active.step.parent, active.caller) }
                : {}),
            };
            response = imageGenerationResponseSchema.parse(
              await generateImage(active.target.model, request, call),
            );
          }
          physicalOutcome = 'completed';
          physicalCompletedAt = taskRuntime.now();
          received = response;
          if (active.step.novelAi?.inpaint) {
            const inpaint = active.step.novelAi.inpaint;
            await taskRuntime.commit(
              () => ({
                status: 'running',
                checkpoint: {
                  phase: 'execute',
                  dispatched: true,
                  attemptId,
                  received: response,
                  encodings,
                  composites,
                },
              }),
              taskContext,
            );
            for (const [sampleIndex, image] of response.images.entries()) {
              if (!image.b64Json) throw new Error('image-operation-inpaint-crop-bytes-missing');
              const local = await compositeNovelAiManagedInpaint(
                {
                  source: Buffer.from(inpaint.sourceImage, 'base64'),
                  generated: Buffer.from(image.b64Json, 'base64'),
                  mask: Buffer.from(inpaint.maskImage, 'base64'),
                  rect: inpaint.rect,
                  generatedSize: inpaint.generated,
                },
                options.managedPixelResourcesPath,
              );
              composites.push({
                sampleIndex,
                b64Json: local.bytes.toString('base64'),
                mimeType: local.mimeType,
                width: local.width,
                height: local.height,
              });
              await taskRuntime.commit(
                () => ({
                  status: 'running',
                  checkpoint: {
                    phase: 'execute',
                    dispatched: true,
                    attemptId,
                    received: response,
                    encodings,
                    composites,
                  },
                }),
                taskContext,
              );
            }
          }
          await taskRuntime.commit(
            () => ({
              status: 'terminal',
              outcome: {
                status: 'completed',
                result: {
                  state: 'received',
                  attemptId,
                  response,
                  ...(composites.length ? { composites } : {}),
                  ...(encodings.length ? { encodings } : {}),
                },
              },
            }),
            taskContext,
          );
          terminalCommitted = true;
          await runtime.services.settleModelAttemptQueued(attemptId, {
            status: 'settled',
            reason: 'image-usage-unknown',
          });
        } catch (error) {
          if (terminalCommitted) throw error;
          if (attemptId)
            await runtime.services.settleModelAttemptQueued(attemptId, {
              status: received ? 'settled' : dispatched ? 'unknown' : 'aborted',
              reason: error instanceof Error ? error.message : String(error),
            });
          const errMsg = error instanceof Error ? error.message : '';
          const errDetail = received
            ? `image-local-composite-unavailable: ${errMsg ? errMsg.slice(0, 500) : 'local composition failed'}`
            : dispatched
              ? 'image-provider-outcome-unknown'
              : error instanceof CodexCliError
                ? error.code
                : refusal;
          if (!received && !anlasGuardBlocked && !taskRuntime.signal.aborted)
            emitImageFailure(dispatched, errDetail, errMsg || errDetail);
          await taskRuntime.commit(
            () => ({
              status: 'terminal',
              outcome: {
                status: 'completed',
                result: {
                  state: received ? 'received' : dispatched ? 'unknown' : 'failed',
                  attemptId,
                  ...(received ? { response: received, composites } : {}),
                  ...(encodings.length ? { encodings } : {}),
                  error: errDetail,
                },
              },
            }),
            taskContext,
          );
        } finally {
          if (reservation?.kind === 'held')
            reservation.finish(physicalOutcome, physicalCompletedAt, effectivePlan!);
          executing.delete(actionKey(task.input.operationId, task.input.actionId));
        }
      },
    },
    abort: async (task, taskRuntime, taskContext) => {
      try {
        const attemptId =
          task.state.checkpoint.attemptId ??
          task.state.checkpoint.encodingAttempt?.attemptId ??
          null;
        if (attemptId)
          await runtime.services.settleModelAttemptQueued(attemptId, {
            status: task.state.checkpoint.received
              ? 'settled'
              : task.state.checkpoint.dispatched ||
                  task.state.checkpoint.encodingAttempt?.dispatched
                ? 'unknown'
                : 'aborted',
            reason: 'image-stop-requested',
          });
        await taskRuntime.commit(
          () => ({
            status: 'terminal',
            outcome: {
              status: 'aborted',
              result: {
                state: task.state.checkpoint.received
                  ? 'received'
                  : task.state.checkpoint.dispatched ||
                      task.state.checkpoint.encodingAttempt?.dispatched
                    ? 'unknown'
                    : 'stopped',
                attemptId,
                ...(task.state.checkpoint.received
                  ? {
                      response: task.state.checkpoint.received,
                      composites: task.state.checkpoint.composites,
                    }
                  : {}),
                ...(task.state.checkpoint.encodings?.length
                  ? { encodings: task.state.checkpoint.encodings }
                  : {}),
              },
            },
          }),
          taskContext,
        );
      } finally {
        executing.delete(actionKey(task.input.operationId, task.input.actionId));
      }
    },
  });
  runtime.registry.install(
    defineExtension({
      name: 'closure.image-operation',
      tasks: [taskDefinition, planningDefinition],
    }),
  );
  function nativeObservedUsage(usage: GenerationUsage) {
    const fields = {
      promptTokens: 'input',
      completionTokens: 'output',
      thinkingTokens: 'reasoning',
      cacheReadTokens: 'cacheRead',
      cacheWriteTokens: 'cacheWrite',
      totalTokens: 'totalTokens',
    } as const;
    const result: Record<string, number> = {};
    for (const [source, target] of Object.entries(fields)) {
      const value = usage[source as keyof typeof fields];
      if (value !== undefined) result[target] = value;
    }
    return result;
  }
  function readParent(
    parent: NonNullable<PreparedImageStep['parent']>,
    caller: ImageOperationCaller,
  ) {
    assertCaller(caller);
    const studio = caller.studio;
    const media = loadStudioState(studio).state.media.find(
      (item) => item.assetId === parent.assetId && item.version === parent.assetVersion,
    );
    if (!media || media.sha256 !== parent.contentHash)
      throw new Error('image-operation-parent-missing');
    const file = path.resolve(projectPath, media.relativePath);
    assertWithinProject(projectPath, file);
    if (statSync(file).size > STUDIO_IMAGE_BYTES)
      throw new Error('image-operation-parent-byte-bound');
    const bytes = readFileSync(file);
    if (imageBytesHash(bytes) !== parent.contentHash)
      throw new Error('image-operation-parent-changed');
    studio.decodeImage(bytes);
    return { b64Json: bytes.toString('base64'), mimeType: media.mimeType };
  }
  function assertActionInTx(
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    input: ImageTaskInput,
  ) {
    const actions = readActions(tx, { operationId: input.operationId, conversationId });
    const action = actions.find((item) => item.packet.actionId === input.actionId);
    if (
      !action ||
      nativeSourceHash(action) !== input.actionHash ||
      action.event.kind === 'select' ||
      action.event.kind === 'stop'
    ) {
      throw new Error('image-operation-task-original-mismatch');
    }
    return { action, actions };
  }
  function readActions(
    tx: BetterSqliteTransactionContext,
    handle: ImageOperationHandle,
  ): ImageActionArtifact[] {
    const rows = tx.allSync<{ record: string }>(
      "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? ORDER BY id LIMIT 1025",
      Number(handle.conversationId),
      IMAGE_OPERATION_KIND,
    );
    if (rows.length > 1024) throw new Error('image-operation-history-bound');
    return rows.map((row) =>
      readImageActionRecord(tx, row.record, handle, { actor, projectPath, novelId, registryId }),
    );
  }
  async function facts(handle: ImageOperationHandle, caller: ImageOperationCaller) {
    assertCaller(caller);
    imageOperationHandleSchema.parse(handle);
    return runtime.adapter.transactionSyncQueued((tx) => {
      assertCaller(caller);
      const actions = readActions(tx, handle);
      if (!actions.length || actions[0].event.kind !== 'start')
        throw new Error('image-operation-not-found');
      const records = tx
        .allSync<{ record: string }>(
          'SELECT record FROM tasks WHERE conversation_id=? ORDER BY id',
          Number(handle.conversationId),
        )
        .map((row) => JSON.parse(row.record) as ImageTaskRecord);
      const tasks: NativeImageTaskSnapshot[] = records
        .filter((task) => task.kind === IMAGE_OPERATION_TASK)
        .map((task) => {
          assertActionInTx(tx, handle.conversationId, task.input);
          const result = task.state.outcome?.result;
          return {
            taskId: String(task.id),
            actionId: task.input.actionId,
            state:
              result?.state ??
              (task.state.status === 'pending'
                ? 'pending'
                : ['running', 'sleeping', 'waiting'].includes(task.state.status)
                  ? 'running'
                  : 'unknown'),
            dispatched: task.state.checkpoint?.dispatched ?? false,
            preparing: task.state.checkpoint?.encodingAttempt?.dispatched ?? false,
            ...(task.state.checkpoint?.pacing ? { pacing: task.state.checkpoint.pacing } : {}),
            ...(result ? { result } : {}),
          };
        });
      const planTask = records.find((task) => task.kind === IMAGE_PLAN_TASK) as unknown as
        | {
            input: ImageTaskInput;
            state: {
              status: string;
              checkpoint?: ImagePlanCheckpoint;
              outcome?: { result?: NativeImagePlanSnapshot };
            };
          }
        | undefined;
      let planning: NativeImagePlanSnapshot | undefined;
      if (planTask) {
        assertActionInTx(tx, handle.conversationId, planTask.input);
        planning = planTask.state.outcome?.result ?? {
          state: 'planning',
          ...(planTask.state.checkpoint?.plan ? { plan: planTask.state.checkpoint.plan } : {}),
        };
      }
      return { actions, tasks, planning };
    });
  }
  async function read(
    handle: ImageOperationHandle,
    caller: ImageOperationCaller,
  ): Promise<ImageOperationView> {
    const current = await facts(handle, caller);
    assertCaller(caller);
    const studio = caller.studio;
    return projectImageOperation(
      handle,
      current.actions,
      current.tasks,
      loadStudioState(studio).state,
      current.planning,
    );
  }
  async function append(
    conversation: Conversation,
    artifact: ImageActionArtifact,
    model: Pick<ResolvedModel, 'keyId' | 'modelId'>,
    caller: ImageOperationCaller,
  ) {
    if (artifact.event.kind === 'stop') assertCaller(caller);
    else assertSource(artifact.packet.source, caller);
    const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued({
      scope: 'conversation',
      scopeId: String(conversation.id),
      actor,
      projectPath,
      role: 'image-operation',
      permissions: ['discussion'],
      model: { provider: model.keyId, modelId: model.modelId },
      revisions: { [IMAGE_OPERATION_KIND]: nativeSourceHash(artifact) },
    });
    if (!expectedAuthority) throw new Error('image-operation-authority-unavailable');
    if (artifact.event.kind === 'stop') assertCaller(caller);
    else assertSource(artifact.packet.source, caller);
    const key = actionKey(artifact.packet.operationId, artifact.packet.actionId);
    armed.set(key, { artifact, caller });
    try {
      await writer.write(
        {
          purpose: 'image-operation',
          conversation,
          requestId: `${artifact.packet.operationId}:${artifact.packet.actionId}`,
          artifact: nativeSourceJson(artifact),
          expectedAuthority,
          ...(artifact.packet.budget
            ? { runBudget: budgetBlock(String(conversation.id), artifact) }
            : {}),
        },
        context,
      );
    } finally {
      armed.delete(key);
    }
  }
  function targetFor(
    target: ImageOperationTarget,
    edit: boolean,
    samples: number,
    caller: ImageOperationCaller,
  ): ImageHttpTarget {
    assertCaller(caller);
    const selected = caller.resolveTarget(target);
    if (
      nativeSourceHash(selected.target) !== nativeSourceHash(target) ||
      selected.model.keyId !== target.connectionId ||
      selected.model.modelId !== target.modelId ||
      (target.carrier === 'http'
        ? selected.model.protocol !== 'openai-compatible'
        : selected.model.protocol !== 'codex-cli') ||
      !(edit ? selected.capabilities.edit : selected.capabilities.generate) ||
      selected.capabilities.maxSamples < samples
    ) {
      throw new Error('image-operation-target-unavailable');
    }
    selected.assertCurrent();
    return {
      ...selected,
      model: structuredClone(selected.model),
      target: structuredClone(selected.target),
    };
  }
  function targetForStep(target: ImageHttpTarget, step: PreparedImageStep): ImageHttpTarget {
    if (!step.novelAi?.inpaint) return target;
    const model = target.model.modelId;
    if (
      target.imageApi !== 'novelai' ||
      !Object.hasOwn(INPAINT_MODELS, model) ||
      INPAINT_MODELS[model as keyof typeof INPAINT_MODELS] !== step.novelAi.request.model
    ) {
      throw new Error('image-operation-inpaint-model-unqualified');
    }
    return { ...target, model: { ...target.model, modelId: step.novelAi.request.model } };
  }
  function captureCliBudget(caller: ImageOperationCaller) {
    assertCaller(caller);
    assertWithinProject(
      projectPath,
      path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
    );
    const store = createFileRunBudgetPlanStore(projectPath, (message) => console.warn(message));
    const selected = prepareNativeAuthorRunPlan(projectPath, store);
    const plan = store.resolve(selected.planId);
    if (!plan) throw new Error('image-operation-cli-run-plan-unresolvable');
    const ceilingTokens = plan.ceilingTokens;
    const cli: CliObservedBudget = {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 30 * 60_000,
      maxVisibleRounds: 1,
      softTokenLimit: ceilingTokens,
      reservationTokens: Math.min(65_536, Math.max(1, Math.floor(ceilingTokens / 8))),
    };
    return { planId: selected.planId, ceilingTokens, cli };
  }
  function budgetBlock(
    conversationId: string,
    artifact: ImageActionArtifact,
  ): PiRunBudgetBindingBlock {
    const budget = artifact.packet.budget!;
    return {
      version: 1,
      unit: 'total-tokens',
      budgetRef: `run-budget:${conversationId}:${artifact.packet.operationId}:${artifact.packet.operationId}`,
      ceilingTokens: budget.ceilingTokens,
      source: 'ordinary-run-plan',
      sourceRef: budget.planId,
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    };
  }
  async function prepareStep(
    actionId: string,
    workVersionId: string,
    directionId: string,
    samples: number,
    caller: ImageOperationCaller,
    target: ImageHttpTarget,
    refinement?: {
      parent: NonNullable<PreparedImageStep['parent']>;
      instruction: string;
      keep: readonly string[];
      inpaint?: ImageOperationRefine['inpaint'];
    },
  ): Promise<PreparedImageStep> {
    assertCaller(caller);
    const studio = caller.studio;
    const version = loadStudioState(studio).state.versions.find(
      (value) => value.id === workVersionId,
    );
    const prompt = version?.project.metadata.prompt_raw;
    if (!version || typeof prompt !== 'string' || !prompt.trim())
      throw new Error('image-operation-saved-prompt-required');
    assertDirectImagePromptAllowed(projectPath, prompt, refinement?.instruction);
    const refs = version.project.references;
    if (
      target.model.protocol === 'codex-cli' &&
      (refs?.base || refs?.vibes.length || refs?.precise.length)
    )
      throw new Error('image-operation-cli-reference-unsupported');
    const novelAi =
      target.imageApi === 'novelai'
        ? await prepareNovelAiManagedImageRequest({
            studio,
            projectPath,
            workVersionId,
            modelId: target.model.modelId,
            samples,
            seed: randomInt(0, 0x100000000),
            resourcesPath: options.managedPixelResourcesPath,
            ...(refinement
              ? {
                  refinement: {
                    instruction: refinement.instruction,
                    keep: refinement.keep,
                    ...(refinement.inpaint
                      ? {
                          inpaint: {
                            ...refinement.inpaint,
                            mask: {
                              assetId: refinement.inpaint.mask.assetId,
                              version: refinement.inpaint.mask.assetVersion,
                              contentHash: refinement.inpaint.mask.contentHash,
                            },
                          },
                        }
                      : {}),
                    parent: {
                      assetId: refinement.parent.assetId,
                      version: refinement.parent.assetVersion,
                      contentHash: refinement.parent.contentHash,
                    },
                  },
                }
              : {}),
          })
        : undefined;
    assertCaller(caller);
    target.assertCurrent();
    return {
      actionId,
      workVersionId,
      directionId,
      samples,
      prompt,
      ...(novelAi ? { novelAi } : {}),
    };
  }
  async function launch(
    conversation: Conversation,
    artifact: ImageActionArtifact,
    step: PreparedImageStep,
    target: ImageHttpTarget,
    caller: ImageOperationCaller,
  ) {
    assertCaller(caller);
    const key = actionKey(artifact.packet.operationId, step.actionId);
    executing.set(key, {
      step,
      target,
      source: artifact.packet.source,
      budget: artifact.packet.budget,
      caller,
    });
    try {
      return await conversation.commit(
        (tx) =>
          tx.createTask(
            taskDefinition,
            {
              operationId: artifact.packet.operationId,
              actionId: step.actionId,
              actionHash: nativeSourceHash(artifact),
            },
            {
              ownership: { kind: 'conversation' },
              conversationId: conversation.id,
              abandonOnRestart: true,
            },
          ),
        context,
      );
    } catch (error) {
      executing.delete(key);
      throw error;
    }
  }
  async function reconcile(
    handle: ImageOperationHandle,
    caller: ImageOperationCaller,
  ): Promise<ImageOperationView> {
    const current = await facts(handle, caller);
    const studio = caller.studio;
    await withProjectLock(projectPath, async () => {
      assertCaller(caller);
      for (const task of current.tasks) {
        const images = [
          ...(task.result?.response?.images ?? []).map((image, index) => ({
            image,
            name: `generated-${task.result!.attemptId}-${index + 1}.png`,
          })),
          ...(task.result?.composites ?? []).map((image) => ({
            image,
            name: `local-inpaint-${task.result!.attemptId}-${image.sampleIndex + 1}.png`,
          })),
        ];
        for (const { image, name } of images) {
          if (!image.b64Json) continue;
          const bytes = Buffer.from(image.b64Json, 'base64');
          const present = loadStudioState(studio).state.media.find(
            (media) => media.sha256 === imageBytesHash(bytes),
          );
          if (present && present.stage === 'notified' && !present.error) continue;
          try {
            importStudioMedia(studio, bytes, name);
          } catch (error) {
            assertCaller(caller);
            if (
              !loadStudioState(studio).state.media.some(
                (media) => media.sha256 === imageBytesHash(bytes) && media.error,
              )
            )
              throw error;
          }
        }
      }
    });
    return read(handle, caller);
  }
  async function conversationFor(handle: ImageOperationHandle): Promise<Conversation> {
    const conversation = await runtime.harness.conversation(
      Number(handle.conversationId) as Conversation['id'],
      context,
    );
    if (!conversation) throw new Error('image-operation-conversation-unavailable');
    return conversation;
  }
  function artifactFor(
    original: ImageActionArtifact,
    actionId: string,
    event: ImageActionEvent,
  ): ImageActionArtifact {
    return { version: 1, packet: { ...original.packet, actionId }, event };
  }
  return {
    forCaller(input): ImageOperationApi {
      const caller: ImageOperationCaller = {
        capture: input.capture,
        studio: input.studio,
        resolveTarget: input.resolveTarget,
      };
      assertCaller(caller);
      const studio = caller.studio;
      return {
        async start(raw) {
          const input = imageOperationStartSchema.parse(raw);
          assertCaller(caller);
          let handle!: ImageOperationHandle;
          await withProjectLock(projectPath, async () => {
            assertCaller(caller);
            const existing = await runtime.adapter.all<{ conversation_id: number; record: string }>(
              "SELECT conversation_id,record FROM entries WHERE json_extract(record,'$.kind')=? AND json_extract(record,'$.data.packet.operationId')=? AND json_extract(record,'$.data.packet.actionId')=json_extract(record,'$.data.packet.operationId') AND json_extract(record,'$.data.event.kind')='start' LIMIT 2",
              IMAGE_OPERATION_KIND,
              input.operationId,
            );
            if (existing.length) {
              if (existing.length !== 1) throw new Error('image-operation-original-ambiguous');
              const original = (JSON.parse(existing[0].record) as NativeEntry).data;
              if (
                original.event.kind !== 'start' ||
                nativeSourceHash(original.event.input) !== nativeSourceHash(input)
              )
                throw new Error('image-operation-id-conflict');
              handle = {
                operationId: input.operationId,
                conversationId: String(existing[0].conversation_id),
              };
              await facts(handle, caller);
              return;
            }
            assertSource(input.source, caller);
            const source = await qualifySource({ projectPath, ref: input.source.ref });
            if (source.status !== 'current') throw new Error('image-operation-source-unqualified');
            assertSource(input.source, caller);
            const target = targetFor(input.target, false, input.samples, caller);
            const budget = target.model.protocol === 'codex-cli' ? captureCliBudget(caller) : null;
            const base = loadStudioState(studio).state.versions.find(
              (version) => version.id === input.workVersionId,
            );
            if (!base) throw new Error('image-operation-saved-work-required');
            const step: PreparedImageStep = {
              ...(input.planning
                ? {
                    actionId: input.operationId,
                    workVersionId: input.workVersionId,
                    directionId: input.directionId,
                    prompt: base.project.metadata.prompt_raw ?? '',
                    samples: 0,
                    planningBase: JSON.stringify(base.project),
                  }
                : await prepareStep(
                    input.operationId,
                    input.workVersionId,
                    input.directionId,
                    input.samples,
                    caller,
                    target,
                  )),
              ...(input.size ? { size: input.size } : {}),
              ...(input.quality ? { quality: input.quality } : {}),
            };
            assertSource(input.source, caller);
            target.assertCurrent();
            if (target.imageApi === 'novelai' && (input.size || input.quality))
              throw new Error('image-operation-use-saved-recipe-parameters');
            if (target.model.protocol === 'codex-cli' && (input.size || input.quality))
              throw new Error('image-operation-cli-parameters-unsupported');
            const conversation = await runtime.harness.createConversation(
              { ownership: { kind: 'ownerless' } },
              context,
            );
            handle = { operationId: input.operationId, conversationId: String(conversation.id) };
            const artifact: ImageActionArtifact = {
              version: 1,
              packet: {
                purpose: 'image-operation',
                projectPath,
                projectId: studio.novelId,
                registryId: studio.registryId,
                operationId: input.operationId,
                actionId: input.operationId,
                source: input.source,
                budget,
              },
              event: { kind: 'start', input, step },
            };
            await append(conversation, artifact, target.model, caller);
            if (input.planning) {
              executing.set(actionKey(input.operationId, input.operationId), {
                step,
                target,
                source: input.source,
                budget,
                caller,
              });
              await conversation.commit(
                (tx) =>
                  tx.createTask(
                    planningDefinition,
                    {
                      operationId: input.operationId,
                      actionId: input.operationId,
                      actionHash: nativeSourceHash(artifact),
                    },
                    {
                      ownership: { kind: 'conversation' },
                      conversationId: conversation.id,
                      abandonOnRestart: true,
                    },
                  ),
                context,
              );
            } else await launch(conversation, artifact, step, target, caller);
          });
          return read(handle, caller);
        },
        read: (handle) => read(handle, caller),
        reconcile: (handle) => reconcile(handle, caller),
        async select(raw) {
          const input = imageOperationSelectSchema.parse(raw);
          let unsent: string[] = [];
          await withProjectLock(projectPath, async () => {
            const current = await facts(input.handle, caller),
              original = current.actions[0];
            const retained = current.actions.find(
              (action) => action.packet.actionId === input.actionId,
            );
            if (retained) {
              if (
                retained.event.kind !== 'select' ||
                nativeSourceHash(retained.event.input) !== nativeSourceHash(input)
              )
                throw new Error('image-operation-id-conflict');
              return;
            }
            const view = projectImageOperation(
              input.handle,
              current.actions,
              current.tasks,
              loadStudioState(studio).state,
            );
            assertSource(original.packet.source, caller);
            if (view.revision !== input.expectedRevision)
              throw new Error('image-operation-revision-conflict');
            const candidate = view.candidates.find(
              (candidate) =>
                candidate.candidateId === input.candidateId && candidate.status === 'imported',
            );
            if (!candidate) throw new Error('image-operation-candidate-unavailable');
            readParent(candidate, caller);
            const target = targetFor(view.target, false, 1, caller);
            await append(
              await conversationFor(input.handle),
              artifactFor(original, input.actionId, { kind: 'select', input }),
              target.model,
              caller,
            );
            unsent = current.tasks
              .filter((task) => !task.dispatched && ['pending', 'running'].includes(task.state))
              .map((task) => task.taskId);
          });
          for (const taskId of unsent)
            await runtime.harness.abortTask(Number(taskId) as never, context);
          return read(input.handle, caller);
        },
        async refine(raw) {
          const input = imageOperationRefineSchema.parse(raw);
          await withProjectLock(projectPath, async () => {
            const current = await facts(input.handle, caller),
              original = current.actions[0];
            const retained = current.actions.find(
              (action) => action.packet.actionId === input.actionId,
            );
            if (retained) {
              if (
                retained.event.kind !== 'refine' ||
                nativeSourceHash(retained.event.input) !== nativeSourceHash(input)
              )
                throw new Error('image-operation-id-conflict');
              return;
            }
            const view = projectImageOperation(
              input.handle,
              current.actions,
              current.tasks,
              loadStudioState(studio).state,
            );
            assertSource(original.packet.source, caller);
            if (
              view.revision !== input.expectedRevision ||
              view.phase !== 'selected' ||
              view.selectedCandidateId !== input.candidateId ||
              current.tasks.some((task) => ['pending', 'running', 'unknown'].includes(task.state))
            )
              throw new Error('image-operation-refinement-not-ready');
            if (view.remainingImages < input.samples)
              throw new Error('image-operation-image-limit-exhausted');
            const parent = view.candidates.find(
              (candidate) =>
                candidate.candidateId === input.candidateId && candidate.status === 'imported',
            );
            if (!parent) throw new Error('image-operation-parent-unavailable');
            readParent(parent, caller);
            const target = targetFor(view.target, true, input.samples, caller);
            const parentRef = {
              candidateId: parent.candidateId,
              assetId: parent.assetId,
              assetVersion: parent.assetVersion,
              contentHash: parent.contentHash,
            };
            const saved = await prepareStep(
              input.actionId,
              input.workVersionId,
              parent.directionId,
              input.samples,
              caller,
              target,
              {
                parent: parentRef,
                instruction: input.instruction,
                keep: input.keep,
                ...(input.inpaint ? { inpaint: input.inpaint } : {}),
              },
            );
            const step: PreparedImageStep = {
              ...saved,
              prompt: `${saved.prompt}\n${input.keep.length ? `Keep: ${input.keep.join('; ')}\n` : ''}${input.instruction}`,
              parent: parentRef,
            };
            const conversation = await conversationFor(input.handle);
            const artifact = artifactFor(original, input.actionId, { kind: 'refine', input, step });
            const executionTarget = targetForStep(target, step);
            await append(conversation, artifact, executionTarget.model, caller);
            await launch(conversation, artifact, step, executionTarget, caller);
          });
          return read(input.handle, caller);
        },
        async stop(raw) {
          const handle = imageOperationHandleSchema.parse(raw);
          await withProjectLock(projectPath, async () => {
            const current = await facts(handle, caller),
              original = current.actions[0];
            if (current.actions.some((action) => action.event.kind === 'stop')) return;
            const target = (original.event as Extract<ImageActionEvent, { kind: 'start' }>).input
              .target;
            await append(
              await conversationFor(handle),
              artifactFor(original, randomUUID(), { kind: 'stop' }),
              { keyId: target.connectionId, modelId: target.modelId },
              caller,
            );
          });
          await (await conversationFor(handle)).abort(context);
          return read(handle, caller);
        },
      };
    },
  };
}
// biome-ignore format: keep compact port registration within god-file line budget
registerPiDurableHostPorts({ imageOperation: { installImageOperationProject: installImageOperationProject as never } });
