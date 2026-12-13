import { bindDesktopOptional, getDesktopNamespace } from './callDesktop';

export interface KeyEncryptionDiagnostics {
  available: boolean;
  platform: string;
  backend: string | null;
  reason: 'ok' | 'safe-storage-unavailable' | 'weak-linux-backend' | 'unknown';
  remediationCode:
    | 'none'
    | 'linux-keyring-unlock-required'
    | 'linux-headless-session-only'
    | 'os-encryption-unavailable';
  guidance?: string;
}

type SettingsDiagnosticsBridge = NonNullable<Window['closureDesktop']>['settings'] & {
  getKeyEncryptionDiagnostics?: () => Promise<KeyEncryptionDiagnostics>;
  isKeyEncryptionAvailable?: () => Promise<boolean>;
};

export const readModelConfig = bindDesktopOptional('settings', 'loadModelConfig');
export const saveModelConfig = bindDesktopOptional('settings', 'saveModelConfig');
export const listImportedFonts = bindDesktopOptional('settings', 'listImportedFonts');
export const listSystemFonts = bindDesktopOptional('settings', 'listSystemFonts');
export const readAppVersion = bindDesktopOptional('system', 'getAppVersion');

export async function getKeyEncryptionDiagnostics(): Promise<KeyEncryptionDiagnostics | null> {
  const settings = getDesktopNamespace('settings') as SettingsDiagnosticsBridge | undefined;
  try {
    if (typeof settings?.getKeyEncryptionDiagnostics === 'function') {
      const diag = await settings.getKeyEncryptionDiagnostics();
      if (diag && typeof diag === 'object' && typeof diag.available === 'boolean') return diag;
    }
    if (typeof settings?.isKeyEncryptionAvailable === 'function') {
      const available = await settings.isKeyEncryptionAvailable();
      const platform = getDesktopNamespace('system')?.platform ?? 'unknown';
      return {
        available: Boolean(available),
        platform,
        backend: null,
        reason: available
          ? 'ok'
          : platform === 'linux'
            ? 'weak-linux-backend'
            : 'safe-storage-unavailable',
        remediationCode: available
          ? 'none'
          : platform === 'linux'
            ? 'linux-keyring-unlock-required'
            : 'os-encryption-unavailable',
      };
    }
  } catch {
    /* fall through */
  }
  return null;
}
