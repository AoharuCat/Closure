import { useEffect, useState } from 'react';
import { MessageBar, MessageBarBody, MessageBarTitle } from '../fluent';
import { getKeyEncryptionDiagnostics, type KeyEncryptionDiagnostics } from '../../api/settings';
import {
  resolveSecretVaultDiagnosticMessage,
  type SecretVaultTranslateFn,
} from '../../utils/secretVaultError';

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
    <MessageBar
      intent="warning"
      layout="multiline"
      politeness="polite"
      className={
        className ? `secret-vault-warning-banner ${className}` : 'secret-vault-warning-banner'
      }
      data-testid="secret-vault-warning-banner"
    >
      <MessageBarBody>
        <MessageBarTitle>{notice.title}</MessageBarTitle> {notice.body}
      </MessageBarBody>
    </MessageBar>
  );
}
