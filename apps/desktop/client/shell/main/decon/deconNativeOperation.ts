import { captureNativeModelRetry } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import type { DeconCost, DeconJob } from '@closure/shared-contracts';
import { parseDeconMaterialRef } from '@closure/shared-contracts';
import path from 'node:path';
import { getDeconJob } from '@closure/storage-engine/db/closure-decon';
import {
  assertGlobalMaterialColdCancellation,
  getMaterialRow,
  getGlobalMaterialsRoot,
} from '../db/materialIndexer';
import type { CapturedGlobalMaterialAuthorization } from '../runtime/piDurable/globalMaterialOwner';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { readDeconCurrentFingerprints } from './deconJob';
import { getDeconLlmCore } from '@closure/creative-domains/decon/deconLlmCore';
import { DeconJobGoneError, isDeconLengthExhaustedError } from './deconRun';
import type { NativePipelineOperation } from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';
import { readRoutedNativeOperationFamilyUsage } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { deconCostFromNativeUsage } from '@closure/creative-domains/decon/deconNativeCost';

export interface DeconNativeOperation extends Omit<NativePipelineOperation, 'generateText'> {
  generateText(
    input: Parameters<NativePipelineOperation['generateText']>[0],
  ): Promise<
    Awaited<ReturnType<NativePipelineOperation['generateText']>> & { nativeCost: DeconCost }
  >;
}

/** Business namespace selects a host only; exact native read/admission supplies authority. */
function deconWorkspace(job: DeconJob) {
  const parsed = parseDeconMaterialRef(job.materialRef);
  if (parsed === null) throw new Error('pi operation: decon-material-reference-invalid');
  const projectPath =
    parsed.scope === 'global'
      ? getGlobalMaterialsRoot()
      : parsed.projectId === null
        ? undefined
        : getProjectById(parsed.projectId)?.path;
  if (!projectPath?.trim()) throw new Error('pi operation: decon-workspace-missing');
  return { ...parsed, projectPath: path.resolve(projectPath) };
}

export async function readDeconNativeCost(job: DeconJob): Promise<DeconCost | undefined> {
  if (getDeconJob(job.jobId) === null) throw new DeconJobGoneError(job.jobId);
  const subject = deconWorkspace(job);
  const usage = await readRoutedNativeOperationFamilyUsage({
    projectPath: subject.projectPath,
    source: 'decon',
    invocationKeyPrefix: `decon:${job.jobId}:`,
  });
  if (usage.operations.length === 0) {
    if (job.cost.calls > 0) throw new Error('pi operation: decon-accounting-original-missing');
    return undefined;
  }
  return deconCostFromNativeUsage(job.jobId, usage);
}

const activeOperations = new Map<string, NativePipelineOperation>();

export function registerDeconNativeOperation(
  jobId: string,
  operation: NativePipelineOperation,
): () => void {
  if (activeOperations.has(jobId)) throw new Error('pi operation: decon-operation-active');
  activeOperations.set(jobId, operation);
  return () => {
    if (activeOperations.get(jobId) === operation) activeOperations.delete(jobId);
  };
}

export function getActiveDeconNativeOperation(jobId: string): NativePipelineOperation | undefined {
  return activeOperations.get(jobId);
}

export function prepareDeconNativeOperation(
  job: DeconJob,
  allowCreate = job.cost.calls === 0,
  retryUnits?: readonly { pass: string; unit: string }[],
): DeconNativeOperation {
  const subject = deconWorkspace(job);
  const createOperation = getDeconLlmCore()?.createOperation;
  if (createOperation === undefined)
    throw new Error('pi operation: decon-operation-core-unavailable');
  const operation = createOperation({
    projectPath: subject.projectPath,
    source: 'decon',
    invocationKey: `decon:${job.jobId}:${job.materialContentHash}:${job.derivedHash}`,
    allowCreate,
    ...(job.modelOverrides?.extraction ? { modelOverrides: job.modelOverrides } : {}),
    ...(retryUnits?.length
      ? {
          authorRetry: captureNativeModelRetry({
            projectPath: subject.projectPath,
            source: 'decon',
            rootInvocationKey: `decon:${job.jobId}:${job.materialContentHash}:${job.derivedHash}`,
            units: retryUnits,
          }),
        }
      : {}),
    sourceRevisions: {
      [`material:${subject.materialId}`]: job.materialContentHash,
      [`derived:${subject.materialId}`]: job.derivedHash,
    },
    validateSource: () => {
      const live = getDeconJob(job.jobId);
      const material = getMaterialRow(subject.materialId);
      const currentWorkspace = live === null ? undefined : deconWorkspace(live);
      const fingerprints = readDeconCurrentFingerprints(subject.materialId);
      if (
        live === null ||
        live.status !== 'running' ||
        live.materialRef !== job.materialRef ||
        currentWorkspace?.projectPath !== subject.projectPath ||
        material === null ||
        material.scope !== subject.scope ||
        material.projectId !== subject.projectId ||
        fingerprints === null ||
        fingerprints.materialContentHash !== job.materialContentHash ||
        fingerprints.derivedHash !== job.derivedHash
      ) {
        throw new Error('pi operation: decon-source-or-state-stale');
      }
    },
  });
  return {
    ...operation,
    generateText: async (input) => {
      try {
        const response = await operation.generateText(input);
        const nativeCost = await readDeconNativeCost(job);
        if (nativeCost === undefined)
          throw new Error('pi operation: decon-accounting-original-missing');
        return { ...response, nativeCost };
      } catch (err) {
        if (isDeconLengthExhaustedError(err)) {
          const nativeCost = await readDeconNativeCost(job);
          if (nativeCost === undefined)
            throw new Error('pi operation: decon-accounting-original-missing');
          return {
            model: 'native-length-exhausted',
            text: '',
            finishReason: 'length' as const,
            nativeCost,
          };
        }
        throw err;
      }
    },
  };
}

export async function cancelDeconNativeOperation(
  job: DeconJob,
  reason: string,
  globalCapture?: CapturedGlobalMaterialAuthorization,
): Promise<void> {
  const active = activeOperations.get(job.jobId);
  if (active !== undefined) await active.cancel(reason);
  else if (parseDeconMaterialRef(job.materialRef)?.scope === 'global')
    await assertGlobalMaterialColdCancellation(globalCapture);
  else await prepareDeconNativeOperation(job, false).cancel(reason);
}
