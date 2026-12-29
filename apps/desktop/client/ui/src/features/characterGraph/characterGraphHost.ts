import type {
  CharacterGraphElectronAPI,
  GraphCharacterAdmissionCommand,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type { GraphReconcileResult } from '@closure/shared-contracts/contracts/character-graph';
import { characterGraphRead } from '../../shared/api/characterGraph';
import { registerProjectReset } from '../../shared/store/resetRegistry';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { stripElectronIpcInvokePrefix } from '../../shared/utils/projectEditErrorDisplay';
import { createGraphCommandController } from './domain/commands';
import type { GraphCommandController, GraphProducerPort, GraphWritePort } from './domain/types';
import type { GraphNavigationPort } from './uiTypes';
import { characterGraphNavigationRoute } from './characterGraphNavigation';

export interface CharacterAdmission {
  request: GraphCharacterAdmissionCommand;
  status: 'pending' | GraphReconcileResult['status'];
  message?: string;
}

function createHost(projectId: string, projectPath: string, api: CharacterGraphElectronAPI) {
  let controller: GraphCommandController | undefined;
  let admission: CharacterAdmission | undefined;
  const listeners = new Set<() => void>();
  const publish = (value: CharacterAdmission | undefined) => {
    admission = value;
    for (const listener of listeners) listener();
  };
  const writes: GraphWritePort = {
    inspect: (request) => api.inspectCharacterGraphMutation(request),
    apply: (request) => api.applyCharacterGraphMutation(request),
    reconcile: (request) => api.reconcileCharacterGraphMutation(request),
    undo: (request) => api.undoCharacterGraphMutation(request),
    saveLayout: (request) => api.saveCharacterGraphLayout(request),
    reconcileLayout: (request) => api.reconcileCharacterGraphLayout(request),
  };
  const read = <T>(signal: AbortSignal, call: (requestId: string) => Promise<T>): Promise<T> => {
    const requestId = crypto.randomUUID();
    return characterGraphRead(api, { projectId, requestId }, signal, () => call(requestId));
  };
  const settleAdmission = async (request: GraphCharacterAdmissionCommand, reconcile = false) => {
    if (admission?.status === 'pending') return;
    publish({ request, status: 'pending' });
    try {
      const result = await (reconcile
        ? api.reconcileCharacterGraphCharacterAdmission({
            projectId,
            operationId: request.operationId,
          })
        : api.admitCharacterGraphCharacters(request));
      publish({
        request,
        status: result.status,
        ...('message' in result ? { message: result.message } : {}),
      });
    } catch (error) {
      // Transport failure cannot establish whether the native operation applied.
      publish({
        request,
        status: 'unknown',
        message: stripElectronIpcInvokePrefix(
          error instanceof Error ? error.message : String(error),
        ),
      });
    }
  };
  return {
    projectId,
    projectPath,
    api,
    read,
    async commands(signal: AbortSignal) {
      if (controller) return controller;
      const recovery = await read(signal, (requestId) =>
        api.readCharacterGraphRecovery({ projectId, requestId }),
      );
      signal.throwIfAborted();
      if (!controller) {
        const next = createGraphCommandController(writes);
        next.hydrateRecovery(recovery);
        controller = next;
      }
      return controller;
    },
    producer(scopeSignal: AbortSignal): GraphProducerPort {
      return {
        query: (request, options) =>
          read(AbortSignal.any([scopeSignal, options.signal]), async (requestId) => {
            const result = await api.queryCharacterGraph({ ...request, requestId });
            if (result.requestId !== requestId)
              throw new Error('character-graph:read-correlation-mismatch');
            // Panel IDs are local to a remount. Only this correlation token is mapped;
            // native qualification, context and navigation handles pass through unchanged.
            return { ...result, requestId: request.requestId };
          }),
      };
    },
    navigation: {
      openEvidence: async (context, evidence, options) => {
        const route = characterGraphNavigationRoute(projectId, projectPath);
        const result = await read(options.signal, (requestId) =>
          api.openCharacterGraphEvidence({ requestId, context, evidence }),
        );
        return route(result, { kind: 'chapter', evidence }, options.signal);
      },
      openCharacter: async (context, assetCardId, options) => {
        const route = characterGraphNavigationRoute(projectId, projectPath);
        const result = await read(options.signal, (requestId) =>
          api.openCharacterGraphCharacter({ requestId, context, assetCardId }),
        );
        const status = route(result, { kind: 'character', assetCardId }, options.signal);
        return status === 'stale' ? 'unavailable' : status;
      },
    } satisfies GraphNavigationPort,
    getAdmission: () => admission,
    subscribeAdmission(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    admit: (request: GraphCharacterAdmissionCommand) => settleAdmission(request),
    reconcileAdmission: () =>
      admission ? settleAdmission(admission.request, true) : Promise.resolve(),
    retryAdmission: () =>
      admission?.status === 'not-found' ? settleAdmission(admission.request) : Promise.resolve(),
    forgetAppliedAdmission() {
      if (admission?.status === 'applied') publish(undefined);
    },
  };
}

export type CharacterGraphHost = ReturnType<typeof createHost>;
let currentHost: CharacterGraphHost | undefined;
registerProjectReset(() => {
  currentHost = undefined;
});

/** Only the existing controller and unresolved UI locator survive route remounts. Native remains durable authority. */
export function characterGraphHost(
  projectId: string,
  projectPath: string,
  api: CharacterGraphElectronAPI,
): CharacterGraphHost {
  if (
    !currentHost ||
    currentHost.projectId !== projectId ||
    !sameProjectPath(currentHost.projectPath, projectPath) ||
    currentHost.api !== api
  ) {
    currentHost = createHost(projectId, projectPath, api);
  }
  return currentHost;
}
