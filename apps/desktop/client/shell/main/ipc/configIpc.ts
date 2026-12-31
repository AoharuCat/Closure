import { app } from 'electron';
import { setDefaultChapterChainPostWriteMode } from '@closure/desktop-agent';
import {
  clampInterfaceScale,
  googleCredentialSelectionSchema,
  type ModelConfig,
  type UserPreferencesConfig,
} from '@closure/shared-contracts';
import { applyApplicationMenu } from '../appMenu';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import {
  getApiKeyEncryptionDiagnostics,
  isApiKeyEncryptionAvailable,
} from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfig } from '@closure/shell-core/config/modelConfigReaders';
import { saveModelConfigFromIpc } from '../config/modelConfigSaveService';
import { triggerCraftKbLocaleReindex } from '../config/modelConfigWriters';
import {
  applyTaskPreset,
  deleteTaskPreset,
  listTaskPresets,
  saveTaskPreset,
  setTaskPresetLocal,
} from '@closure/shell-core/config/taskModelPresets';
import {
  notifyUserPreferencesChanged,
  readUserPreferences,
  writeUserPreferences,
} from '../config/userPreferencesStore';
import {
  clearWallpaper,
  getWallpaperDir,
  importFonts,
  importWallpaper,
  listImportedFonts,
} from '../config/wallpaperAndFonts';
import { allowReadableStaticRoot } from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import { showOpenDialogForEvent } from '../platform/macosDialog';
import { listSystemFonts } from '@closure/shell-core/platform/systemFonts';
import { notifyAgyAcpQuotaPolicyChanged } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQuotaPolicy';
import { createDomainActionRegistrar } from '../security/domainAction';
import {
  applyNativeThemeSource,
  applyWindowMaterialFromPrefs,
  resolveNativeThemeSource,
  resolveOpaqueBackgroundForPrefs,
  resolveWindowFromSender,
} from '../windowMaterialRuntime';
import {
  expandLinuxCaseInsensitiveFilters,
  resolveLinuxGcloudDefaultPath,
} from '@closure/shell-core/ipc/linuxDialogFilters';
import { registerTaskPresetLocalIpc } from './taskPresetLocalIpc';

export function registerConfigIpc() {
  // Authorize userData/wallpaper as readable-only static root (importWallpaper/clearWallpaper own writes).
  allowReadableStaticRoot(getWallpaperDir());
  const reg = createDomainActionRegistrar({ frame: 'main', auth: 'frame-only' });

  reg.action({
    channel: 'config:select-google-credential',
    handler: async (ctx, input: unknown) => {
      const selection = googleCredentialSelectionSchema.parse(input);
      const defaultPath = resolveLinuxGcloudDefaultPath();
      const picked = await showOpenDialogForEvent(ctx.event, {
        ...(defaultPath ? { defaultPath } : {}),
        properties: ['openFile'],
        filters: expandLinuxCaseInsensitiveFilters([
          { name: 'Official authorized_user ADC JSON', extensions: ['json'] },
        ]),
      });
      if (picked.canceled || !picked.filePaths[0]) return null;
      const { importSelectedGoogleCredential } = await import(
        '@closure/pi-runtime-host/runtime/piDurable/googleCredentials'
      );
      return importSelectedGoogleCredential(picked.filePaths[0], selection);
    },
  });
  reg.action({
    channel: 'config:load-model',
    syncPrecheck: true,
    handler: () => readModelConfig({ redactSecrets: true }),
  });
  reg.action({
    channel: 'config:save-model',
    handler: (_ctx, config: ModelConfig) => saveModelConfigFromIpc(config),
  });
  reg.action({
    channel: 'config:is-key-encryption-available',
    syncPrecheck: true,
    handler: () => isApiKeyEncryptionAvailable(),
  });
  reg.action({
    channel: 'config:get-key-encryption-diagnostics',
    syncPrecheck: true,
    handler: () => getApiKeyEncryptionDiagnostics(),
  });
  reg.action({
    channel: 'taskPresets:list',
    syncPrecheck: true,
    handler: () => listTaskPresets(),
  });
  reg.action({
    channel: 'taskPresets:save',
    syncPrecheck: true,
    handler: (_ctx, input: { name: string; local?: boolean }) => saveTaskPreset(input),
  });
  reg.action({
    channel: 'taskPresets:apply',
    syncPrecheck: true,
    handler: (_ctx, input: { name: string }) => applyTaskPreset(input),
  });
  reg.action({
    channel: 'taskPresets:delete',
    syncPrecheck: true,
    handler: (_ctx, input: { name: string }) => deleteTaskPreset(input),
  });
  registerTaskPresetLocalIpc(setTaskPresetLocal);
  reg.action({
    channel: 'config:load-user-preferences',
    syncPrecheck: true,
    handler: () => readUserPreferences(),
  });
  reg.action({
    channel: 'config:save-user-preferences',
    syncPrecheck: true,
    handler: (ctx, config: UserPreferencesConfig) => {
      const previousPrefs = readUserPreferences();
      const previousLocale = previousPrefs.locale;
      writeUserPreferences(config);
      if (Number.isFinite(config.interfaceScale)) {
        const sender = ctx.event.sender as unknown as
          | { setZoomFactor?: (factor: number) => void }
          | undefined;
        sender?.setZoomFactor?.(clampInterfaceScale(config.interfaceScale));
      }
      const savedPrefs = readUserPreferences();
      if (config.theme !== undefined || Object.hasOwn(config, 'customTheme')) {
        applyNativeThemeSource(savedPrefs.theme, savedPrefs.customTheme);
      }
      const themeSourceChanged =
        resolveNativeThemeSource(previousPrefs.theme, previousPrefs.customTheme) !==
        resolveNativeThemeSource(savedPrefs.theme, savedPrefs.customTheme);
      const opaqueBackgroundChanged =
        resolveOpaqueBackgroundForPrefs(previousPrefs) !==
        resolveOpaqueBackgroundForPrefs(savedPrefs);
      const wallpaperChanged =
        Object.hasOwn(config, 'wallpaperUrl') ||
        Boolean(previousPrefs.wallpaperUrl) !== Boolean(savedPrefs.wallpaperUrl);
      if (
        config.windowMaterial !== undefined ||
        config.transparencyEffects !== undefined ||
        wallpaperChanged ||
        themeSourceChanged ||
        opaqueBackgroundChanged
      ) {
        const win = resolveWindowFromSender(
          (ctx.event as { sender?: unknown } | undefined)?.sender,
        );
        if (win) applyWindowMaterialFromPrefs(win, savedPrefs);
      }
      const nextLocale = savedPrefs.locale;
      if (nextLocale !== previousLocale) {
        try {
          if (app) {
            applyApplicationMenu({ locale: nextLocale, isDev: !isPackagedRuntime(app) });
          }
        } catch (err) {
          getLogger().warn(
            { err: err instanceof Error ? err.message : String(err), nextLocale },
            'application menu hot-refresh skipped after locale change (non-fatal)',
          );
        }
        void triggerCraftKbLocaleReindex(nextLocale);
      }
      const agyQuotaPolicyChanged =
        savedPrefs.agyAcpQuotaSaver !== previousPrefs.agyAcpQuotaSaver ||
        savedPrefs.agyAcpConservativeConcurrency !== previousPrefs.agyAcpConservativeConcurrency;
      if (agyQuotaPolicyChanged) {
        notifyAgyAcpQuotaPolicyChanged();
      }
      const postWriteModeChanged =
        savedPrefs.defaultPostWriteMode !== previousPrefs.defaultPostWriteMode;
      if (postWriteModeChanged) {
        setDefaultChapterChainPostWriteMode(savedPrefs.defaultPostWriteMode ?? 'full_5axis');
      }
      if (
        nextLocale !== previousLocale ||
        savedPrefs.showTrayIcon !== previousPrefs.showTrayIcon ||
        savedPrefs.closeBehavior !== previousPrefs.closeBehavior ||
        agyQuotaPolicyChanged ||
        postWriteModeChanged
      ) {
        notifyUserPreferencesChanged(savedPrefs, previousPrefs);
      }
    },
  });
  reg.action({
    channel: 'config:list-imported-fonts',
    syncPrecheck: true,
    handler: () => listImportedFonts(),
  });
  reg.action({
    channel: 'config:list-system-fonts',
    syncPrecheck: true,
    handler: () => listSystemFonts(),
  });
  reg.action({
    channel: 'config:import-fonts',
    handler: (ctx) => importFonts(ctx.event),
  });
  reg.action({
    channel: 'config:import-wallpaper',
    handler: async (ctx) => {
      const imported = await importWallpaper(ctx.event);
      if (imported) {
        const win = resolveWindowFromSender(
          (ctx.event as { sender?: unknown } | undefined)?.sender,
        );
        if (win) {
          applyWindowMaterialFromPrefs(win, {
            ...readUserPreferences(),
            wallpaperUrl: imported.url,
          });
        }
      }
      return imported;
    },
  });
  reg.action({
    channel: 'config:clear-wallpaper',
    handler: (ctx) => {
      clearWallpaper();
      const win = resolveWindowFromSender((ctx.event as { sender?: unknown } | undefined)?.sender);
      if (win) {
        applyWindowMaterialFromPrefs(win, { ...readUserPreferences(), wallpaperUrl: undefined });
      }
    },
  });
}
