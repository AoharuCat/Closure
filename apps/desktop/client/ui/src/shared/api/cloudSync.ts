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
  hasDesktopMethod,
  subscribeDesktopEvent,
  toDesktopErrorMessage,
} from './callDesktop';

function fallbackError(err: unknown, unavailable: boolean) {
  return {
    ok: false as const,
    errorCode: unavailable ? ('not-configured' as const) : ('unknown' as const),
    errorMessage: unavailable ? 'cloud sync bridge unavailable' : toDesktopErrorMessage(err),
  };
}

export function isCloudSyncSettingsBridgeAvailable(): boolean {
  return hasDesktopMethod('settings', 'cloudSyncRead');
}

export function isCloudSyncProjectBridgeAvailable(): boolean {
  return hasDesktopMethod('project', 'cloudSyncRead');
}

export async function readCloudSyncSettings(
  request: CloudSyncSettingsReadRequest,
): Promise<CloudSyncSettingsReadResult> {
  return callDesktopFallback('settings', 'cloudSyncRead', fallbackError, request);
}

export async function runCloudSyncSettingsCommand(
  command: CloudSyncSettingsCommand,
): Promise<CloudSyncSettingsCommandResult> {
  return callDesktopFallback('settings', 'cloudSyncCommand', fallbackError, command);
}

export async function readProjectCloudSync(
  request: ProjectCloudSyncReadRequest,
): Promise<ProjectCloudSyncReadResult> {
  return callDesktopFallback('project', 'cloudSyncRead', fallbackError, request);
}

export async function runProjectCloudSyncCommand(
  command: ProjectCloudSyncCommand,
): Promise<ProjectCloudSyncCommandResult> {
  return callDesktopFallback('project', 'cloudSyncCommand', fallbackError, command);
}

export async function resolveProjectCloudSyncConflict(
  request: ProjectCloudSyncResolveConflictRequest,
): Promise<ProjectCloudSyncResolveConflictResult> {
  return callDesktopFallback('project', 'cloudSyncResolveConflict', fallbackError, request);
}

export function subscribeCloudSyncEvents(
  listener: (event: CloudSyncPushEvent) => void,
): () => void {
  return subscribeDesktopEvent('settings', 'onCloudSyncEvent', listener);
}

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
