import type { ModelRetryStatusEvent } from '@closure/shared-contracts';

type RetryCarrierState = {
  modelRetryBySession?: Record<string, ModelRetryStatusEvent>;
};

type RetryCarrierStore<S extends RetryCarrierState> = {
  getState: () => S;
  setState: (partial: Partial<S> | ((state: S) => Partial<S>)) => void;
};

export function setSessionModelRetry<S extends RetryCarrierState>(
  store: RetryCarrierStore<S>,
  sid: string,
  retry: ModelRetryStatusEvent,
): void {
  if (store.getState().modelRetryBySession === undefined) return;
  (store.setState as unknown as (fn: (s: RetryCarrierState) => Partial<RetryCarrierState>) => void)(
    (s) => ({
      modelRetryBySession: { ...(s.modelRetryBySession ?? {}), [sid]: retry },
    }),
  );
}

export function clearSessionModelRetry<S extends RetryCarrierState>(
  store: RetryCarrierStore<S>,
  sid: string,
): void {
  const current = store.getState().modelRetryBySession;
  if (!current || !(sid in current)) return;
  (store.setState as unknown as (fn: (s: RetryCarrierState) => Partial<RetryCarrierState>) => void)(
    (s) => {
      if (!s.modelRetryBySession || !(sid in s.modelRetryBySession)) return {};
      const next = { ...s.modelRetryBySession };
      delete next[sid];
      return { modelRetryBySession: next };
    },
  );
}

export function omitSessionRetryKey(
  record: Record<string, ModelRetryStatusEvent>,
  sid: string,
): Record<string, ModelRetryStatusEvent> | null {
  if (!(sid in record)) return null;
  const next = { ...record };
  delete next[sid];
  return next;
}
