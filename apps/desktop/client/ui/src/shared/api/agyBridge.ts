import type {
  AgyBridgeConsentResult,
  AgyBridgeConsentValue,
  AgyBridgeRevokeResult,
  AgyBridgeStatusView,
} from '@closure/shared-contracts';
import { callDesktopFallback } from './callDesktop';

export const fetchAgyBridgeStatus = (): Promise<AgyBridgeStatusView | null> =>
  callDesktopFallback('models', 'agyBridgeStatus', null);
export const setAgyBridgeConsent = (
  consent: AgyBridgeConsentValue,
): Promise<AgyBridgeConsentResult | null> =>
  callDesktopFallback('models', 'agyBridgeSetConsent', null, { consent });
export const revokeAgyBridge = (): Promise<AgyBridgeRevokeResult | null> =>
  callDesktopFallback('models', 'agyBridgeRevoke', null);
