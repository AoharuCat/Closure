import {
  clampUsageRetentionDays,
  type UsageClearResult,
  type UsageOverview,
} from '@closure/shared-contracts';
import { callDesktopFallback, callDesktopOptional, getDesktopNamespace } from './callDesktop';

type UsageRetentionSavedListener = (days: number) => void;
const usageRetentionSavedListeners = new Set<UsageRetentionSavedListener>();

export function onUsageRetentionDaysSaved(listener: UsageRetentionSavedListener): () => void {
  usageRetentionSavedListeners.add(listener);
  return () => {
    usageRetentionSavedListeners.delete(listener);
  };
}

function notifyUsageRetentionDaysSaved(days: number): void {
  for (const listener of usageRetentionSavedListeners) {
    try {
      listener(days);
    } catch {
      /* isolate in-memory subscribers */
    }
  }
}

const RETENTION_SAVE_TIMEOUT_MS = 5_000;
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

let prefsWriteChain: Promise<unknown> = Promise.resolve();
function enqueuePrefsWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = prefsWriteChain.then(task, task);
  prefsWriteChain = next.catch(() => undefined);
  return next;
}

export const fetchUsageOverview = (): Promise<UsageOverview | null> =>
  callDesktopFallback('models', 'usageOverview', null);

export const clearUsage = (): Promise<UsageClearResult | null> =>
  callDesktopFallback('models', 'usageClear', null);

export async function saveUsageRetentionDays(days: number): Promise<number | null> {
  try {
    return await enqueuePrefsWrite(async () => {
      const settings = getDesktopNamespace('settings');
      if (!settings?.loadUserPreferences || !settings?.saveUserPreferences) return null;
      const current = await withTimeout(settings.loadUserPreferences(), RETENTION_SAVE_TIMEOUT_MS);
      if (current === null) return null;
      const next = clampUsageRetentionDays(days);
      const saved = await withTimeout(
        settings.saveUserPreferences({ ...current, usageRetentionDays: next }),
        RETENTION_SAVE_TIMEOUT_MS,
      );
      if (saved === null) return null;
      notifyUsageRetentionDaysSaved(next);
      return next;
    });
  } catch {
    return null;
  }
}

export function openExternalLink(url: string): void {
  callDesktopOptional('system', 'openExternal', url);
}
