import { useEffect, useRef } from 'react';
import type { ExternalOpenPayload, PowerMonitorEventType } from '@closure/shared-contracts';
import { isSandboxShowcaseMeta } from '../../features/tour/sandboxGuard';
import { translate } from '../i18n/useI18n';
import { useAppStore } from '../store/appStore';
import { useConfirmStore } from '../store/confirmStore';
import { useToastStore } from '../store/toastStore';
import { callDesktopOptional } from '../api/callDesktop';

export const CLOSURE_EXTERNAL_OPEN_DOM_EVENT = 'closure:external-open';
export const CLOSURE_POWER_DOM_EVENT = 'closure:power-event';

const POWER_RESUME_TOAST_COOLDOWN_MS = 3_000;

const KNOWN_POWER_EVENTS: ReadonlySet<PowerMonitorEventType> = new Set([
  'suspend',
  'resume',
  'lock-screen',
  'unlock-screen',
  'on-ac',
  'on-battery',
  'shutdown',
  'thermal-state-change',
]);

export type DeepLinkRouteAction = 'settings' | 'atlas' | 'visual-studio' | 'help' | 'unknown';

export type ClassifiedExternalOpen =
  | { readonly kind: 'vpack'; readonly filePath: string; readonly fileName: string }
  | { readonly kind: 'atlas-archive'; readonly filePath: string; readonly fileName: string }
  | {
      readonly kind: 'deep-link';
      readonly url: string;
      readonly action: DeepLinkRouteAction;
      readonly rawHost: string;
    }
  | { readonly kind: 'unsupported'; readonly raw: string };

export interface PowerEventSnapshot {
  readonly event: PowerMonitorEventType;
  readonly receivedAt: number;
}

let lastPowerEventSnapshot: PowerEventSnapshot | null = null;
let lastResumeToastAt = 0;

export function getLastPowerEventSnapshot(): PowerEventSnapshot | null {
  return lastPowerEventSnapshot;
}

export function resetDesktopSystemEventsForTests(): void {
  lastPowerEventSnapshot = null;
  lastResumeToastAt = 0;
}

function extractFileName(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function isActiveSandboxProject(project: unknown): boolean {
  if (!project || typeof project !== 'object') return false;
  if (isSandboxShowcaseMeta(project)) return true;
  const id = (project as { projectId?: unknown }).projectId;
  return id === '00000';
}

function resolveDeepLinkAction(host: string, pathname: string): DeepLinkRouteAction {
  const seg = (host || pathname.replace(/^\/+/, '').split('/')[0] || '').toLowerCase();
  if (seg === 'settings') return 'settings';
  if (seg === 'help' || seg === 'guide') return 'help';
  if (seg === 'atlas' || seg === 'world-map' || seg === 'map') return 'atlas';
  if (seg === 'visual-studio' || seg === 'studio' || seg === 'vpack') return 'visual-studio';
  return 'unknown';
}

/**
 * Pure Fail-Closed classifier for `system.onExternalOpen` payloads.
 * Only allows `.vpack` / `.vpack.json`, `.closure-map.zip`, and `closure://` URLs.
 */
export function classifyExternalOpenPayload(
  payload: ExternalOpenPayload | null | undefined,
): ClassifiedExternalOpen {
  if (!payload || typeof payload !== 'object') {
    return { kind: 'unsupported', raw: '' };
  }

  const rawUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
  if (payload.kind === 'deep-link' || rawUrl.length > 0) {
    if (!/^closure:\/\//i.test(rawUrl)) {
      return { kind: 'unsupported', raw: rawUrl };
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol.toLowerCase() !== 'closure:') {
        return { kind: 'unsupported', raw: rawUrl };
      }
      const host = parsed.hostname.toLowerCase();
      const action = resolveDeepLinkAction(host, parsed.pathname);
      return {
        kind: 'deep-link',
        url: rawUrl,
        action,
        rawHost: host || parsed.pathname.replace(/^\/+/, '') || 'closure://',
      };
    } catch {
      return { kind: 'unsupported', raw: rawUrl };
    }
  }

  const rawPath = typeof payload.path === 'string' ? payload.path.trim() : '';
  if (!rawPath) {
    return { kind: 'unsupported', raw: '' };
  }

  const lower = rawPath.toLowerCase();
  if (lower.endsWith('.vpack') || lower.endsWith('.vpack.json')) {
    return { kind: 'vpack', filePath: rawPath, fileName: extractFileName(rawPath) };
  }
  if (lower.endsWith('.closure-map.zip')) {
    return { kind: 'atlas-archive', filePath: rawPath, fileName: extractFileName(rawPath) };
  }

  return { kind: 'unsupported', raw: rawPath };
}

function dispatchWindowEvent(name: string, detail: unknown): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  } catch {
    // Non-fatal in minimal test environments without CustomEvent support.
  }
}

function recordDesktopLog(message: string, meta?: Record<string, unknown>): void {
  try {
    const res = callDesktopOptional('observability', 'writeLog', {
      level: 'info',
      message,
      meta,
    });
    if (res && typeof res.catch === 'function') {
      res.catch(() => {});
    }
  } catch {
    // Best-effort diagnostic logging only.
  }
}

async function handleExternalOpenEvent(
  payload: ExternalOpenPayload,
  isMounted: () => boolean,
): Promise<void> {
  if (!isMounted()) return;
  const classified = classifyExternalOpenPayload(payload);
  if (classified.kind === 'unsupported') return;

  const store = useAppStore.getState();
  const locale = store.resolvedLocale || 'zh-CN';
  const currentProject = store.currentProject;

  // Strict 00000 Showcase Sandbox Guard: never allow external files or deep links
  // to penetrate into real project imports or silently mutate disk state.
  if (isActiveSandboxProject(currentProject)) {
    useToastStore
      .getState()
      .showToast(translate(locale, 'desktopEvents.externalOpenSandboxBlocked'), 'warning');
    recordDesktopLog('desktop.external_open.blocked_in_sandbox', {
      kind: classified.kind,
    });
    return;
  }

  if (classified.kind === 'vpack' || classified.kind === 'atlas-archive') {
    if (!currentProject?.path) {
      useToastStore.getState().showToast(
        translate(locale, 'desktopEvents.externalOpenNeedProject', {
          name: classified.fileName,
        }),
        'info',
      );
      return;
    }

    const isVpack = classified.kind === 'vpack';
    const capturedProjectPath = currentProject.path;
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: translate(
        locale,
        isVpack ? 'desktopEvents.vpackConfirmTitle' : 'desktopEvents.atlasArchiveConfirmTitle',
      ),
      message: translate(
        locale,
        isVpack ? 'desktopEvents.vpackConfirmMessage' : 'desktopEvents.atlasArchiveConfirmMessage',
        { name: classified.fileName },
      ),
      confirmLabel: translate(locale, 'desktopEvents.openImportGuideAction'),
      cancelLabel: translate(locale, 'common.cancel'),
    });

    if (!confirmed || !isMounted()) return;

    // Re-check project & sandbox invariants after async user confirmation.
    const latestStore = useAppStore.getState();
    const latestLocale = latestStore.resolvedLocale || locale;
    if (isActiveSandboxProject(latestStore.currentProject)) {
      useToastStore
        .getState()
        .showToast(translate(latestLocale, 'desktopEvents.externalOpenSandboxBlocked'), 'warning');
      return;
    }
    if (latestStore.currentProject?.path !== capturedProjectPath) return;

    latestStore.setMainView?.('page');
    latestStore.setActivePage?.(isVpack ? 'image_gen' : 'world_map');
    dispatchWindowEvent(CLOSURE_EXTERNAL_OPEN_DOM_EVENT, {
      ...classified,
      payload,
      confirmed: true,
    });
    useToastStore
      .getState()
      .showToast(
        translate(
          latestLocale,
          isVpack ? 'desktopEvents.vpackGuideToast' : 'desktopEvents.atlasArchiveGuideToast',
          { name: classified.fileName },
        ),
        'info',
      );
    return;
  }

  // Deep link (`closure://...`) safe allowlisted routing
  switch (classified.action) {
    case 'settings':
      store.setSettingsDialogOpen?.(true);
      break;
    case 'help':
      if (typeof store.openWhatsNewGuide === 'function') {
        store.openWhatsNewGuide();
      } else {
        store.openGuide?.();
      }
      break;
    case 'atlas':
      if (currentProject?.path) {
        store.setMainView?.('page');
        store.setActivePage?.('world_map');
      }
      break;
    case 'visual-studio':
      if (currentProject?.path) {
        store.setMainView?.('page');
        store.setActivePage?.('image_gen');
      }
      break;
    default:
      useToastStore.getState().showToast(
        translate(locale, 'desktopEvents.deepLinkReceived', {
          target: classified.rawHost,
        }),
        'info',
      );
      break;
  }
  dispatchWindowEvent(CLOSURE_EXTERNAL_OPEN_DOM_EVENT, {
    ...classified,
    payload,
  });
}

function handlePowerMonitorEvent(event: PowerMonitorEventType): void {
  if (typeof event !== 'string' || !KNOWN_POWER_EVENTS.has(event)) return;
  const receivedAt = Date.now();
  lastPowerEventSnapshot = { event, receivedAt };
  dispatchWindowEvent(CLOSURE_POWER_DOM_EVENT, { event, receivedAt });
  recordDesktopLog('desktop.power_event', { event, receivedAt });

  if (event === 'resume') {
    const store = useAppStore.getState();
    if (store.currentProject && receivedAt - lastResumeToastAt >= POWER_RESUME_TOAST_COOLDOWN_MS) {
      lastResumeToastAt = receivedAt;
      const locale = store.resolvedLocale || 'zh-CN';
      useToastStore
        .getState()
        .showToast(translate(locale, 'desktopEvents.powerResumedNotice'), 'info');
    }
  }
}

/**
 * Mounts renderer-side subscriptions for `system.onExternalOpen` (`.vpack`,
 * `.closure-map.zip`, `closure://`) and `system.onPowerEvent` with strict
 * `00000` sandbox isolation and full cleanup on unmount.
 */
export function useDesktopSystemEvents(): void {
  const mountedRef = useRef(true);
  const externalOpenQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    let effectActive = true;
    const isEffectActive = () => effectActive && mountedRef.current;

    const unsubscribeExternalOpen = callDesktopOptional('system', 'onExternalOpen', (payload) => {
      externalOpenQueueRef.current = externalOpenQueueRef.current.then(async () => {
        if (!isEffectActive()) return;
        try {
          await handleExternalOpenEvent(payload, isEffectActive);
        } catch {
          // Isolate per-event errors so queued external-open payloads keep draining.
        }
      });
    });

    const unsubscribePowerEvent = callDesktopOptional('system', 'onPowerEvent', (event) => {
      try {
        handlePowerMonitorEvent(event);
      } catch {
        // Zero-crash guarantee on host power transitions.
      }
    });

    return () => {
      effectActive = false;
      mountedRef.current = false;
      externalOpenQueueRef.current = Promise.resolve();
      unsubscribeExternalOpen?.();
      unsubscribePowerEvent?.();
    };
  }, []);
}
