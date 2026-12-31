import {
  formatCliBridgeConsentError,
  isCliProtocol,
  type ModelRef,
  type NativeDialoguePorts,
  type PlanWorldBackfillPort,
} from '@closure/shared-contracts';
import { runWithoutRunPhaseObserver } from '@closure/shell-core/model/runPhaseContext';
import { readCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import {
  getCliProviderAdapter,
  qualifyCliExecution,
} from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { resolveNativeModelRefForProject } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyAdapters';
import * as localPolicy from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { createNativeChapterSourceValidator } from '../../runtime/nativeChapterSourceReceipt';
import { nativeDialoguePorts } from '../../runtime/piDurable/dialogueHostRegistry';
import {
  readRoutedNativeOperationSourceReceipts,
  readRoutedNativeOperationSourceRevisions,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { createAgyBridgeLaneModeResolver, type agyBridgeProductionDeps } from '../agyBridgeIpc';

export function buildNativeDialoguePorts(params: {
  agyBridgeDeps: ReturnType<typeof agyBridgeProductionDeps>;
  planWorldBackfill: PlanWorldBackfillPort;
}): {
  nativeDialogueWithDefaults: NativeDialoguePorts & {
    readonly supportsExternalModelForProject?: (
      ref: ModelRef | undefined,
      projectPath?: string,
    ) => Promise<boolean>;
  };
  resolveExternalTurnMode: NonNullable<NativeDialoguePorts['resolveExternalTurnMode']>;
} {
  const { agyBridgeDeps, planWorldBackfill } = params;
  const resolveNativeModelRef = resolveNativeModelRefForProject;

  const resolveExternalTurnMode: NonNullable<
    NativeDialoguePorts['resolveExternalTurnMode']
  > = async (ref, hasTools) => {
    const modelRef = ref ?? { keyId: 'default', modelId: 'default' };
    const resolved = resolveModel(modelRef);
    if (!isCliProtocol(resolved.protocol)) return undefined;
    if (!hasTools) return 'text-only';
    if (resolved.protocol === 'antigravity-cli') {
      const mode = createAgyBridgeLaneModeResolver(agyBridgeDeps)({ modelRef });
      if (mode.mode === 'rejected')
        throw new Error(
          formatCliBridgeConsentError({
            protocol: resolved.protocol,
            state: mode.state,
            conflicts: mode.conflicts,
          }),
        );
      return mode.mode === 'bridge' ? 'closure-tools' : 'text-only';
    }
    const consent = readCliBridgeConsent(resolved.protocol);
    if (consent.state === 'ok') return 'closure-tools';
    if (consent.state === 'declined' || consent.state === 'revoked') return 'text-only';
    throw new Error(formatCliBridgeConsentError(consent));
  };

  const nativeDialogueWithDefaults: NativeDialoguePorts & {
    readonly supportsExternalModelForProject?: (
      ref: ModelRef | undefined,
      projectPath?: string,
    ) => Promise<boolean>;
  } = {
    ...nativeDialoguePorts,
    planWorldBackfill,
    captureNativeAuthorOperation: (input) =>
      nativeDialoguePorts.captureNativeAuthorOperation?.(input),
    createNativeChapterSourceValidator: (input) =>
      createNativeChapterSourceValidator({
        ...input,
        readReceipts: readRoutedNativeOperationSourceReceipts,
        readOriginalSourceRevisions: readRoutedNativeOperationSourceRevisions,
      }),
    runNativeTurn: (input, executeTool) =>
      nativeDialoguePorts.runNativeTurn(
        { ...input, modelRef: resolveNativeModelRef(input.modelRef, input.projectPath) },
        executeTool,
      ),
    runNativeChild: (input, executeTool) =>
      runWithoutRunPhaseObserver(() =>
        nativeDialoguePorts.runNativeChild(
          input.operation || input.origin
            ? input
            : { ...input, modelRef: resolveNativeModelRef(input.modelRef, input.projectPath) },
          executeTool,
        ),
      ),
    runNativeCard: (input, executeTool) =>
      runWithoutRunPhaseObserver(() =>
        nativeDialoguePorts.runNativeCard(
          { ...input, modelRef: resolveNativeModelRef(input.modelRef, input.projectPath) },
          executeTool,
        ),
      ),
    sealCardRun: nativeDialoguePorts.sealCardRun,
    cancelCardRuns: nativeDialoguePorts.cancelCardRuns,
    recordExternalTurn: nativeDialoguePorts.recordExternalTurn,
    supportsExternalModel: async (ref) => {
      const resolved = resolveModel(ref ?? { keyId: 'default', modelId: 'default' });
      if (!isCliProtocol(resolved.protocol)) return false;
      const adapter = getCliProviderAdapter(resolved.protocol);
      if (!adapter) return false;
      const { capabilities } = await qualifyCliExecution(adapter, resolved, undefined, undefined, {
        captureArtifacts: false,
      });
      return capabilities.text && capabilities.toolIsolation === 'verified';
    },
    supportsExternalModelForProject: async (ref, projectPath) => {
      if (projectPath && localPolicy.isProjectLocalOnly(projectPath)) return false;
      return nativeDialogueWithDefaults.supportsExternalModel!(ref);
    },
    resolveExternalTurnMode,
    isProjectNativeActive: (projectPath) => nativeDialoguePorts.isProjectNativeActive(projectPath),
    runNativeOneShot: (input) =>
      nativeDialoguePorts.runNativeOneShot({
        ...input,
        modelRef: resolveNativeModelRef(input.modelRef, input.projectPath),
      }),
    cancelNativeRun: nativeDialoguePorts.cancelNativeRun,
    supportsNativeModel: nativeDialoguePorts.supportsNativeModel,
    dispatchDeepCardBoard: nativeDialoguePorts.dispatchDeepCardBoard,
    consultCompletedCard: nativeDialoguePorts.consultCompletedCard,
  };

  return { nativeDialogueWithDefaults, resolveExternalTurnMode };
}
