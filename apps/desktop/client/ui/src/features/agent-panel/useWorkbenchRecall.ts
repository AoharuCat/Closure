import type { AgentMessage } from '../../shared/api/agent';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  WorkbenchRecallBasis,
  WorkbenchRecallReadResult,
  WorkbenchRecallQueryInput,
  WorkbenchRecallQueryResult,
  WorkbenchRecallEvidenceInput,
  WorkbenchRecallEvidenceResult,
} from '@closure/shared-contracts';
import {
  readWorkbenchRecall,
  queryWorkbenchRecall,
  cancelWorkbenchRecall,
  readWorkbenchRecallEvidence,
} from '../../shared/api/workbench';

type ReadProjection = {
  key: string;
  loading: boolean;
  error: boolean;
  result?: WorkbenchRecallReadResult;
};
type QueryProjection = {
  key: string;
  phase: 'idle' | 'loading' | 'done' | 'error' | 'cancelled' | 'cancel-unconfirmed';
  result?: WorkbenchRecallQueryResult;
};
type DetailProjection = {
  key: string;
  loading: boolean;
  error: boolean;
  result?: WorkbenchRecallEvidenceResult;
};
type PendingQuery = {
  request: { basis: WorkbenchRecallBasis; requestId: string };
  settled: Promise<void>;
};

/** Ephemeral UI projections only. Exact native locators and host scope remain authoritative. */
export function useWorkbenchRecall(basis: WorkbenchRecallBasis | undefined) {
  const key = JSON.stringify(basis ?? null);
  const current = useRef('');
  const epoch = useRef(0);
  const readSequence = useRef(0);
  const querySequence = useRef(0);
  const detailSequence = useRef({ historical: 0, current: 0 });
  const active = useRef<PendingQuery | null>(null);
  const [read, setRead] = useState<ReadProjection>({ key: '', loading: false, error: false });
  const [query, setQuery] = useState<QueryProjection>({ key: '', phase: 'idle' });
  const [historical, setHistorical] = useState<DetailProjection>({
    key: '',
    loading: false,
    error: false,
  });
  const [present, setPresent] = useState<DetailProjection>({
    key: '',
    loading: false,
    error: false,
  });
  const refresh = useCallback(async () => {
    if (!basis || current.current !== key) return;
    const generation = epoch.current;
    const sequence = ++readSequence.current;
    setRead({ key, loading: true, error: false });
    try {
      const result = await readWorkbenchRecall(basis);
      if (
        current.current === key &&
        epoch.current === generation &&
        readSequence.current === sequence
      )
        setRead({ key, loading: false, error: false, result });
    } catch {
      if (
        current.current === key &&
        epoch.current === generation &&
        readSequence.current === sequence
      )
        setRead({ key, loading: false, error: true });
    }
  }, [basis, key]);
  useEffect(() => {
    current.current = key;
    setQuery({ key, phase: 'idle' });
    setHistorical({ key: '', loading: false, error: false });
    setPresent({ key: '', loading: false, error: false });
    void refresh();
    return () => {
      current.current = '';
      epoch.current += 1;
      const pending = active.current;
      if (pending) void cancelWorkbenchRecall(pending.request).catch(() => {});
    };
  }, [key, refresh]);

  const search = async (input: Omit<WorkbenchRecallQueryInput, 'basis' | 'requestId'>) => {
    if (!basis || current.current !== key) return;
    const generation = epoch.current;
    const sequence = ++querySequence.current;
    setQuery({ key, phase: 'loading' });
    const old = active.current;
    if (old) {
      void cancelWorkbenchRecall(old.request).catch(() => {});
      await old.settled;
      if (
        current.current !== key ||
        epoch.current !== generation ||
        sequence !== querySequence.current
      )
        return;
    }
    const request = { basis, requestId: crypto.randomUUID() };
    try {
      const response = queryWorkbenchRecall({ ...request, ...input });
      active.current = {
        request,
        settled: response.then(
          () => {},
          () => {},
        ),
      };
      const result = await response;
      if (
        current.current !== key ||
        epoch.current !== generation ||
        sequence !== querySequence.current
      )
        return;
      setQuery({ key, phase: result.status === 'cancelled' ? 'cancelled' : 'done', result });
    } catch {
      if (
        current.current === key &&
        epoch.current === generation &&
        sequence === querySequence.current
      )
        setQuery({ key, phase: 'error' });
    } finally {
      if (active.current?.request.requestId === request.requestId) active.current = null;
    }
  };
  const stop = async () => {
    const pending = active.current;
    if (!pending) return;
    const generation = epoch.current;
    const sequence = ++querySequence.current;
    setQuery({ key, phase: 'cancel-unconfirmed' });
    try {
      const result = await cancelWorkbenchRecall(pending.request);
      if (
        current.current === key &&
        epoch.current === generation &&
        sequence === querySequence.current
      )
        setQuery({ key, phase: result.cancelled ? 'cancelled' : 'cancel-unconfirmed' });
    } catch {
      /* Cancellation remains explicitly unconfirmed; no stale result is published. */
    }
  };
  const clearQuery = () => {
    querySequence.current += 1;
    setQuery({ key, phase: 'idle' });
    const pending = active.current;
    if (pending) void cancelWorkbenchRecall(pending.request).catch(() => {});
  };
  const clearDetails = () => {
    detailSequence.current.historical += 1;
    detailSequence.current.current += 1;
    setHistorical({ key: '', loading: false, error: false });
    setPresent({ key: '', loading: false, error: false });
  };
  const expand = async (input: Omit<WorkbenchRecallEvidenceInput, 'basis'>) => {
    if (!basis || current.current !== key) return;
    const generation = epoch.current;
    const sequence = ++detailSequence.current[input.mode];
    const detailKey = JSON.stringify([key, input.handle, input.nativeToolEntryId]);
    const update = input.mode === 'historical' ? setHistorical : setPresent;
    update({ key: detailKey, loading: true, error: false });
    try {
      const result = await readWorkbenchRecallEvidence({ basis, ...input });
      if (
        current.current !== key ||
        epoch.current !== generation ||
        sequence !== detailSequence.current[input.mode]
      )
        return;
      update({ key: detailKey, loading: false, error: false, result });
      return result;
    } catch {
      if (
        current.current === key &&
        epoch.current === generation &&
        sequence === detailSequence.current[input.mode]
      )
        update({ key: detailKey, loading: false, error: true });
    }
  };
  return {
    read: read.key === key ? read : { key, loading: false, error: false },
    query: query.key === key ? query : { key, phase: 'idle' as const },
    historical,
    present,
    refresh,
    search,
    stop,
    clearQuery,
    clearDetails,
    expand,
  };
}

/** Candidate locator only. The host still qualifies the exact committed native entry. */
export function recallNativeEntryId(message: AgentMessage): string | undefined {
  return message.role === 'assistant' &&
    !message.streaming &&
    !message.nativeOutcome &&
    !message.childSource &&
    message.kind !== 'aborted_partial' &&
    /^[1-9][0-9]*$/.test(message.nativeEntryId ?? '')
    ? message.nativeEntryId
    : undefined;
}
