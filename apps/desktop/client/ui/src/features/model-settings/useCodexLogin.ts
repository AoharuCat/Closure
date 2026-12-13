import { useEffect, useRef, useState } from 'react';
import type { CodexLoginFailure, CodexLoginView } from '@closure/shared-contracts';
import {
  cancelCodexImageLogin,
  getCodexImageLoginStatus,
  startCodexImageLogin,
} from '../../shared/api/codexLogin';

type Operation = { providerId: string; selection: string; handle?: string; expiresAt?: number };
type Args = {
  providerId: string | null;
  selection: string;
  enabled: boolean;
  onConnected: (providerId: string) => Promise<void>;
};

/** The action and device code live only in this mounted Settings owner. */
export function useCodexLogin({ providerId, selection, enabled, onConnected }: Args) {
  const [view, setView] = useState<CodexLoginView | null>(null);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<CodexLoginFailure | null>(null);
  const active = useRef<Operation | null>(null);
  const completing = useRef<Operation | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const current = useRef({ providerId, selection, enabled, onConnected });
  current.current = { providerId, selection, enabled, onConnected };

  function clearTimer() {
    clearTimeout(timer.current);
    timer.current = undefined;
  }
  function stillCurrent(operation: Operation) {
    return (
      active.current === operation &&
      current.current.enabled &&
      current.current.providerId === operation.providerId &&
      current.current.selection === operation.selection
    );
  }
  function cancelOperation(operation: Operation) {
    if (operation.handle)
      void cancelCodexImageLogin({
        providerId: operation.providerId,
        handle: operation.handle,
      }).catch(() => {
        /* Main also closes the document owner on teardown. */
      });
  }

  useEffect(() => {
    setView(null);
    setFailure(null);
    setStarting(false);
    return () => {
      clearTimer();
      const operation = active.current;
      active.current = null;
      completing.current = null;
      if (operation) cancelOperation(operation);
    };
  }, [providerId, selection, enabled]);

  async function receive(operation: Operation, next: CodexLoginView): Promise<void> {
    operation.handle = next.handle;
    if (!stillCurrent(operation)) {
      cancelOperation(operation);
      return;
    }
    if (next.state === 'authorizing')
      operation.expiresAt = Math.min(operation.expiresAt ?? next.expiresAt, next.expiresAt);
    if (
      operation.expiresAt !== undefined &&
      operation.expiresAt <= Date.now() &&
      (next.state === 'authorizing' || next.state === 'finishing')
    ) {
      active.current = null;
      setView({ providerId: operation.providerId, handle: next.handle, state: 'expired' });
      cancelOperation(operation);
      return;
    }
    setView(next.state === 'authorizing' ? { ...next, expiresAt: operation.expiresAt! } : next);
    if (next.state === 'authorizing' || next.state === 'finishing') {
      clearTimer();
      timer.current = setTimeout(
        () => {
          if (!stillCurrent(operation)) return;
          void getCodexImageLoginStatus({ providerId: operation.providerId, handle: next.handle })
            .then((result) => receive(operation, result))
            .catch(() => fail(operation));
        },
        Math.min(1000, Math.max(1, (operation.expiresAt ?? Date.now() + 1000) - Date.now())),
      );
      return;
    }
    clearTimer();
    active.current = null;
    if (next.state === 'connected') {
      completing.current = operation;
      try {
        await current.current.onConnected(operation.providerId);
      } catch {
        if (
          completing.current === operation &&
          current.current.enabled &&
          current.current.providerId === operation.providerId &&
          current.current.selection === operation.selection
        ) {
          setView(null);
          setFailure('stale-selection');
        }
      } finally {
        if (completing.current === operation) completing.current = null;
      }
    }
  }

  function fail(operation: Operation) {
    if (!stillCurrent(operation)) {
      cancelOperation(operation);
      return;
    }
    clearTimer();
    active.current = null;
    cancelOperation(operation);
    setView(null);
    setStarting(false);
    setFailure('official-login-failed');
  }
  async function start() {
    if (!enabled || !providerId || active.current) return;
    const operation: Operation = { providerId, selection };
    completing.current = null;
    active.current = operation;
    setView(null);
    setFailure(null);
    setStarting(true);
    try {
      const next = await startCodexImageLogin({ providerId, actionId: crypto.randomUUID() });
      if (stillCurrent(operation)) setStarting(false);
      await receive(operation, next);
    } catch {
      fail(operation);
    }
  }
  function cancel() {
    clearTimer();
    const operation = active.current;
    active.current = null;
    setStarting(false);
    setView(null);
    setFailure(null);
    completing.current = null;
    if (operation) cancelOperation(operation);
  }

  return {
    view,
    failure,
    starting,
    busy: starting || view?.state === 'authorizing' || view?.state === 'finishing',
    start,
    cancel,
  };
}
