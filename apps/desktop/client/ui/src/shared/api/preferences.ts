import type { UserPreferencesConfig } from '@closure/shared-contracts';
import { bindDesktop, callDesktopOptional, hasDesktopMethod } from './callDesktop';

export const canLoadPreferences = (): boolean =>
  hasDesktopMethod('settings', 'loadUserPreferences');
export const loadPreferences: () => Promise<UserPreferencesConfig> = bindDesktop(
  'settings',
  'loadUserPreferences',
  'preferences-unavailable',
);
export const savePreferences: (config: UserPreferencesConfig) => Promise<void> = bindDesktop(
  'settings',
  'saveUserPreferences',
  'preferences-unavailable',
);
export function saveUserPreferencesSnapshot(config: UserPreferencesConfig): void {
  callDesktopOptional('settings', 'saveUserPreferences', config)?.catch(() => {});
}
