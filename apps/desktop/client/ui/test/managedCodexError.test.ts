import { describe, expect, it } from 'vitest';
import { managedCodexErrorMessage } from '../src/shared/model/managedCodexError';
import { translate } from '../src/shared/i18n/useI18n';

describe('managed Codex error presentation', () => {
  it.each([
    ['codex-dedicated-login-required', 'codexLogin.required'],
    ['codex-dedicated-source-retired', 'codexLogin.sourceRetired'],
    ['codex-dedicated-reference-invalid', 'codexLogin.connectionInvalid'],
    ['codex-dedicated-credential-invalid', 'codexLogin.connectionInvalid'],
    ['codex-dedicated-storage-unavailable', 'cliManagedSecureStorageUnavailable'],
    ['codex-dedicated-stale-selection', 'cliManagedSourceChanged'],
    ['codex-dedicated-write-unconfirmed', 'cliManagedRefreshUncertain'],
    ['codex-managed-auth-dedicated-current-missing', 'cliManagedRefreshUncertain'],
    ['codex-login-policy-disabled', 'codexLogin.failures.policy-disabled'],
    ['codex-login-publication-uncertain', 'codexLogin.publicationUncertain'],
    ['codex-login-publication-unavailable', 'codexLogin.publicationUnavailable'],
    ['codex-dedicated-publication-invalid', 'codexLogin.publicationRecoveryRequired'],
    ['codex-dedicated-publication-recovery-unavailable', 'codexLogin.publicationRecoveryRequired'],
    ['codex-dedicated-publication-uncertain', 'codexLogin.publicationRecoveryRequired'],
    ['codex-dedicated-publication-limit', 'codexLogin.publicationRecoveryRequired'],
  ])('localizes dedicated login recovery %s', (error, key) => {
    for (const language of ['en-US', 'zh-CN']) {
      const value = managedCodexErrorMessage(`Error: ${error}: synthetic-private-detail`, (name) =>
        translate(language, name),
      );
      expect(value).toBe(translate(language, `settings.${key}`));
      expect(value).not.toBe(`settings.${key}`);
      expect(value).not.toContain('synthetic-private-detail');
    }
  });
  it.each([
    ['encryption-unavailable', 'cliManagedSecureStorageUnavailable'],
    ['store-marker-invalid', 'cliManagedStorageInvalid'],
    ['account-changed', 'cliManagedSourceChanged'],
    ['store-commit-uncertain', 'cliManagedRefreshUncertain'],
    ['issuer-transport-failed', 'cliManagedIssuerFailed'],
    ['document-invalid', 'cliManagedDocumentInvalid'],
    ['deadline-exceeded', 'cliManagedRequestEnded'],
    ['future-compatible-reason', 'cliManagedConnectionUnavailable'],
  ])('localizes %s without exposing raw detail', (reason, key) => {
    const message = `Error invoking agent: Error: codex-managed-auth-${reason}: synthetic-private-detail`;
    for (const locale of ['en-US', 'zh-CN']) {
      const value = managedCodexErrorMessage(message, (name) => translate(locale, name));
      expect(value).toBe(translate(locale, `settings.${key}`));
      expect(value).not.toBe(`settings.${key}`);
      expect(value).not.toContain('synthetic-private-detail');
      expect(value).not.toContain('codex-managed-auth-');
    }
  });

  it('leaves unrelated errors and absent messages to their existing presentation', () => {
    for (const value of [
      undefined,
      null,
      '',
      'HTTP401 fixture',
      'codex-authentication-source-changed',
    ]) {
      expect(managedCodexErrorMessage(value, (key) => key)).toBeUndefined();
    }
  });
});
