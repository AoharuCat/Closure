import { useCallback, useEffect, useRef, useState } from 'react';
import {
  workbenchMessageInputSchema,
  type WorkbenchMessageInput,
  type WorkbenchMessageReceipt,
} from '@closure/shared-contracts';
import {
  cancelWorkbenchMessage,
  listWorkbenchMessages,
  readWorkbenchMessage,
  readWorkbenchTarget,
  sendWorkbenchMessage,
} from '../../shared/api/workbench';
import { storage } from '../../shared/store/storage';
import {
  confirmed,
  latestReceipt,
  mergeHistory,
  qualifyReceipt,
  readDismissedIds,
  releaseInput,
  retainedInputs,
  writeDismissedIds,
  type WorkbenchOutgoingMessage,
} from './workbenchMessageHelpers';

export type { WorkbenchOutgoingMessage };

export type WorkbenchMessageCancelOutcome =
  | { status: 'cancelled' }
  | { status: 'already-consumed' }
  | { status: 'failed' };

/** Durable receipt projection. A queued message is never presented as model input. */
export function useWorkbenchMessages(
  projectPath: string | undefined,
  sessionId: string | null,
  boundaryHint: unknown,
  running: boolean,
  expectedParentSessionId?: string,
) {
  const key = JSON.stringify([projectPath, sessionId, expectedParentSessionId]);
  const recoveryKey = `workbench-message-inputs:${key}`;
  const dismissedKey = `workbench-message-dismissed:${key}`;
  const current = useRef('');
  const epoch = useRef(0);
  const sendFailureSeqRef = useRef(0);
  const submitting = useRef(false);
  const reading = useRef(false);
  const refreshPending = useRef(false);
  const nextBeforeEntryId = useRef<string | undefined>(undefined);
  const dismissedIds = useRef<Set<string>>(new Set());
  const cancellingRef = useRef<Set<string>>(new Set());
  const items = useRef<WorkbenchOutgoingMessage[]>([]);
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [projection, setProjection] = useState({
    key: '',
    items: [] as WorkbenchOutgoingMessage[],
    busy: false,
    storageCorrupt: false,
    sendError: false,
    targetUnavailable: false,
    historyBusy: false,
    historyError: false,
    hasMore: false,
  });

  useEffect(() => {
    current.current = key;
    const dismissed = projectPath && sessionId ? readDismissedIds(dismissedKey) : new Set<string>();
    dismissedIds.current = dismissed;
    cancellingRef.current = new Set();
    const retained =
      projectPath && sessionId
        ? retainedInputs(recoveryKey, projectPath, sessionId, expectedParentSessionId)
        : [];
    items.current = (retained ?? [])
      .filter((input) => !dismissed.has(input.id))
      .map((input) => ({ input, unconfirmed: true }));
    submitting.current = false;
    reading.current = false;
    refreshPending.current = false;
    nextBeforeEntryId.current = undefined;
    setCancellingIds(new Set());
    setProjection({
      key,
      items: items.current,
      busy: false,
      storageCorrupt: !retained,
      sendError: false,
      targetUnavailable: false,
      historyBusy: false,
      historyError: false,
      hasMore: false,
    });
    return () => {
      current.current = '';
      epoch.current += 1;
    };
  }, [key, recoveryKey, dismissedKey, projectPath, sessionId, expectedParentSessionId]);

  const refresh = useCallback(
    async (older = false): Promise<void> => {
      if (!projectPath || !sessionId || current.current !== key) return;
      if (reading.current) {
        if (!older) refreshPending.current = true;
        return;
      }
      if (older && !nextBeforeEntryId.current) return;
      const capturedEpoch = epoch.current;
      const capturedFailureSeq = sendFailureSeqRef.current;
      reading.current = true;
      setProjection((previous) => ({ ...previous, historyBusy: true }));
      try {
        const captured = new Map(items.current.map((item) => [item.input.id, item]));
        const before = older ? nextBeforeEntryId.current : undefined;
        let historyOk = false;
        try {
          const page = await listWorkbenchMessages({
            projectPath,
            sessionId,
            limit: 25,
            ...(before ? { beforeEntryId: before } : {}),
          });
          if (current.current !== key || epoch.current !== capturedEpoch) return;
          const native = items.current.filter((item) => item.intakeEntryId);
          const overlap = page.messages.some((row) =>
            native.some((item) => item.intakeEntryId === row.intakeEntryId),
          );
          const newest = native.at(-1)?.intakeEntryId;
          items.current = mergeHistory(
            items.current,
            page,
            captured,
            projectPath,
            sessionId,
            before,
            expectedParentSessionId,
          ).filter((item) => !dismissedIds.current.has(item.input.id));
          // A disjoint newer page opens one coverage frontier. Walking it also crosses
          // older gaps; overlapping refreshes preserve the existing progress.
          if (
            older ||
            !native.length ||
            (!overlap &&
              page.messages.length > 0 &&
              newest &&
              BigInt(page.messages[0].intakeEntryId) > BigInt(newest))
          )
            nextBeforeEntryId.current = page.nextBeforeEntryId;
          for (const item of items.current)
            if (confirmed(item.receipt)) releaseInput(recoveryKey, item.input);
          historyOk = true;
          const storageHealthy =
            retainedInputs(recoveryKey, projectPath, sessionId, expectedParentSessionId) !==
            undefined;
          const hasUnconfirmed = items.current.some((item) => item.unconfirmed);
          const canClearTransient = !older && sendFailureSeqRef.current === capturedFailureSeq;
          setProjection((previous) => ({
            ...previous,
            items: items.current,
            historyError: false,
            hasMore: nextBeforeEntryId.current !== undefined,
            storageCorrupt: !storageHealthy,
            ...(canClearTransient ? { sendError: hasUnconfirmed, targetUnavailable: false } : {}),
          }));
        } catch {
          if (current.current !== key || epoch.current !== capturedEpoch) return;
          setProjection((previous) => ({ ...previous, historyError: true }));
        }
        if (older) return;
        const pending = items.current.filter(
          (item) =>
            item.unconfirmed ||
            item.recoveryReason ||
            item.receipt?.state === 'queued' ||
            item.receipt?.state === 'admitted' ||
            item.receipt?.state === 'recovery' ||
            item.receipt?.parentNotification === 'recovery',
        );
        const readingItems = new Map(pending.map((item) => [item.input.id, item]));
        const results = await Promise.all(
          pending.map(async (item) => {
            try {
              return {
                ...item,
                receipt: qualifyReceipt(
                  item.input,
                  await readWorkbenchMessage(item.input),
                  item.receipt,
                ),
                recoveryReason: undefined,
                unconfirmed: false,
              };
            } catch {
              return { ...item, unconfirmed: true };
            }
          }),
        );
        if (current.current !== key || epoch.current !== capturedEpoch) return;
        const updated = new Map(results.map((item) => [item.input.id, item]));
        items.current = items.current
          .filter((item) => !dismissedIds.current.has(item.input.id))
          .map((item) => {
            const result = updated.get(item.input.id);
            if (!result) return item;
            const changed = item !== readingItems.get(item.input.id);
            if (changed && result.unconfirmed) return item;
            try {
              const receipt =
                result.receipt && latestReceipt(item.input, result.receipt, item.receipt, changed);
              if (confirmed(receipt) && !result.unconfirmed) releaseInput(recoveryKey, item.input);
              return {
                ...result,
                receipt,
                intakeEntryId: item.intakeEntryId ?? result.intakeEntryId,
              };
            } catch {
              return { ...item, unconfirmed: true };
            }
          });
        const storageHealthy =
          retainedInputs(recoveryKey, projectPath, sessionId, expectedParentSessionId) !==
          undefined;
        const hasUnconfirmed = items.current.some((item) => item.unconfirmed);
        const canClearTransient = historyOk && sendFailureSeqRef.current === capturedFailureSeq;
        setProjection((previous) => ({
          ...previous,
          items: items.current,
          storageCorrupt: !storageHealthy,
          sendError: canClearTransient
            ? hasUnconfirmed
            : results.length > 0
              ? hasUnconfirmed
              : previous.sendError,
          ...(canClearTransient ? { targetUnavailable: false } : {}),
        }));
      } finally {
        if (current.current === key && epoch.current === capturedEpoch) {
          reading.current = false;
          setProjection((previous) => ({ ...previous, historyBusy: false }));
          if (refreshPending.current) {
            refreshPending.current = false;
            void refresh();
          }
        }
      }
    },
    [key, recoveryKey, projectPath, sessionId, expectedParentSessionId],
  );

  useEffect(() => {
    void refresh();
  }, [boundaryHint, running, refresh]);

  const send = useCallback(
    async (text: string, onPrepared?: (input: WorkbenchMessageInput) => void): Promise<boolean> => {
      if (
        !projectPath ||
        !sessionId ||
        !text.trim() ||
        current.current !== key ||
        submitting.current
      )
        return false;
      // An ambiguous previous send is reconciled by its original id, never duplicated.
      if (
        items.current.some(
          (item) =>
            item.input.text === text.trim() &&
            (item.unconfirmed ||
              item.recoveryReason ||
              item.receipt?.state === 'recovery' ||
              item.receipt?.parentNotification === 'recovery'),
        )
      )
        return false;
      const capturedEpoch = epoch.current;
      submitting.current = true;
      setProjection((previous) => ({
        ...previous,
        busy: true,
        sendError: false,
        targetUnavailable: false,
      }));
      let input: WorkbenchMessageInput | undefined;
      try {
        const target = await readWorkbenchTarget({ projectPath, sessionId });
        if (current.current !== key || epoch.current !== capturedEpoch) return false;
        if (!target) {
          sendFailureSeqRef.current += 1;
          setProjection((previous) => ({
            ...previous,
            items: items.current,
            sendError: true,
            targetUnavailable: true,
          }));
          return false;
        }
        if (expectedParentSessionId && target.parentSessionId !== expectedParentSessionId)
          throw new Error('workbench child parent mismatch');
        input = workbenchMessageInputSchema.parse({
          id: crypto.randomUUID(),
          target,
          text: text.trim(),
        });
        if (
          target.operation.projectPath !== projectPath ||
          target.operation.sessionId !== sessionId
        )
          throw new Error('workbench target owner mismatch');
        const retained = retainedInputs(
          recoveryKey,
          projectPath,
          sessionId,
          expectedParentSessionId,
        );
        if (!retained) throw new Error('workbench message recovery key invalid');
        if (retained.some((value) => value.text === input!.text)) return false;
        const next = [...retained, input];
        storage.set(recoveryKey, next);
        if (
          JSON.stringify(
            retainedInputs(recoveryKey, projectPath, sessionId, expectedParentSessionId),
          ) !== JSON.stringify(next)
        ) {
          input = undefined;
          throw new Error('workbench message recovery key unavailable');
        }
        const outgoing = { input, unconfirmed: true };
        items.current = [...items.current, outgoing];
        setProjection((previous) => ({ ...previous, items: items.current }));
        onPrepared?.(input);
        let receipt: WorkbenchMessageReceipt;
        try {
          receipt = qualifyReceipt(input, await sendWorkbenchMessage(input));
        } catch {
          receipt = qualifyReceipt(input, await readWorkbenchMessage(input));
        }
        if (current.current === key && epoch.current === capturedEpoch) {
          const existing = items.current.find((item) => item.input.id === input!.id);
          receipt = latestReceipt(
            input,
            receipt,
            existing?.receipt,
            !!existing?.receipt && existing !== outgoing,
          );
          items.current = items.current.map((item) =>
            item.input.id === input!.id
              ? { ...item, receipt, unconfirmed: false, recoveryReason: undefined }
              : item,
          );
          setProjection((previous) => ({ ...previous, items: items.current }));
        }
        if (confirmed(receipt)) releaseInput(recoveryKey, input);
        return confirmed(receipt);
      } catch {
        if (current.current === key && epoch.current === capturedEpoch) {
          sendFailureSeqRef.current += 1;
          setProjection((previous) => ({ ...previous, items: items.current, sendError: true }));
        }
        return false;
      } finally {
        if (current.current === key && epoch.current === capturedEpoch) {
          submitting.current = false;
          setProjection((previous) => ({ ...previous, busy: false }));
        }
      }
    },
    [key, recoveryKey, projectPath, sessionId, expectedParentSessionId],
  );

  const dismiss = useCallback(
    (item: WorkbenchOutgoingMessage) => {
      if (!projectPath || !sessionId || current.current !== key || submitting.current) return;
      releaseInput(recoveryKey, item.input);
      dismissedIds.current.add(item.input.id);
      writeDismissedIds(dismissedKey, dismissedIds.current);
      items.current = items.current.filter((entry) => entry.input.id !== item.input.id);
      setProjection((previous) => ({
        ...previous,
        items: items.current,
        sendError: items.current.some((entry) => entry.unconfirmed),
      }));
    },
    [key, recoveryKey, dismissedKey, projectPath, sessionId],
  );

  const cancel = useCallback(
    async (item: WorkbenchOutgoingMessage): Promise<WorkbenchMessageCancelOutcome> => {
      if (!projectPath || !sessionId || current.current !== key) return { status: 'failed' };
      if (submitting.current) return { status: 'failed' };
      if (item.receipt?.state === 'admitted' || item.receipt?.state === 'responded') {
        return { status: 'already-consumed' };
      }
      const isConfirmedRecoveryTerminal =
        !item.unconfirmed && !item.recoveryReason && item.receipt?.state === 'recovery';
      if (isConfirmedRecoveryTerminal) {
        dismiss(item);
        return { status: 'cancelled' };
      }
      const allowNotFoundDismiss = Boolean(item.unconfirmed || item.recoveryReason);
      if (cancellingRef.current.has(item.input.id)) return { status: 'failed' };
      const capturedEpoch = epoch.current;
      cancellingRef.current.add(item.input.id);
      setCancellingIds(new Set(cancellingRef.current));

      try {
        const result = await cancelWorkbenchMessage({
          projectPath,
          sessionId,
          messageId: item.input.id,
          ...(item.receipt?.submissionId ? { submissionId: item.receipt.submissionId } : {}),
        });
        if (current.current !== key || epoch.current !== capturedEpoch) {
          return { status: 'failed' };
        }
        if (
          result.cancelled ||
          result.reason === 'already-cancelled' ||
          (allowNotFoundDismiss && result.reason === 'not-found')
        ) {
          dismiss(item);
          return { status: 'cancelled' };
        }
        if (result.reason === 'already-consumed') {
          void refresh();
          return { status: 'already-consumed' };
        }
        void refresh();
        return { status: 'failed' };
      } catch {
        if (current.current === key && epoch.current === capturedEpoch) {
          void refresh();
        }
        return { status: 'failed' };
      } finally {
        cancellingRef.current.delete(item.input.id);
        if (current.current === key && epoch.current === capturedEpoch) {
          setCancellingIds(new Set(cancellingRef.current));
        }
      }
    },
    [key, projectPath, sessionId, dismiss, refresh],
  );

  const clearTransientError = useCallback(() => {
    const storageHealthy =
      !projectPath ||
      !sessionId ||
      retainedInputs(recoveryKey, projectPath, sessionId, expectedParentSessionId) !== undefined;
    const hasUnconfirmed = items.current.some((entry) => entry.unconfirmed);
    setProjection((previous) => {
      const nextStorageCorrupt = !storageHealthy;
      if (
        previous.storageCorrupt === nextStorageCorrupt &&
        previous.sendError === hasUnconfirmed &&
        !previous.targetUnavailable &&
        !previous.historyError
      ) {
        return previous;
      }
      return {
        ...previous,
        storageCorrupt: nextStorageCorrupt,
        sendError: hasUnconfirmed,
        targetUnavailable: false,
        historyError: false,
      };
    });
  }, [expectedParentSessionId, projectPath, recoveryKey, sessionId]);

  const prevRunningRef = useRef(running);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = running;
    if (wasRunning && !running) clearTransientError();
  }, [running, clearTransientError]);

  const dismissTargetUnavailable = useCallback(() => {
    setProjection((previous) =>
      previous.targetUnavailable
        ? {
            ...previous,
            targetUnavailable: false,
            sendError: items.current.some((entry) => entry.unconfirmed),
          }
        : previous,
    );
  }, []);

  return {
    send,
    refresh,
    dismiss,
    clearTransientError,
    dismissTargetUnavailable,
    cancel,
    loadMore: () => refresh(true),
    cancellingIds,
    items: projection.key === key ? projection.items : [],
    busy: projection.key === key && projection.busy,
    error: projection.key === key && (projection.storageCorrupt || projection.sendError),
    targetUnavailable: projection.key === key && projection.targetUnavailable,
    historyBusy: projection.key === key && projection.historyBusy,
    historyError: projection.key === key && projection.historyError,
    hasMore: projection.key === key && projection.hasMore,
  };
}
