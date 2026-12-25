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
    let disposed = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      timer = setTimeout(() => {
        if (disposed) return;
        attempts += 1;
        void refresh();
        if (attempts < 4) schedule();
      }, 600);
    };
    schedule();
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
    };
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
    (allow: boolean, text: string, options?: { persistSessionExecution?: boolean }) => {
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
          ...(allow && options?.persistSessionExecution ? { persistSessionExecution: true } : {}),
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

export function derivePanelDraftWorkbenchMode(
  isSandboxShowcase: boolean,
  agentMode: string,
): 'execution' | 'discussion' {
  return !isSandboxShowcase && (agentMode === 'execution' || agentMode === 'auto')
    ? 'execution'
    : 'discussion';
}

export function deriveWorkbenchControlFlags(args: {
  agentSessionId: string | null;
  hasAuthority: boolean;
  readError: boolean;
  activeSessionRunning: boolean;
  loading: boolean;
  busy: boolean;
  messageCount: number;
}): { emptySession: boolean; pending: boolean } {
  const {
    agentSessionId,
    hasAuthority,
    readError,
    activeSessionRunning,
    loading,
    busy,
    messageCount,
  } = args;
  return {
    emptySession:
      !agentSessionId ||
      (!hasAuthority && !readError && !activeSessionRunning && messageCount === 0),
    pending: loading || busy || (!hasAuthority && !readError && activeSessionRunning),
  };
}

export function dispatchWorkbenchStateRequest(
  nextState: 'discussion' | 'execution',
  ctx: {
    isSandboxShowcase: boolean;
    sessionId: string | null;
    setMode: (state: 'discussion' | 'execution') => Promise<boolean>;
    setAgentMode: (mode: 'discussion' | 'execution') => void;
    recordWorkbenchModeChoice: (
      mode: 'discussion' | 'execution',
      sessionId?: string | null,
    ) => void;
  },
): void {
  if (nextState === 'execution' && ctx.isSandboxShowcase) return;
  if (ctx.sessionId) {
    void ctx.setMode(nextState).then((ok) => {
      if (ok) ctx.recordWorkbenchModeChoice(nextState, ctx.sessionId);
    });
  } else {
    ctx.setAgentMode(nextState);
  }
}

export function dispatchWorkbenchAnswer(
  allow: boolean,
  text: string,
  options: { persistSessionExecution?: boolean } | undefined,
  ctx: {
    sessionId: string | null;
    answer: (
      allow: boolean,
      text: string,
      options?: { persistSessionExecution?: boolean },
    ) => Promise<boolean>;
    recordWorkbenchModeChoice: (
      mode: 'discussion' | 'execution',
      sessionId?: string | null,
    ) => void;
  },
): void {
  void ctx.answer(allow, text, options).then((ok) => {
    if (ok && allow && options?.persistSessionExecution) {
      ctx.recordWorkbenchModeChoice('execution', ctx.sessionId);
    }
  });
}

export function buildWorkbenchStateControlProps(args: {
  locale: string;
  isSandboxShowcase: boolean;
  agentMode: string;
  agentSessionId: string | null;
  activeSessionRunning: boolean;
  messageCount: number;
  workbench: Pick<
    ReturnType<typeof useWorkbenchAuthority>,
    'authority' | 'readError' | 'loading' | 'busy' | 'setMode'
  >;
  setAgentMode: (mode: 'discussion' | 'execution') => void;
  recordWorkbenchModeChoice: (mode: 'discussion' | 'execution', sessionId?: string | null) => void;
}) {
  const { isSandboxShowcase, agentMode, agentSessionId, workbench } = args;
  return {
    locale: args.locale,
    state: workbench.authority?.state,
    sandboxReadonly: isSandboxShowcase,
    draftMode: derivePanelDraftWorkbenchMode(isSandboxShowcase, agentMode),
    ...deriveWorkbenchControlFlags({
      agentSessionId,
      hasAuthority: Boolean(workbench.authority),
      readError: workbench.readError,
      activeSessionRunning: args.activeSessionRunning,
      loading: workbench.loading,
      busy: workbench.busy,
      messageCount: args.messageCount,
    }),
    onStateRequest: (nextState: 'discussion' | 'execution') =>
      dispatchWorkbenchStateRequest(nextState, {
        isSandboxShowcase,
        sessionId: agentSessionId,
        setMode: workbench.setMode,
        setAgentMode: args.setAgentMode,
        recordWorkbenchModeChoice: args.recordWorkbenchModeChoice,
      }),
  };
}
