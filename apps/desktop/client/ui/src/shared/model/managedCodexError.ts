import { codexLoginFailureSchema } from '@closure/shared-contracts';

const groups: readonly (readonly [string, readonly string[]])[] = [
  [
    'settings.cliManagedSecureStorageUnavailable',
    ['encryption-unavailable', 'store-encryption-failed', 'store-decryption-failed'],
  ],
  [
    'settings.cliManagedStorageInvalid',
    [
      'store-path-invalid',
      'store-ownership-changed',
      'store-marker-invalid',
      'store-inventory-invalid',
      'store-record-invalid',
      'store-key-invalid',
    ],
  ],
  [
    'settings.cliManagedSourceChanged',
    ['source-changed', 'store-source-changed', 'account-changed'],
  ],
  [
    'settings.cliManagedRefreshUncertain',
    [
      'rotation-uncertain',
      'store-commit-uncertain',
      'store-readback-failed',
      'write-unconfirmed',
      'dedicated-current-missing',
    ],
  ],
  [
    'settings.cliManagedIssuerFailed',
    [
      'issuer-rejected',
      'issuer-transport-failed',
      'issuer-cancelled',
      'issuer-response-limit',
      'issuer-response-invalid',
    ],
  ],
  ['settings.cliManagedDocumentInvalid', ['document-invalid']],
  [
    'settings.cliManagedRequestEnded',
    [
      'deadline-exceeded',
      'no-live-waiter',
      'lease-closed',
      'query-closed',
      'lease-consumed',
      'service-closed',
    ],
  ],
];

/** Translate only the main process's typed family; never append its raw detail. */
export function managedCodexErrorMessage(
  message: string | null | undefined,
  t: (key: string) => string,
): string | undefined {
  const dedicated = message?.match(/\bcodex-dedicated-([a-z0-9-]+)\b/)?.[1];
  if (dedicated) {
    if (dedicated.startsWith('publication-'))
      return t('settings.codexLogin.publicationRecoveryRequired');
    if (dedicated === 'login-required') return t('settings.codexLogin.required');
    if (dedicated === 'storage-unavailable')
      return t('settings.cliManagedSecureStorageUnavailable');
    if (dedicated === 'source-retired') return t('settings.codexLogin.sourceRetired');
    if (dedicated === 'source-changed' || dedicated === 'stale-selection')
      return t('settings.cliManagedSourceChanged');
    if (dedicated === 'write-unconfirmed') return t('settings.cliManagedRefreshUncertain');
    return t('settings.codexLogin.connectionInvalid');
  }
  const login = message?.match(/\bcodex-login-([a-z0-9-]+)\b/)?.[1];
  if (login) {
    if (login === 'publication-uncertain') return t('settings.codexLogin.publicationUncertain');
    if (login === 'publication-unavailable') return t('settings.codexLogin.publicationUnavailable');
    const parsed = codexLoginFailureSchema.safeParse(login);
    return t(
      `settings.codexLogin.failures.${parsed.success ? parsed.data : 'official-login-failed'}`,
    );
  }
  const reason = message?.match(/\bcodex-managed-auth-([a-z0-9-]+)\b/)?.[1];
  if (!reason) return undefined;
  return t(
    groups.find(([, reasons]) => reasons.includes(reason))?.[0] ??
      'settings.cliManagedConnectionUnavailable',
  );
}
