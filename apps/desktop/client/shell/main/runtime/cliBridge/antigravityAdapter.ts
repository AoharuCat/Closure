import type { CliCapabilities, CliProviderAdapter, CliTurnInput } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import type { AgyBridgeProductionDeps } from '../../ipc/agyBridgeIpc';
import { prepareCliTavernTurn } from '@closure/creative-domains/runtime/tavernCompat/carrier/cliTavernL1L2Bridge';
import { createAntigravityAcpAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
import { getCliProviderAdapter, registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';

export { resolveAntigravityExecutable } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityCatalog';

function readProductionRequestTimeoutPolicy() {
  try {
    return readModelConfigFromDisk().requestTimeoutPolicy;
  } catch {
    return undefined;
  }
}

/**
 * Pure read-only resolver for project-scoped AGY ephemeral agent overlay.
 * Delegates to the SSoT CLI Tavern L1/L2 bridge (preset + overrides + inline custom prompt + AGY sanitization).
 */
export function resolveProductionEphemeralAgentOverlay(input: CliTurnInput): string | undefined {
  const cliInput: CliTurnInput = input.protocol ? input : { ...input, protocol: 'antigravity-cli' };
  return prepareCliTavernTurn(cliInput)?.ephemeralAgentSystemOverlay;
}

/**
 * Pure standard `agy` ACP adapter factory.
 * Replaces the retired legacy binary-hooked CLI transport.
 */
export function createAntigravityCliAdapter(
  deps: AgyBridgeProductionDeps,
  _qualifiedCapabilities?: CliCapabilities,
): CliProviderAdapter {
  return createAntigravityAcpAdapter({
    registry: deps.registry,
    resolveEphemeralAgentOverlay: resolveProductionEphemeralAgentOverlay,
    readRequestTimeoutPolicy: readProductionRequestTimeoutPolicy,
  });
}

export function installAntigravityCliAdapter(deps: AgyBridgeProductionDeps): void {
  if (!getCliProviderAdapter('antigravity-cli')) {
    registerCliProviderAdapter(
      createAntigravityAcpAdapter({
        registry: deps.registry,
        resolveEphemeralAgentOverlay: resolveProductionEphemeralAgentOverlay,
        readRequestTimeoutPolicy: readProductionRequestTimeoutPolicy,
      }),
    );
  }
}
