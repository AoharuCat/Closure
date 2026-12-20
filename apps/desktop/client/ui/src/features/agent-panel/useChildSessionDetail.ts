import { useEffect, useRef, useState } from 'react';
import type { ChainModelFallback, ChainModelHistory } from '@closure/shared-contracts';
import { fetchAgentSession, readAgentNativeHistory } from '../../shared/api/agent';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import {
  childMessageEntries,
  childScopedModelFallbacks,
  nativeChildEntries,
  type ReadonlyChildEntry,
} from './childInspectorData';

export type ChildSessionDetailState = {
  key: string;
  saved: ReadonlyChildEntry[];
  native: ReadonlyChildEntry[];
  loading: boolean;
  error: string | null;
  cursor?: string;
  conversationId?: string;
  history?: ChainModelHistory[];
};

/** Best-effort chain history of the parent chain; unreadable parents never fail the child read. */
async function readParentChainHistory(
  parentIds: readonly string[],
  projectPath: string,
): Promise<ChainModelHistory[] | undefined> {
  const lists = await Promise.all(
    parentIds.map((id) =>
      fetchAgentSession(id, projectPath)
        .then((parent) => (parent?.id === id ? parent.chainModelHistory : undefined))
        .catch(() => undefined),
    ),
  );
  if (lists.every((list) => list === undefined)) return undefined;
  return lists
    .flatMap((list) => list ?? [])
    .filter((item) => sameProjectPath(item.projectPath, projectPath));
}

export function useChildSessionDetail(params: {
  projectPath: string;
  parentSessionId: string;
  selectedId: string | null;
  selectedParent: string;
  selectedRole?: string;
  selectedUpdatedAt?: number;
  revision: number;
  t: (key: string) => string;
}): {
  currentDetail: ChildSessionDetailState | undefined;
  childFallbacks: ChainModelFallback[] | undefined;
  olderBusy: boolean;
  loadOlder: () => Promise<void>;
} {
  const {
    projectPath,
    parentSessionId,
    selectedId,
    selectedParent,
    selectedRole,
    selectedUpdatedAt,
    revision,
    t,
  } = params;
  const detailKey = JSON.stringify([projectPath, selectedParent, selectedId]);
  const [detail, setDetail] = useState<ChildSessionDetailState>({
    key: '',
    saved: [],
    native: [],
    loading: false,
    error: null,
  });
  const [olderBusy, setOlderBusy] = useState(false);
  const [parentChain, setParentChain] = useState<{ key: string; history?: ChainModelHistory[] }>({
    key: '',
  });
  const detailEpoch = useRef(0);
  const usedCursors = useRef(new Set<string>());

  useEffect(() => {
    if (!selectedId) return;
    const epoch = ++detailEpoch.current;
    usedCursors.current.clear();
    setOlderBusy(false);
    setDetail({ key: detailKey, saved: [], native: [], loading: true, error: null });
    void (async () => {
      let saved: ReadonlyChildEntry[] = [];
      let history: ChainModelHistory[] | undefined;
      try {
        const session = await fetchAgentSession(selectedId, projectPath);
        if (
          !session ||
          session.id !== selectedId ||
          session.sessionRole !== 'child' ||
          session.parentId !== selectedParent
        )
          throw new Error(t('agent.childRecordUnavailable'));
        if (detailEpoch.current !== epoch) return;
        history = session.chainModelHistory;
        saved = childMessageEntries(session.messages);
        setDetail({ key: detailKey, saved, native: [], loading: true, error: null, history });
        // Child sessions do not hydrate chain history; chain runs are recorded on the parent side.
        if (!history?.length)
          void readParentChainHistory(
            [...new Set([selectedParent, parentSessionId])],
            projectPath,
          ).then((parentHistory) => {
            if (detailEpoch.current === epoch)
              setParentChain({ key: detailKey, history: parentHistory });
          });
        // A JSON presentation must not suppress the original native history and paging.
        const native = await readAgentNativeHistory(selectedId);
        if (detailEpoch.current !== epoch) return;
        if (native.status !== 'ok' || native.sessionId !== selectedId || !native.conversationId)
          throw new Error(t('agent.childRecordUnavailable'));
        setDetail({
          key: detailKey,
          saved,
          native: nativeChildEntries(native.entries),
          loading: false,
          error: null,
          cursor: native.nextCursor,
          conversationId: native.conversationId,
          history,
        });
      } catch (cause) {
        if (detailEpoch.current === epoch)
          setDetail({
            key: detailKey,
            saved,
            native: [],
            loading: false,
            error: cause instanceof Error ? cause.message : String(cause),
            history,
          });
      }
    })();
    return () => {
      detailEpoch.current += 1;
    };
  }, [selectedId, selectedParent, parentSessionId, detailKey, projectPath, revision, t]);

  const loadOlder = async () => {
    const cursor = detail.cursor;
    if (!selectedId || olderBusy || detail.key !== detailKey || !cursor || !detail.conversationId)
      return;
    const epoch = detailEpoch.current;
    const conversationId = detail.conversationId;
    setOlderBusy(true);
    try {
      const page = await readAgentNativeHistory(selectedId, cursor);
      if (detailEpoch.current !== epoch) return;
      if (
        page.status !== 'ok' ||
        page.sessionId !== selectedId ||
        page.conversationId !== conversationId ||
        page.nextCursor === cursor ||
        (page.nextCursor !== undefined && usedCursors.current.has(page.nextCursor))
      )
        throw new Error(t('agent.childRecordUnavailable'));
      usedCursors.current.add(cursor);
      setDetail((current) => {
        if (current.key !== detailKey) return current;
        const seen = new Set(current.native.map((entry) => entry.id));
        return {
          ...current,
          error: null,
          native: [
            ...nativeChildEntries(page.entries).filter((entry) => !seen.has(entry.id)),
            ...current.native,
          ],
          cursor: page.nextCursor,
        };
      });
    } catch (cause) {
      if (detailEpoch.current === epoch)
        setDetail((current) => ({
          ...current,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
    } finally {
      if (detailEpoch.current === epoch) setOlderBusy(false);
    }
  };

  const currentDetail = detail.key === detailKey ? detail : undefined;
  const childFallbacks = currentDetail
    ? childScopedModelFallbacks(
        { role: selectedRole, updatedAt: selectedUpdatedAt },
        currentDetail.history,
        parentChain.key === detailKey ? parentChain.history : undefined,
      )
    : undefined;

  return { currentDetail, childFallbacks, olderBusy, loadOlder };
}
