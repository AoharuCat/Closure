import type { DeepInquiryStreamEvent } from '@closure/shared-contracts';

type DeepInquiryEventListener = (event: DeepInquiryStreamEvent) => void;

const listeners = new Set<DeepInquiryEventListener>();

export function subscribeDeepInquiryEvents(listener: DeepInquiryEventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitDeepInquiryEvent(
  event: Omit<DeepInquiryStreamEvent, 'timestampMs'> & { readonly timestampMs?: number },
): DeepInquiryStreamEvent {
  const full: DeepInquiryStreamEvent = {
    ...event,
    timestampMs: event.timestampMs ?? Date.now(),
  };
  for (const listener of listeners) {
    try {
      listener(full);
    } catch {
      // Listener errors must never interrupt InquiryGraph / CardOwner execution.
    }
  }
  return full;
}
