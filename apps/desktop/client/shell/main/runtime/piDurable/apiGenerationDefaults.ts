import {
  isCliProtocol,
  type PiNativeApiDefaults,
  type ResolvedModel,
} from '@closure/shared-contracts';

/** Internal API tuning never becomes an unsupported explicit CLI control. */
export function apiDefaultsForProtocol(
  protocol: ResolvedModel['protocol'],
  defaults?: PiNativeApiDefaults,
): PiNativeApiDefaults {
  return isCliProtocol(protocol) || protocol === 'openai-chatgpt' ? {} : (defaults ?? {});
}
