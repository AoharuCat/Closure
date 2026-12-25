import { useEffect, useState } from 'react';
import { getKeyEncryptionDiagnostics, type KeyEncryptionDiagnostics } from '../../api/settings';
import {
  resolveSecretVaultDiagnosticMessage,
  type SecretVaultTranslateFn,
} from '../../utils/secretVaultError';
import { AlertBanner } from '../feedback';

type Props = {
  t: SecretVaultTranslateFn;
  className?: string;
};

/**
 * Preventive warning banner shown on credential settings pages when OS secure
 * credential storage (e.g. Linux GNOME Keyring / KWallet) is unavailable and
 * Closure will refuse plaintext API key persistence.
 */
export function SecretVaultWarningBanner({ t, className }: Props) {
  const [diag, setDiag] = useState<KeyEncryptionDiagnostics | null>(null);

  useEffect(() => {
    let active = true;
    void getKeyEncryptionDiagnostics().then((result) => {
      if (active) setDiag(result);
    });
    return () => {
      active = false;
    };
  }, []);

  const notice = resolveSecretVaultDiagnosticMessage(diag, t);
  if (!notice) return null;

  return (
    <AlertBanner intent="warning" politeness="polite" className={
        className ? `secret-vault-warning-banner ${className}` : 'secret-vault-warning-banner'
      } data-testid="secret-vault-warning-banner" title={<>{notice.title}</>}>
{notice.body}
</AlertBanner>
  );
}
