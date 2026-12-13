import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS,
  type FocusedRepairCommitResult,
  type FocusedRepairErrorCode,
  type FocusedRepairPreviewResult,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { commitFocusedRepair, previewFocusedRepair, undoFocusedRepair } from './focusedRepairApi';

export type FocusedRepairPhase =
  | 'idle'
  | 'previewing'
  | 'preview_ready'
  | 'committing'
  | 'committed'
  | 'undoing'
  | 'undone';

export type FocusedRepairProposal = Extract<FocusedRepairPreviewResult, { ok: true }>;
export type FocusedRepairCommitted = Extract<FocusedRepairCommitResult, { ok: true }>;

export interface FocusedRepairErrorState {
  readonly code: FocusedRepairErrorCode | 'unknown';
  readonly reason?: string;
  readonly diagnostics?: readonly string[];
}

export interface UseFocusedRepairControllerOptions {
  readonly projectPath: string | undefined;
  readonly projectId: string | undefined;
  readonly chapterId: string | undefined;
  readonly isSandbox: boolean;
  readonly onWorldMutated?: () => void;
}

interface ScopeSnapshot {
  readonly projectPath: string | undefined;
  readonly projectId: string | undefined;
  readonly projectOpenEpoch: number;
  readonly chapterId: string | undefined;
  readonly storeProjectPath: string | undefined;
  readonly storeProjectId: string | undefined;
}

const PROPOSAL_INVALIDATING_ERRORS = new Set<FocusedRepairErrorCode>([
  'cas_conflict',
  'proposal_expired',
  'proposal_not_found',
]);

const UNDO_INVALIDATING_ERRORS = new Set<FocusedRepairErrorCode>([
  'undo_cas_conflict',
  'undo_not_found',
]);

export function useFocusedRepairController({
  projectPath,
  projectId,
  chapterId,
  isSandbox,
  onWorldMutated,
}: UseFocusedRepairControllerOptions) {
  const projectOpenEpoch = useAppStore((s) => s.projectOpenEpoch);

  const [instruction, setInstructionState] = useState('');
  const [phase, setPhase] = useState<FocusedRepairPhase>('idle');
  const [proposal, setProposal] = useState<FocusedRepairProposal | null>(null);
  const [selectedDiffIds, setSelectedDiffIds] = useState<string[]>([]);
  const [committed, setCommitted] = useState<FocusedRepairCommitted | null>(null);
  const [error, setError] = useState<FocusedRepairErrorState | null>(null);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const scopeRef = useRef({ projectPath, projectId, projectOpenEpoch, chapterId });
  scopeRef.current = { projectPath, projectId, projectOpenEpoch, chapterId };

  const onWorldMutatedRef = useRef(onWorldMutated);
  onWorldMutatedRef.current = onWorldMutated;

  const resetLocalState = useCallback((clearDraft: boolean) => {
    reqSeqRef.current += 1;
    if (!mountedRef.current) return;
    if (clearDraft) {
      setInstructionState('');
    }
    setPhase('idle');
    setProposal(null);
    setSelectedDiffIds([]);
    setCommitted(null);
    setError(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    resetLocalState(true);
  }, [projectPath, projectId, projectOpenEpoch, chapterId, resetLocalState]);

  // Synchronously invalidate in-flight requests on store-level project switches (including A -> B -> A).
  useEffect(() => {
    let prevPath = useAppStore.getState().currentProject?.path;
    let prevProjectId = useAppStore.getState().currentProject?.projectId;
    let prevEpoch = useAppStore.getState().projectOpenEpoch;
    return useAppStore.subscribe((state) => {
      const nextPath = state.currentProject?.path;
      const nextProjectId = state.currentProject?.projectId;
      const nextEpoch = state.projectOpenEpoch;
      const changed =
        !sameProjectPath(prevPath, nextPath) ||
        prevProjectId !== nextProjectId ||
        prevEpoch !== nextEpoch;
      prevPath = nextPath;
      prevProjectId = nextProjectId;
      prevEpoch = nextEpoch;
      if (changed) {
        resetLocalState(true);
      }
    });
  }, [resetLocalState]);

  const captureScope = useCallback((): ScopeSnapshot => {
    const storeState = useAppStore.getState();
    return {
      projectPath: scopeRef.current.projectPath,
      projectId: scopeRef.current.projectId,
      projectOpenEpoch: scopeRef.current.projectOpenEpoch,
      chapterId: scopeRef.current.chapterId,
      storeProjectPath: storeState.currentProject?.path,
      storeProjectId: storeState.currentProject?.projectId,
    };
  }, []);

  const isRequestCurrent = useCallback((seq: number, captured: ScopeSnapshot): boolean => {
    if (!mountedRef.current || reqSeqRef.current !== seq) return false;
    const cur = scopeRef.current;
    if (
      cur.chapterId !== captured.chapterId ||
      cur.projectId !== captured.projectId ||
      cur.projectOpenEpoch !== captured.projectOpenEpoch ||
      !sameProjectPath(cur.projectPath, captured.projectPath)
    ) {
      return false;
    }
    const storeState = useAppStore.getState();
    return (
      storeState.projectOpenEpoch === captured.projectOpenEpoch &&
      storeState.currentProject?.projectId === captured.storeProjectId &&
      sameProjectPath(storeState.currentProject?.path, captured.storeProjectPath)
    );
  }, []);

  const setInstruction = useCallback((next: string) => {
    const bounded = next.slice(0, FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS);
    setInstructionState(bounded);
    setPhase((prev) => (prev === 'undone' ? 'idle' : prev));
  }, []);

  const toggleDiff = useCallback((diffId: string) => {
    setSelectedDiffIds((prev) =>
      prev.includes(diffId) ? prev.filter((item) => item !== diffId) : [...prev, diffId],
    );
  }, []);

  const cancelPreview = useCallback(() => {
    resetLocalState(false);
  }, [resetLocalState]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const runPreview = useCallback(async () => {
    if (isSandbox) {
      setError({ code: 'sandbox_blocked' });
      return;
    }
    const trimmed = instruction.trim();
    if (!projectPath || !chapterId || !trimmed) return;
    const captured = captureScope();
    const seq = ++reqSeqRef.current;
    setPhase('previewing');
    setError(null);
    setProposal(null);
    setSelectedDiffIds([]);
    setCommitted(null);
    try {
      const result = await previewFocusedRepair({
        projectPath,
        chapterId,
        instruction: trimmed,
      });
      if (!isRequestCurrent(seq, captured)) return;
      if (result.ok) {
        setProposal(result);
        setSelectedDiffIds(result.diffs.map((entry) => entry.id));
        setPhase('preview_ready');
        setError(null);
      } else {
        setError({
          code: result.code,
          reason: result.reason,
          diagnostics: result.diagnostics,
        });
        setPhase('idle');
      }
    } catch {
      if (!isRequestCurrent(seq, captured)) return;
      setError({ code: 'unknown' });
      setPhase('idle');
    }
  }, [captureScope, chapterId, instruction, isRequestCurrent, isSandbox, projectPath]);

  const runCommit = useCallback(async () => {
    if (isSandbox) {
      setError({ code: 'sandbox_blocked' });
      return;
    }
    if (!projectPath || !proposal || selectedDiffIds.length === 0) return;
    const captured = captureScope();
    const seq = ++reqSeqRef.current;
    setPhase('committing');
    setError(null);
    try {
      const result = await commitFocusedRepair({
        projectPath,
        proposalId: proposal.proposalId,
        expectedBaseWorldSha256: proposal.baseWorldSha256,
        selectedDiffIds: [...selectedDiffIds],
      });
      if (!isRequestCurrent(seq, captured)) return;
      if (result.ok) {
        setCommitted(result);
        setProposal(null);
        setSelectedDiffIds([]);
        setPhase('committed');
        setError(null);
        onWorldMutatedRef.current?.();
      } else {
        setError({ code: result.code, reason: result.reason });
        if (PROPOSAL_INVALIDATING_ERRORS.has(result.code)) {
          setProposal(null);
          setSelectedDiffIds([]);
          setPhase('idle');
        } else {
          setPhase('preview_ready');
        }
      }
    } catch {
      if (!isRequestCurrent(seq, captured)) return;
      setError({ code: 'unknown' });
      setPhase('preview_ready');
    }
  }, [captureScope, isRequestCurrent, isSandbox, projectPath, proposal, selectedDiffIds]);

  const runUndo = useCallback(async () => {
    if (isSandbox) {
      setError({ code: 'sandbox_blocked' });
      return;
    }
    if (!projectPath || !committed) return;
    const captured = captureScope();
    const seq = ++reqSeqRef.current;
    setPhase('undoing');
    setError(null);
    try {
      const result = await undoFocusedRepair({
        projectPath,
        undoToken: committed.undoToken,
        expectedAfterWorldSha256: committed.afterWorldSha256,
      });
      if (!isRequestCurrent(seq, captured)) return;
      if (result.ok) {
        setCommitted(null);
        setPhase('undone');
        setError(null);
        onWorldMutatedRef.current?.();
      } else {
        setError({ code: result.code, reason: result.reason });
        if (UNDO_INVALIDATING_ERRORS.has(result.code)) {
          setCommitted(null);
          setPhase('idle');
        } else {
          setPhase('committed');
        }
      }
    } catch {
      if (!isRequestCurrent(seq, captured)) return;
      setError({ code: 'unknown' });
      setPhase('committed');
    }
  }, [captureScope, committed, isRequestCurrent, isSandbox, projectPath]);

  const isBusy = phase === 'previewing' || phase === 'committing' || phase === 'undoing';

  return {
    instruction,
    phase,
    proposal,
    selectedDiffIds,
    committed,
    error,
    isBusy,
    setInstruction,
    toggleDiff,
    cancelPreview,
    clearError,
    runPreview,
    runCommit,
    runUndo,
  };
}
