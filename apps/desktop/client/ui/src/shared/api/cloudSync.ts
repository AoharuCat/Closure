import type {
  CloudSyncPushEvent,
  CloudSyncSettingsCommand,
  CloudSyncSettingsCommandResult,
  CloudSyncSettingsReadRequest,
  CloudSyncSettingsReadResult,
  ProjectCloudSyncCommand,
  ProjectCloudSyncCommandResult,
  ProjectCloudSyncReadRequest,
  ProjectCloudSyncReadResult,
  ProjectCloudSyncResolveConflictRequest,
  ProjectCloudSyncResolveConflictResult,
} from '@closure/shared-contracts';
import {
  callDesktopFallback,
  callDesktopOptional,
  hasDesktopMethod,
  subscribeDesktopEvent,
  toDesktopErrorMessage,
} from './callDesktop';

const fallbackError = (err: unknown, unavailable: boolean) => ({
  ok: false as const,
  errorCode: unavailable ? ('not-configured' as const) : ('unknown' as const),
  errorMessage: unavailable ? 'cloud sync bridge unavailable' : toDesktopErrorMessage(err),
});

export const isCloudSyncSettingsBridgeAvailable = (): boolean =>
  hasDesktopMethod('settings', 'cloudSyncRead');
export const isCloudSyncProjectBridgeAvailable = (): boolean =>
  hasDesktopMethod('project', 'cloudSyncRead');

export const readCloudSyncSettings = (
  request: CloudSyncSettingsReadRequest,
): Promise<CloudSyncSettingsReadResult> =>
  callDesktopFallback('settings', 'cloudSyncRead', fallbackError, request);

export const runCloudSyncSettingsCommand = (
  command: CloudSyncSettingsCommand,
): Promise<CloudSyncSettingsCommandResult> =>
  callDesktopFallback('settings', 'cloudSyncCommand', fallbackError, command);

export const readProjectCloudSync = (
  request: ProjectCloudSyncReadRequest,
): Promise<ProjectCloudSyncReadResult> =>
  callDesktopFallback('project', 'cloudSyncRead', fallbackError, request);

export const runProjectCloudSyncCommand = (
  command: ProjectCloudSyncCommand,
): Promise<ProjectCloudSyncCommandResult> =>
  callDesktopFallback('project', 'cloudSyncCommand', fallbackError, command);

export const resolveProjectCloudSyncConflict = (
  request: ProjectCloudSyncResolveConflictRequest,
): Promise<ProjectCloudSyncResolveConflictResult> =>
  callDesktopFallback('project', 'cloudSyncResolveConflict', fallbackError, request);

export const subscribeCloudSyncEvents = (
  listener: (event: CloudSyncPushEvent) => void,
): (() => void) => subscribeDesktopEvent('settings', 'onCloudSyncEvent', listener);

export function formatCloudSyncBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatCloudSyncTime(iso: string | undefined, locale: string): string {
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    return new Date(parsed).toLocaleString(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function createCloudSyncActionId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function openCloudSyncExternalUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed.startsWith('https://github.com/')) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' || u.origin !== 'https://github.com' || u.username || u.password) {
      return false;
    }
    if (!hasDesktopMethod('system', 'openExternal')) return false;
    callDesktopOptional('system', 'openExternal', u.toString());
    return true;
  } catch {
    return false;
  }
}
