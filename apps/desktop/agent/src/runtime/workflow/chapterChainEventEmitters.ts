import { getSession, loadSession } from '../../agent/session';
import { loadSessionMeta } from '../../agent/persistence';
import { updateChainModelHistory } from '../chainModelHistory';
import { readNativeChapterModelFacts } from '../../nodes/native-chapter-operation';
import {
  blockedChainNodeArtifactLine,
  chainNodeArtifactRoleOf,
  emitChainNodeArtifactFor,
  type ChainNodeArtifactEmit,
} from '../../nodes/chain-node-artifact';
import { type RunSnapshot } from '../../contracts/run';
import {
  type ChainNodeDonePauseKind,
  type ChainToolEventData,
  type ModelFallbackEventData,
} from '../../types';
import { nextChainNodeSeq, peekChainNodeSeq, persistSession } from './eventsAndGuards';

export interface ChapterChainEventEmitterState {
  chainRunId: string | undefined;
  chainHistoryArtifacts: Record<string, unknown> | undefined;
  chainHistoryProjectPath: string | undefined;
}

const MAX_SENTINEL_ERROR_LENGTH = 240;

/** Format a concise, single-line, secret-redacted error summary for sentinel error frames. */
export function formatConciseSentinelError(err: unknown): string | undefined {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '');
  const firstLine = raw
    .split(/\r?\n/)[0]
    ?.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
    .replace(/\bcsv1:[A-Za-z0-9+/=._-]+/g, 'csv1:[REDACTED]')
    .trim();
  if (!firstLine) return undefined;
  return firstLine.length > MAX_SENTINEL_ERROR_LENGTH
    ? `${firstLine.slice(0, MAX_SENTINEL_ERROR_LENGTH - 1)}…`
    : firstLine;
}

export function createChapterChainEventEmitters(
  parentSessionId: string,
  emitChainEvent: ((event: any) => void) | undefined,
  state: ChapterChainEventEmitterState,
) {
  const persistChainModelHistory = (runId: string | undefined, status = 'running'): void => {
    if (!runId || !state.chainHistoryArtifacts || !state.chainHistoryProjectPath) return;
    let owner = getSession(parentSessionId);
    if (!owner) {
      // Display projection may outlive the LRU entry; reload only this original persisted owner.
      try {
        const saved = loadSessionMeta(state.chainHistoryProjectPath, parentSessionId);
        if (
          !saved ||
          saved.id !== parentSessionId ||
          saved.projectPath !== state.chainHistoryProjectPath ||
          typeof saved.agentName !== 'string' ||
          !saved.agentName ||
          typeof saved.status !== 'string' ||
          !Array.isArray(saved.children) ||
          !saved.children.every((id) => typeof id === 'string') ||
          !Number.isFinite(saved.createdAt) ||
          !Number.isFinite(saved.updatedAt)
        ) {
          throw new Error('chain-model-history:owner-unavailable');
        }
        owner = loadSession(parentSessionId, state.chainHistoryProjectPath);
      } catch {
        throw new Error('chain-model-history:owner-unavailable');
      }
    }
    if (
      !owner ||
      owner.id !== parentSessionId ||
      owner.projectPath !== state.chainHistoryProjectPath
    ) {
      throw new Error('chain-model-history:owner-unavailable');
    }
    const facts = readNativeChapterModelFacts(state.chainHistoryArtifacts);
    updateChainModelHistory(owner, {
      projectPath: state.chainHistoryProjectPath,
      sessionId: parentSessionId,
      runId,
      status,
      updatedAt: Date.now(),
      modelSelections: facts.modelSelections.filter((fact) => fact.runId === runId),
      modelFallbacks: facts.modelFallbacks.filter((fact) => fact.runId === runId),
    });
    persistSession(owner);
  };

  const runSeqCache = new Map<string, number>();
  const runSeqAssigned = new Set<string>();

  const onNodeDelta = emitChainEvent
    ? (data: {
        nodeId: string;
        role: string;
        phase?: string;
        channel?: 'text' | 'reasoning';
        messageId: string;
        delta: string;
      }) => {
        if (!runSeqAssigned.has(data.nodeId)) {
          runSeqAssigned.add(data.nodeId);
          runSeqCache.set(data.nodeId, nextChainNodeSeq(parentSessionId, data.nodeId));
        }
        emitChainEvent({
          type: 'chain-delta',
          data: {
            ...data,
            ...(state.chainRunId ? { runId: state.chainRunId } : {}),
            seq: runSeqCache.get(data.nodeId) ?? 0,
          },
        });
      }
    : undefined;

  const onNodeDone = emitChainEvent
    ? (
        nodeId: string,
        status: string,
        pauseKind?: ChainNodeDonePauseKind,
        meta?: { error?: string; phaseLabel?: string },
      ) => {
        emitChainEvent({
          type: 'chain-node-done',
          data: {
            nodeId,
            status,
            ...(state.chainRunId ? { runId: state.chainRunId } : {}),
            ...(pauseKind === undefined ? {} : { pauseKind }),
            ...(meta?.error !== undefined ? { error: meta.error } : {}),
            ...(meta?.phaseLabel !== undefined ? { phaseLabel: meta.phaseLabel } : {}),
          },
        });
      }
    : undefined;

  const onChainModelFallback = emitChainEvent
    ? (data: ModelFallbackEventData) => {
        persistChainModelHistory(data.runId ?? state.chainRunId);
        emitChainEvent({
          type: 'model-fallback',
          data: {
            ...data,
            ...((data.runId ?? state.chainRunId) ? { runId: data.runId ?? state.chainRunId } : {}),
          },
        });
      }
    : undefined;

  const onChainToolCall = emitChainEvent
    ? (data: ChainToolEventData) => {
        emitChainEvent({
          type: 'chain-tool',
          data: {
            ...data,
            ...((data.runId ?? state.chainRunId) ? { runId: data.runId ?? state.chainRunId } : {}),
          },
        });
      }
    : undefined;

  const onNodeArtifact: ChainNodeArtifactEmit | undefined = emitChainEvent
    ? (data) => {
        emitChainEvent({
          type: 'chain-node-artifact',
          data: {
            ...data,
            ...(state.chainRunId ? { runId: state.chainRunId } : {}),
            seq: peekChainNodeSeq(parentSessionId, data.nodeId),
          },
        });
      }
    : undefined;

  const onNodeBlocked = emitChainEvent
    ? (nodeId: string, message: string) => {
        emitChainEvent({
          type: 'chain-node-artifact',
          data: {
            nodeId,
            role: chainNodeArtifactRoleOf(nodeId),
            ...(state.chainRunId ? { runId: state.chainRunId } : {}),
            seq: peekChainNodeSeq(parentSessionId, nodeId),
            summary: blockedChainNodeArtifactLine(message),
          },
        });
      }
    : undefined;

  const onVerdictOverwritten =
    emitChainEvent && onNodeArtifact
      ? (nodeId: string, run: RunSnapshot, result: { stateKey: string; artifact: unknown }) => {
          emitChainNodeArtifactFor(nodeId, run, result, onNodeArtifact);
        }
      : undefined;

  return {
    persistChainModelHistory,
    onNodeDelta,
    onNodeDone,
    onChainModelFallback,
    onChainToolCall,
    onNodeArtifact,
    onNodeBlocked,
    onVerdictOverwritten,
  };
}
