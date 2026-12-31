import type { DialogueHostAllPorts } from '../types/publicContracts';
import type { CorePortKeys } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/ports/corePortKeys';
import type { DomainPortsDeps } from './domainPortsDeps';
import { createOperationRootPorts } from './operationRootPorts';
import { createOperationOneShotPorts } from './operationOneShotPorts';
import { createSessionHistoryAndCompactionPorts } from './sessionHistoryAndCompactionPorts';
import { createRunNativeTurnPort } from './nativeTurnExecuteAndSettle';
import { createRunNativeChildPort } from './nativeChildExecuteAndSeal';
import { createRunNativeOneShotPort } from './nativeOneShotSettle';
import { createNativeCardAndCancelPorts } from './nativeCardAndCancelPorts';
import { createExternalTurnAndProbesPorts } from './externalTurnAndProbesPorts';

export function createHostCorePorts(
  deps: DomainPortsDeps,
): Pick<DialogueHostAllPorts, CorePortKeys> {
  return {
    ...createOperationRootPorts(deps),
    ...createOperationOneShotPorts(deps),
    ...createSessionHistoryAndCompactionPorts(deps),
    ...createRunNativeTurnPort(deps),
    ...createRunNativeChildPort(deps),
    ...createRunNativeOneShotPort(deps),
    ...createNativeCardAndCancelPorts(deps),
    ...createExternalTurnAndProbesPorts(deps),
  };
}
