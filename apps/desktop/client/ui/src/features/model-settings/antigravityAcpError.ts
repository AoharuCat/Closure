/**
 * Strict whitelist translator for Antigravity ACP discovery diagnostic codes (CR-25).
 * Only exact typed codes map to localized guidance; unknown raw errors return undefined.
 */

const AGY_ACP_DIAGNOSTIC_MAP: Readonly<Record<string, string>> = {
  'cli-auth-reference-invalid': 'settings.agyAcpDiag.authReferenceInvalid',
  'cli-acp-tool-isolation-unverified': 'settings.agyAcpDiag.toolIsolationUnverified',
  // Linux legacy non-ACP `agy` (< 1.5.3) fallback from `antigravityAdapter.ts` guides user to upgrade >= 1.5.3.
  'cli-tool-isolation-qualification-required': 'settings.agyAcpDiag.toolIsolationUnverified',
  'cli-acp-catalog-qualification-required': 'settings.agyAcpDiag.catalogQualificationRequired',
  'cli-native-launch-metadata-source-unqualified': 'settings.agyAcpDiag.launchMetadataUnqualified',
  'cli-native-auth-source-changed': 'settings.agyAcpDiag.authSourceChanged',
  'cli-native-auth-owned-changed': 'settings.agyAcpDiag.authOwnedChanged',
  'cli-native-auth-cleanup-failed': 'settings.agyAcpDiag.authCleanupFailed',
  'cli-native-launch-source-changed': 'settings.agyAcpDiag.launchSourceChanged',
  'cli-native-launch-metadata-failed': 'settings.agyAcpDiag.launchMetadataFailed',
  'cli-native-launch-deadline-exceeded': 'settings.agyAcpDiag.launchDeadlineExceeded',
  'cli-native-launch-close-timeout': 'settings.agyAcpDiag.launchCloseTimeout',
  'cli-catalog-empty': 'settings.agyAcpDiag.catalogEmpty',
  'cli-acp-catalog-source-contract-unqualified': 'settings.agyAcpDiag.catalogDiscoveryFailed',
  'cli-acp-catalog-discovery-failed': 'settings.agyAcpDiag.catalogDiscoveryFailed',
};

const AGY_ACP_UPGRADE_CODES = new Set<string>([
  'cli-acp-tool-isolation-unverified',
  'cli-tool-isolation-qualification-required',
  'cli-acp-catalog-qualification-required',
  'cli-acp-catalog-source-contract-unqualified',
]);

export type AntigravityChannelState = 'ready' | 'upgrade-needed' | 'pending-auth';

export function antigravityAcpDiagnosticMessage(
  detail: string | null | undefined,
  t: (key: string) => string,
): string | undefined {
  if (!detail) return undefined;
  const key = AGY_ACP_DIAGNOSTIC_MAP[detail.trim()];
  return key ? t(key) : undefined;
}

export function antigravityAcpCatalogNote(
  detail: string | null | undefined,
  t: (key: string) => string,
): string | undefined {
  if (detail?.trim() === 'cli-authenticated-catalog-generation-pending') {
    return t('settings.agyAcpDiag.catalogPending');
  }
  return undefined;
}

export function deriveAntigravityChannelState(
  status: string | undefined,
  detail: string | undefined,
): AntigravityChannelState {
  if (
    status === 'ready' ||
    status === 'catalog' ||
    detail === 'cli-authenticated-catalog-generation-pending'
  ) {
    return 'ready';
  }
  if (
    status === 'unsupported-version' ||
    (detail !== undefined && AGY_ACP_UPGRADE_CODES.has(detail))
  ) {
    return 'upgrade-needed';
  }
  return 'pending-auth';
}
