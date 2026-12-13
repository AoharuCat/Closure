import {
  cliDiscoveryResultSchema,
  type CliBridgeConsentValue,
  type CliBridgeConsentView,
  type CliDiscoveryInput,
  type CliDiscoveryResult,
  type CliProtocol,
} from '@closure/shared-contracts';
import { bindDesktop, getDesktopNamespace } from './callDesktop';

const discoverRaw = bindDesktop(
  'models',
  'discoverCliProvider',
  'Desktop CLI discovery is unavailable',
);
const getConsentRaw = bindDesktop(
  'models',
  'getCliBridgeConsent',
  'Desktop CLI consent is unavailable',
);
const setConsentRaw = bindDesktop(
  'models',
  'setCliBridgeConsent',
  'Desktop CLI consent is unavailable',
);

export type CliDiscoveryRequestInput = CliDiscoveryInput & {
  forceRefresh?: boolean;
};

export function getCliDiscoveryBridgeRef(): object | undefined {
  const fn = getDesktopNamespace('models')?.discoverCliProvider;
  return typeof fn === 'function' ? fn : undefined;
}

export async function discoverCliProvider(
  input: CliDiscoveryRequestInput,
): Promise<CliDiscoveryResult> {
  const result = cliDiscoveryResultSchema.parse(await discoverRaw(input as CliDiscoveryInput));
  if (result.protocol !== input.protocol) throw new Error('CLI discovery provider mismatch');
  return result;
}
export async function getCliBridgeConsent(protocol: CliProtocol): Promise<CliBridgeConsentView> {
  const result = await getConsentRaw(protocol);
  if (result.protocol !== protocol) throw new Error('CLI consent provider mismatch');
  return result;
}
export async function setCliBridgeConsent(
  protocol: CliProtocol,
  value: CliBridgeConsentValue,
): Promise<CliBridgeConsentView> {
  const result = await setConsentRaw(protocol, value);
  if (result.protocol !== protocol) throw new Error('CLI consent provider mismatch');
  return result;
}
