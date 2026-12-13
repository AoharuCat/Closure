import type { KeyEncryptionDiagnostics } from '../api/settings';

export type SecretVaultTranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export type SecretVaultErrorI18nKey =
  | 'settings.secretVaultWeakLinuxBackendDesc'
  | 'settings.secretVaultLinuxHeadlessDesc'
  | 'settings.secretVaultUnavailableDesc';

const WEAK_LINUX_BACKEND_RE =
  /\[VAULT_WEAK_OS_BACKEND\]|\bVAULT_WEAK_OS_BACKEND\b|\bweak-linux-backend\b|\blinux-keyring-unlock-required\b/i;
const LINUX_HEADLESS_RE = /\blinux-headless-session-only\b/i;
const BASIC_TEXT_BACKEND_RE = /\bbasic_text\b/i;
const VAULT_CONTEXT_RE = /vault|keyring|libsecret|kwallet|safeStorage|encrypt|credential|secret/i;
const ENCRYPTION_UNAVAILABLE_RE =
  /\[VAULT_ENCRYPTION_UNAVAILABLE\]|\bVAULT_ENCRYPTION_UNAVAILABLE\b|\bgoogle-credential-encryption-unavailable\b|\bsafe-storage-unavailable\b|\bos-encryption-unavailable\b|\bsafeStorage\b|strictSecretVault/i;

function extractErrorText(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const rawCode = (error as unknown as { code?: unknown }).code;
    const code = typeof rawCode === 'string' && rawCode.trim() ? `[${rawCode.trim()}] ` : '';
    return `${code}${error.message}`;
  }
  if (typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown; error?: unknown };
    const parts: string[] = [];
    if (typeof record.code === 'string' && record.code.trim()) parts.push(record.code.trim());
    if (typeof record.message === 'string' && record.message.trim())
      parts.push(record.message.trim());
    if (typeof record.error === 'string' && record.error.trim()) parts.push(record.error.trim());
    else if (record.error && typeof record.error === 'object') {
      const nested = extractErrorText(record.error);
      if (nested) parts.push(nested);
    }
    return parts.join(' ');
  }
  return String(error);
}

/**
 * Returns `true` when diagnostics indicate Linux fell back to an insecure backend
 * (`basic_text` / locked or absent GNOME Keyring / KWallet / headless session).
 */
export function isWeakLinuxKeyringDiagnostic(
  diag: KeyEncryptionDiagnostics | null | undefined,
): boolean {
  if (!diag || diag.available) return false;
  return (
    diag.reason === 'weak-linux-backend' ||
    diag.remediationCode === 'linux-keyring-unlock-required' ||
    diag.remediationCode === 'linux-headless-session-only' ||
    (diag.platform === 'linux' && diag.backend === 'basic_text')
  );
}

/**
 * Returns `true` when an error originated from Linux's weak/unprotected keyring
 * (`basic_text` / `[VAULT_WEAK_OS_BACKEND]`).
 */
export function isWeakLinuxKeyringError(error: unknown): boolean {
  const text = extractErrorText(error);
  if (!text) return false;
  if (WEAK_LINUX_BACKEND_RE.test(text) || LINUX_HEADLESS_RE.test(text)) return true;
  return BASIC_TEXT_BACKEND_RE.test(text) && VAULT_CONTEXT_RE.test(text);
}

/**
 * Returns `true` when an error was raised because OS credential encryption
 * (`StrictSecretVault` / `safeStorage` / Google ADC vault) is unavailable.
 */
export function isSecretVaultError(error: unknown): boolean {
  if (isWeakLinuxKeyringError(error)) return true;
  const text = extractErrorText(error);
  if (!text) return false;
  return ENCRYPTION_UNAVAILABLE_RE.test(text);
}

/**
 * Maps a StrictSecretVault / safeStorage failure to its 10-locale i18n key,
 * or `null` when the error is unrelated to secret storage encryption.
 */
export function resolveSecretVaultErrorKey(error: unknown): SecretVaultErrorI18nKey | null {
  const text = extractErrorText(error);
  if (!text) return null;
  if (LINUX_HEADLESS_RE.test(text)) {
    return 'settings.secretVaultLinuxHeadlessDesc';
  }
  if (isWeakLinuxKeyringError(text)) {
    return 'settings.secretVaultWeakLinuxBackendDesc';
  }
  if (ENCRYPTION_UNAVAILABLE_RE.test(text)) {
    return 'settings.secretVaultUnavailableDesc';
  }
  return null;
}

/**
 * Maps a StrictSecretVault / safeStorage error into a localized, actionable
 * 10-locale message via `t(...)`, or `null` for non-vault errors.
 */
export function resolveSecretVaultErrorMessage(
  error: unknown,
  t: SecretVaultTranslateFn,
): string | null {
  const key = resolveSecretVaultErrorKey(error);
  return key ? t(key) : null;
}

/**
 * Maps `KeyEncryptionDiagnostics` into a preventive warning banner title + body
 * when OS credential encryption is unavailable, or `null` when healthy/absent.
 */
export function resolveSecretVaultDiagnosticMessage(
  diag: KeyEncryptionDiagnostics | null | undefined,
  t: SecretVaultTranslateFn,
): { title: string; body: string } | null {
  if (!diag || diag.available) return null;
  const title = t('settings.secretVaultUnavailableTitle');
  if (diag.remediationCode === 'linux-headless-session-only') {
    return { title, body: t('settings.secretVaultLinuxHeadlessDesc') };
  }
  if (isWeakLinuxKeyringDiagnostic(diag)) {
    return { title, body: t('settings.secretVaultWeakLinuxBackendDesc') };
  }
  return { title, body: t('settings.secretVaultUnavailableDesc') };
}
