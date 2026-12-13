/**
 * Pure zero-dependency session track scope constants & Fail-Closed coercion helpers.
 * Safe for Electron renderer (`browser-index.ts` / `renderer.ts`) without pulling Zod runtime.
 */

export const SESSION_TRACK_SCOPES = ['public', 'adult'] as const;
export type SessionTrackScope = (typeof SESSION_TRACK_SCOPES)[number];

/**
 * Returns the authoritative allowed session track scopes for a project's `bookDistributionProfile`.
 * - Showcase sandbox, `public_serialized`, or missing/unknown profile => `['public']` (Fail-Closed).
 * - `adult_native_r18` => `['adult']`.
 * - `dual_track_hybrid` => `['public', 'adult']`.
 */
export function resolveAllowedSessionTrackScopes(
  bookDistributionProfile: string | null | undefined,
  isShowcaseSandbox?: boolean,
): readonly SessionTrackScope[] {
  if (isShowcaseSandbox === true) return ['public'];
  const profile = typeof bookDistributionProfile === 'string' ? bookDistributionProfile.trim() : '';
  if (profile === 'adult_native_r18') return ['adult'];
  if (profile === 'dual_track_hybrid') return ['public', 'adult'];
  return ['public'];
}

/**
 * Fail-Closed coercion of a requested session track scope against the project's allowed scopes.
 * For `dual_track_hybrid`, defaults to `'public'` whenever `requested` is omitted or invalid,
 * and returns `'adult'` ONLY when explicitly requested as `'adult'`.
 */
export function coerceAuthoritativeSessionTrackScope(
  requested: SessionTrackScope | string | null | undefined,
  bookDistributionProfile: string | null | undefined,
  isShowcaseSandbox?: boolean,
): SessionTrackScope {
  const allowed = resolveAllowedSessionTrackScopes(bookDistributionProfile, isShowcaseSandbox);
  if (allowed.length === 1) return allowed[0]!;
  const normalized = typeof requested === 'string' ? requested.trim() : '';
  return normalized === 'adult' ? 'adult' : 'public';
}
