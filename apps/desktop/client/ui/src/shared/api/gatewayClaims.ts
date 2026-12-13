import { getDesktopNamespace, toDesktopErrorMessage } from './callDesktop';

export interface GatewayBlockedClaimItem {
  resourceId: string;
  toolId: string;
  holderInvocationId: string;
  updatedAt: string;
  detail: string;
  effects: string[];
}

export interface ReleaseGatewayClaimInput {
  resourceId: string;
  reason?: string;
}

export interface ReleaseGatewayClaimResult {
  ok: boolean;
  releasedCount: number;
  error?: string;
}

type GatewayClaimsBridge = {
  listGatewayClaims?: () => Promise<unknown>;
  releaseGatewayClaim?: (input: ReleaseGatewayClaimInput) => Promise<unknown>;
};

const RESOURCE_BLOCKED_SIGNAL_RE =
  /(?:effect-intent-record-failed:)?\bresource-blocked-unknown(?::[^\s]+)?/i;

const getGatewayClaimsBridge = (): GatewayClaimsBridge | undefined =>
  getDesktopNamespace('agent') as GatewayClaimsBridge | undefined;

function normalizeClaimItem(raw: unknown): GatewayBlockedClaimItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const resourceId = typeof rec.resourceId === 'string' ? rec.resourceId.trim() : '';
  if (!resourceId) return null;
  const toolId = typeof rec.toolId === 'string' ? rec.toolId.trim() : '';
  const holderInvocationId =
    typeof rec.holderInvocationId === 'string' ? rec.holderInvocationId.trim() : '';
  const updatedAt = typeof rec.updatedAt === 'string' ? rec.updatedAt.trim() : '';
  const detail = typeof rec.detail === 'string' ? rec.detail.trim() : '';
  const effects = Array.isArray(rec.effects)
    ? rec.effects.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : [];
  return { resourceId, toolId, holderInvocationId, updatedAt, detail, effects };
}

export const hasGatewayClaimsBridge = (): boolean => {
  const bridge = getGatewayClaimsBridge();
  return (
    typeof bridge?.listGatewayClaims === 'function' &&
    typeof bridge?.releaseGatewayClaim === 'function'
  );
};

export const hasResourceBlockedSignal = (text: string | null | undefined): boolean =>
  typeof text === 'string' && text.length > 0 && RESOURCE_BLOCKED_SIGNAL_RE.test(text);

export async function listGatewayClaims(): Promise<GatewayBlockedClaimItem[]> {
  const fn = getGatewayClaimsBridge()?.listGatewayClaims;
  if (typeof fn !== 'function') return [];
  try {
    const raw = await fn();
    if (!Array.isArray(raw)) return [];
    const items: GatewayBlockedClaimItem[] = [];
    for (const entry of raw) {
      const normalized = normalizeClaimItem(entry);
      if (normalized) items.push(normalized);
    }
    return items;
  } catch {
    return [];
  }
}

export async function releaseGatewayClaim(
  input: ReleaseGatewayClaimInput,
): Promise<ReleaseGatewayClaimResult> {
  const resourceId = input.resourceId.trim();
  if (!resourceId) return { ok: false, releasedCount: 0, error: 'invalid-resource-id' };
  const fn = getGatewayClaimsBridge()?.releaseGatewayClaim;
  if (typeof fn !== 'function') return { ok: false, releasedCount: 0, error: 'unavailable' };
  try {
    const raw = await fn({ resourceId, ...(input.reason ? { reason: input.reason } : {}) });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, releasedCount: 0, error: 'invalid-response' };
    }
    const rec = raw as Record<string, unknown>;
    const releasedCount =
      typeof rec.releasedCount === 'number' && Number.isFinite(rec.releasedCount)
        ? rec.releasedCount
        : 0;
    const error =
      typeof rec.error === 'string' && rec.error.trim().length > 0 ? rec.error : undefined;
    return { ok: rec.ok === true, releasedCount, ...(error ? { error } : {}) };
  } catch (err) {
    return { ok: false, releasedCount: 0, error: toDesktopErrorMessage(err) };
  }
}
