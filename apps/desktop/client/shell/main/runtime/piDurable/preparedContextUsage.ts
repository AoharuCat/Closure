import type { Message } from '@earendil-works/pi-ai';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';

export interface PreparedContextUsage {
  readonly usedTokens: number;
  readonly windowTokens: number | null;
  readonly redlinePercent: number;
  readonly provenance: 'native-prepared-estimate';
  readonly compactionEnabled?: boolean;
}

/** Estimates this request only. Old usage blocks, including partial usage, cannot calibrate it. */
export function estimatePreparedContextUsage(input: {
  readonly messages: readonly Message[];
  readonly verifiedWindowTokens?: number;
  readonly compaction?: { readonly enabled: boolean; readonly reserveTokens: number };
}): PreparedContextUsage {
  const windowTokens =
    Number.isSafeInteger(input.verifiedWindowTokens) && (input.verifiedWindowTokens ?? 0) > 0
      ? input.verifiedWindowTokens!
      : null;
  const policy = input.compaction;
  const hasThreshold =
    windowTokens !== null &&
    policy?.enabled === true &&
    Number.isSafeInteger(policy.reserveTokens) &&
    policy.reserveTokens >= 0 &&
    policy.reserveTokens < windowTokens;
  return {
    usedTokens: input.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0),
    windowTokens,
    redlinePercent: hasThreshold
      ? (100 * (windowTokens - policy.reserveTokens)) / windowTokens
      : 100,
    provenance: 'native-prepared-estimate',
    ...(policy === undefined ? {} : { compactionEnabled: policy.enabled }),
  };
}
