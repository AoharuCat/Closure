/**
 * Thin lazy event bridge for extracted domain stores.
 *
 * Avoids eagerly bundling `deepInquiryStore` into `appStore` while still forwarding
 * unsolicited main-process push events the moment the first event arrives.
 */
import type { DeepInquiryStreamEvent } from '@closure/shared-contracts';
import { getDesktopNamespace } from '../api/callDesktop';

let activeBoundBridge: unknown = null;
let activeBridgeUnsub: (() => void) | null = null;
let deepInquiryBridgeReady = false;
let loadingDeepInquiryStore: Promise<typeof import('./deepInquiryStore')> | null = null;
let pendingEvents: DeepInquiryStreamEvent[] = [];

function getDeepInquiryBridgeOrNull() {
  if (typeof window === 'undefined') return null;
  const candidate = getDesktopNamespace('deepInquiry');
  return candidate && typeof candidate.onEvent === 'function' ? candidate : null;
}

export function markDeepInquiryStoreEventBound(): void {
  deepInquiryBridgeReady = true;
  pendingEvents = [];
}

/**
 * Bind a tiny listener to `window.closureDesktop.deepInquiry.onEvent` without importing
 * `deepInquiryStore` eagerly. Once the first event arrives, dynamically load `deepInquiryStore`,
 * hand off the event stream subscription, and replay any buffered events in order.
 */
export function ensureLazyDeepInquiryEventBridge(): void {
  const currentBridge = getDeepInquiryBridgeOrNull();
  if (currentBridge === activeBoundBridge) return;
  if (activeBridgeUnsub) {
    try {
      activeBridgeUnsub();
    } catch {
      /* noop */
    }
    activeBridgeUnsub = null;
  }
  activeBoundBridge = currentBridge;
  if (!currentBridge || typeof currentBridge.onEvent !== 'function') return;
  activeBridgeUnsub = currentBridge.onEvent((ev: DeepInquiryStreamEvent) => {
    if (deepInquiryBridgeReady) return;
    pendingEvents.push(ev);
    if (!loadingDeepInquiryStore) {
      loadingDeepInquiryStore = import('./deepInquiryStore')
        .then((mod) => {
          const queued = pendingEvents;
          pendingEvents = [];
          deepInquiryBridgeReady = true;
          mod.ensureDeepInquiryEventSubscription(mod.useDeepInquiryStore);
          for (const item of queued) {
            mod.useDeepInquiryStore.getState().diApplyStreamEvent(item, { debounceMs: 180 });
          }
          // Release the thin bridge listener now that deepInquiryStore owns it directly.
          if (activeBridgeUnsub) {
            try {
              activeBridgeUnsub();
            } catch {
              /* noop */
            }
            activeBridgeUnsub = null;
          }
          return mod;
        })
        .catch(() => {
          loadingDeepInquiryStore = null;
          return null as never;
        });
    }
  });
}
