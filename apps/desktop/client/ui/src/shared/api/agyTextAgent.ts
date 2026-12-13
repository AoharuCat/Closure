import type {
  AgyTextAgentDisableResult,
  AgyTextAgentEnableResult,
  AgyTextAgentStatusView,
} from '@closure/shared-contracts';
import { callDesktopFallback } from './callDesktop';

export const fetchAgyTextAgentStatus = (): Promise<AgyTextAgentStatusView | null> =>
  callDesktopFallback('models', 'agyTextAgentStatus', null);
export const enableAgyTextAgent = (): Promise<AgyTextAgentEnableResult | null> =>
  callDesktopFallback('models', 'agyTextAgentEnable', null);
export const disableAgyTextAgent = (): Promise<AgyTextAgentDisableResult | null> =>
  callDesktopFallback('models', 'agyTextAgentDisable', null);
