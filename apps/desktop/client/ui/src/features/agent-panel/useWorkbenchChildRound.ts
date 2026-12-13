import { useCallback, useEffect, useRef, useState } from 'react';
import {
  workbenchChildRoundTargetSchema,
  type WorkbenchChildRoundTarget,
  type WorkbenchChildRoundActionReceipt,
} from '@closure/shared-contracts';
import {
  readWorkbenchChildRoundAction,
  readWorkbenchChildRoundTarget,
} from '../../shared/api/workbench';
import { useAppStore } from '../../shared/store/appStore';
import { storage } from '../../shared/store/storage';
import { randomUUID } from '../../shared/util/id';

type PendingRound = { actionId: string; text: string; target: WorkbenchChildRoundTarget };

function retainedRound(
  key: string,
  projectPath: string,
  leaderSessionId: string,
  sessionId: string,
): PendingRound | undefined {
  const value = storage.get<unknown>(key, undefined);
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const target = workbenchChildRoundTargetSchema.safeParse(record.target);
  if (
    typeof record.actionId !== 'string' ||
    !record.actionId ||
    record.actionId.length > 256 ||
    typeof record.text !== 'string' ||
    !record.text.trim() ||
    !target.success ||
    target.data.projectPath !== projectPath ||
    target.data.leaderSessionId !== leaderSessionId ||
    target.data.sessionId !== sessionId
  )
    return undefined;
  return { actionId: record.actionId, text: record.text, target: target.data };
}

/** A retained renderer intent is only a recovery key. Only native receipts confirm admission. */
export function useWorkbenchChildRound(
  projectPath: string,
  leaderSessionId: string,
  sessionId: string,
  boundaryHint: unknown,
) {
  const key = `workbench-child-round:${JSON.stringify([projectPath, leaderSessionId, sessionId])}`;
  const pending = useRef<PendingRound | undefined>(undefined);
  const alive = useRef(false);
  const inFlight = useRef(false);
  const reading = useRef(false);
  const epoch = useRef(0);
  const [view, setView] = useState<{
    busy: boolean;
    failed: boolean;
    pending?: PendingRound;
    receipt?: WorkbenchChildRoundActionReceipt;
  }>({ busy: false, failed: false });

  const refresh = useCallback(async () => {
    const action = pending.current;
    if (!alive.current || !action || reading.current) return;
    reading.current = true;
    const captured = epoch.current;
    try {
      const receipt = await readWorkbenchChildRoundAction({
        projectPath,
        sessionId: leaderSessionId,
        actionId: action.actionId,
      });
      if (receipt.target && JSON.stringify(receipt.target) !== JSON.stringify(action.target))
        throw new Error('workbench child round target changed');
      if (alive.current && captured === epoch.current && pending.current === action) {
        setView((previous) => ({ ...previous, receipt, failed: false, pending: action }));
      }
    } catch {
      if (alive.current && captured === epoch.current && pending.current === action)
        setView((previous) => ({ ...previous, receipt: undefined, failed: true }));
    } finally {
      if (captured === epoch.current) reading.current = false;
    }
  }, [leaderSessionId, projectPath]);

  useEffect(() => {
    alive.current = true;
    reading.current = false;
    inFlight.current = false;
    pending.current = retainedRound(key, projectPath, leaderSessionId, sessionId);
    setView({ busy: false, failed: false, pending: pending.current });
    void refresh();
    return () => {
      alive.current = false;
      epoch.current += 1;
    };
  }, [key, projectPath, leaderSessionId, sessionId, refresh]);
  useEffect(() => {
    void refresh();
  }, [boundaryHint, refresh]);

  const start = async (text: string, onPrepared?: (actionId: string) => void): Promise<boolean> => {
    if (
      !alive.current ||
      !text.trim() ||
      inFlight.current ||
      (pending.current && view.receipt?.state !== 'completed')
    )
      return false;
    const captured = epoch.current;
    inFlight.current = true;
    setView((previous) => ({ ...previous, busy: true, failed: false }));
    try {
      const target = await readWorkbenchChildRoundTarget({
        projectPath,
        parentSessionId: leaderSessionId,
        sessionId,
      });
      if (!alive.current || captured !== epoch.current) return false;
      const state = useAppStore.getState();
      if (
        state.currentProject?.path !== projectPath ||
        state.agentSessionId !== target.leaderSessionId ||
        state.activeSessionRunning ||
        state.sessionSwitching ||
        state.agentViewReadonly
      )
        throw new Error('workbench child round leader unavailable');
      const action: PendingRound = { actionId: randomUUID(), text, target };
      // Read back before dispatch: storage denial must not lose an ambiguous invocation's identity.
      storage.set(key, action);
      if (
        JSON.stringify(retainedRound(key, projectPath, leaderSessionId, sessionId)) !==
        JSON.stringify(action)
      ) {
        throw new Error('workbench child round recovery key unavailable');
      }
      pending.current = action;
      setView({ busy: true, failed: false, pending: action });
      onPrepared?.(action.actionId);
      const dispatched = await state.sendAgentMessage(text, undefined, {
        childRoundTarget: target,
        childRoundActionId: action.actionId,
      });
      if (!alive.current || captured !== epoch.current || pending.current !== action) return false;
      if (!dispatched) {
        // This existing return value is a local pre-dispatch refusal, never a provider receipt.
        if (
          retainedRound(key, projectPath, leaderSessionId, sessionId)?.actionId === action.actionId
        )
          storage.remove(key);
        pending.current = undefined;
        if (alive.current && captured === epoch.current) setView({ busy: false, failed: true });
        return false;
      }
      await refresh();
      return true;
    } catch {
      if (alive.current && captured === epoch.current)
        setView((previous) => ({ ...previous, failed: true }));
      return false;
    } finally {
      if (captured === epoch.current) {
        inFlight.current = false;
        if (alive.current) setView((previous) => ({ ...previous, busy: false }));
      }
    }
  };
  return {
    ...view,
    start,
    refresh,
    unresolved: !!view.pending && view.receipt?.state !== 'completed',
  };
}
