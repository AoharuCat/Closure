import { useAppStore } from '../store/appStore';
import { useDeepInquiryStore } from '../store/deepInquiryStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../features/tour/sandboxGuard';

export const DEEP_CREATIVE_HANDOFF_EVENT = 'closure:deep-inquiry-handoff' as const;
export const DEEP_CREATIVE_HANDOFF_WINDOW_KEY = '__CLOSURE_DEEP_CREATIVE_HANDOFF__' as const;

export type DeepCreativeHandoffTarget = 'leader_chat' | 'living_gap_tree' | 'deep_read_dag';

export interface DeepCreativeHandoffPayload {
  target: DeepCreativeHandoffTarget;
  prompt?: string;
  sourceLabel?: string;
  materialId?: string;
  materialTitle?: string;
  runId?: string;
}

type HandoffWindow = Window & {
  [DEEP_CREATIVE_HANDOFF_WINDOW_KEY]?: DeepCreativeHandoffPayload;
};

function trimOptional(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizePayload(payload: DeepCreativeHandoffPayload): DeepCreativeHandoffPayload {
  const prompt = trimOptional(payload.prompt);
  const sourceLabel = trimOptional(payload.sourceLabel);
  const materialId = trimOptional(payload.materialId);
  const materialTitle = trimOptional(payload.materialTitle);
  const runId = trimOptional(payload.runId);
  return {
    target: payload.target,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(sourceLabel !== undefined ? { sourceLabel } : {}),
    ...(materialId !== undefined ? { materialId } : {}),
    ...(materialTitle !== undefined ? { materialTitle } : {}),
    ...(runId !== undefined ? { runId } : {}),
  };
}

/**
 * Dispatch a cross-page handoff into Closure Leader chat, the Living Gap Tree panorama,
 * or the Deep Read DAG workspace. Persists the payload on `window` so cold-mounted
 * views can consume it without dropping context, switches the host panel via store,
 * and emits the shared `closure:deep-inquiry-handoff` CustomEvent.
 *
 * In `00000` showcase sandbox projects, blocks the handoff at the single entry point,
 * clears any lingering window payload to prevent cross-project hijack, and notifies
 * the author that showcase mode is read-only.
 */
export function dispatchDeepCreativeHandoff(
  payload: DeepCreativeHandoffPayload,
): DeepCreativeHandoffPayload | null {
  const state = useAppStore.getState();
  if (isSandboxShowcaseMeta(state.currentProject) || state.currentProject?.projectId === '00000') {
    if (typeof window !== 'undefined') {
      delete (window as HandoffWindow)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];
    }
    notifySandboxReadonly(state.resolvedLocale);
    return null;
  }

  const normalized = normalizePayload(payload);

  if (typeof window !== 'undefined') {
    (window as HandoffWindow)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY] = normalized;
  }

  state.setAgentPanelOpen?.(true);

  if (normalized.target === 'living_gap_tree') {
    useDeepInquiryStore.getState().diRequestOpenWorkbench?.({
      mode: 'inquiry',
      ...(normalized.runId ? { runId: normalized.runId } : {}),
      tab: 'dag',
    });
  } else if (normalized.target === 'deep_read_dag') {
    useDeepInquiryStore.getState().diRequestOpenWorkbench?.({ mode: 'read' });
  }

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent<DeepCreativeHandoffPayload>(DEEP_CREATIVE_HANDOFF_EVENT, {
        detail: normalized,
      }),
    );
  }

  return normalized;
}

export function readPendingDeepCreativeHandoff(): DeepCreativeHandoffPayload | null {
  if (typeof window === 'undefined') return null;
  const raw = (window as HandoffWindow)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];
  if (!raw || typeof raw !== 'object') return null;
  if (
    raw.target !== 'leader_chat' &&
    raw.target !== 'living_gap_tree' &&
    raw.target !== 'deep_read_dag'
  ) {
    return null;
  }
  return raw;
}

export function consumePendingDeepCreativeHandoff(
  expectedTargets?: ReadonlyArray<DeepCreativeHandoffTarget>,
): DeepCreativeHandoffPayload | null {
  const pending = readPendingDeepCreativeHandoff();
  if (!pending) return null;
  if (expectedTargets && !expectedTargets.includes(pending.target)) return null;
  if (typeof window !== 'undefined') {
    delete (window as HandoffWindow)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];
  }
  return pending;
}
