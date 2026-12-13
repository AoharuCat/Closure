/** Finite recovery vocabulary shared by the protocol and any Main authentication wrapper. */
export type ChatGPTPlanFailureCategory =
  | 'not-eligible'
  | 'usage-limit'
  | 'reauth-required'
  | 'plan-not-authorized'
  | 'temporarily-unavailable'
  | 'unsupported-capability'
  | 'invalid-response';

/** Pure HTTP status/provider machine-code classification; no response body or arbitrary code escapes. */
export function classifyChatGPTPlanFailure(
  status: number,
  code?: string,
): ChatGPTPlanFailureCategory {
  if (code === 'subscription_sharing_user_not_eligible') return 'not-eligible';
  if (status === 429 || code === 'subscription_sharing_usage_limit_exceeded') return 'usage-limit';
  if (status === 401) return 'reauth-required';
  if (code === 'chatpass_v2_scope_not_authorized') return 'plan-not-authorized';
  if (status === 503) return 'temporarily-unavailable';
  if (status === 400) return 'unsupported-capability';
  return 'invalid-response';
}
