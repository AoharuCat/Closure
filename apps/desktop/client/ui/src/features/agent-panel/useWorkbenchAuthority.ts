import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkbenchAuthority } from '@closure/shared-contracts';
import {
  answerWorkbench,
  readWorkbench,
  revokeWorkbench,
  setWorkbenchMode,
} from '../../shared/api/workbench';

interface Projection {
  key: string;
  authority?: WorkbenchAuthority;
  loading: boolean;
  readError: boolean;
}

/** Renderer projection only: the native host owns every state transition. */
export function useWorkbenchAuthority(
  projectPath: string | undefined,
  sessionId: string | null,
  cursor: unknown,
  running: boolean,
) {
  const key = JSON.stringify([projectPath, sessionId]);
  const current = useRef('');
  const generation = useRef(0);
  const readSequence = useRef(0);
  const mutation = useRef<{ key: string; id: number } | undefined>(undefined);
  const nextMutation = useRef(0);
  const [projection, setProjection] = useState<Projection>({
    key: '',
    loading: false,
    readError: false,
  });
  const [action, setAction] = useState({ key: '', busy: false, error: false });

  const refresh = useCallback(async () => {
    if (!projectPath || !sessionId || current.current !== key) return;
    const sequence = ++readSequence.current;
    const epoch = generation.current;
    setProjection((previous) => ({
      key,
      authority: previous.key === key ? previous.authority : undefined,
      loading: true,
      readError: false,
    }));
    try {
      const authority = await readWorkbench({ projectPath, sessionId });
      if (
        current.current !== key ||
        generation.current !== epoch ||
        readSequence.current !== sequence
      )
        return;
      if (authority && authority.sessionId !== sessionId)
        throw new Error('workbench authority owner mismatch');
      setProjection({ key, authority, loading: false, readError: false });
    } catch {
      if (
        current.current !== key ||
        generation.current !== epoch ||
        readSequence.current !== sequence
      )
        return;
      // A failed qualification read disables mutations until a successful refresh.
      setProjection({ key, loading: false, readError: true });
    }
  }, [key, projectPath, sessionId]);

  useEffect(() => {
    current.current = key;
    return () => {
      current.current = '';
      generation.current += 1;
      readSequence.current += 1;
    };
  }, [key]);

  useEffect(() => {
    void refresh();
  }, [cursor, running, refresh]);

  const authority = projection.key === key ? projection.authority : undefined;
  const readError = projection.key === key && projection.readError;

  useEffect(() => {
    if (!running || authority || readError || !projectPath || !sessionId) return;
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      void refresh();
      if (attempts >= 4) clearInterval(timer);
    }, 600);
    return () => clearInterval(timer);
  }, [running, authority, readError, projectPath, sessionId, refresh]);
  const perform = useCallback(
    async (operation: () => Promise<WorkbenchAuthority>) => {
      if (current.current !== key || mutation.current?.key === key) return false;
      const token = { key, id: ++nextMutation.current };
      const epoch = generation.current;
      mutation.current = token;
      setAction({ key, busy: true, error: false });
      let succeeded = false;
      try {
        const updated = await operation();
        if (current.current !== key || generation.current !== epoch) return false;
        if (updated.sessionId !== sessionId) throw new Error('workbench authority owner mismatch');
        // Cancel pre-transition reads so they cannot replace the confirmed answer.
        readSequence.current += 1;
        setProjection({ key, authority: updated, loading: false, readError: false });
        succeeded = true;
        return true;
      } catch {
        return false;
      } finally {
        if (mutation.current === token) mutation.current = undefined;
        if (current.current === key && generation.current === epoch) {
          setAction({ key, busy: false, error: !succeeded });
          // Recovery/CAS failures may still have a durable host transition.
          await refresh();
        }
      }
    },
    [key, refresh, sessionId],
  );

  const answer = useCallback(
    (allow: boolean, text: string) => {
      if (!authority?.question || !projectPath || !sessionId) return Promise.resolve(false);
      return perform(() =>
        answerWorkbench({
          projectPath,
          sessionId,
          id: crypto.randomUUID(),
          questionId: authority.question!.id,
          text,
          allow,
          expectedRevision: authority.revision,
          ...(allow ? { scope: authority.question!.proposedScope } : {}),
        }),
      );
    },
    [authority, perform, projectPath, sessionId],
  );

  const revoke = useCallback(() => {
    if (!authority || !projectPath || !sessionId) return Promise.resolve(false);
    return perform(() =>
      revokeWorkbench({ projectPath, sessionId, expectedRevision: authority.revision }),
    );
  }, [authority, perform, projectPath, sessionId]);

  const setMode = useCallback(
    (state: 'discussion' | 'execution') => {
      if (!projectPath || !sessionId) return Promise.resolve(false);
      return perform(() => setWorkbenchMode({ projectPath, sessionId, state }));
    },
    [perform, projectPath, sessionId],
  );

  return {
    authority,
    refresh,
    answer,
    revoke,
    setMode,
    loading: Boolean(projectPath && sessionId && (projection.key !== key || projection.loading)),
    busy: action.key === key && action.busy,
    readError: projection.key === key && projection.readError,
    actionError: action.key === key && action.error,
  };
}
