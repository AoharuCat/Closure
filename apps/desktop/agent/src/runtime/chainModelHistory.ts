import path from 'node:path';
import {
  chainModelHistorySchema,
  foldPathForDenyOrKey,
  type ChainModelHistory,
} from '@closure/shared-contracts';
import type { SessionState } from '../types';

function projectKey(value: string): string {
  return foldPathForDenyOrKey(path.resolve(value));
}

/** A cold presentation read. It never opens a native host or returns a grant. */
export function normalizeChainModelHistory(
  value: unknown,
  scope: { projectPath: string; sessionId: string },
): ChainModelHistory[] {
  if (!Array.isArray(value)) return [];
  const rows = value.flatMap((item) => {
    const parsed = chainModelHistorySchema.safeParse(item);
    if (!parsed.success) return [];
    const fact = parsed.data;
    if (
      fact.sessionId !== scope.sessionId ||
      projectKey(fact.projectPath) !== projectKey(scope.projectPath) ||
      fact.modelSelections.some((model) => model.runId !== fact.runId) ||
      fact.modelFallbacks.some((model) => model.runId !== fact.runId)
    )
      return [];
    return [structuredClone(fact)];
  });
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.runId, (counts.get(row.runId) ?? 0) + 1);
  return rows.filter((row) => counts.get(row.runId) === 1);
}

/** Called only with facts from the main-normalized native chapter callbacks/snapshot. */
export function updateChainModelHistory(session: SessionState, fact: ChainModelHistory): void {
  if (
    fact.sessionId !== session.id ||
    projectKey(fact.projectPath) !== projectKey(session.projectPath)
  )
    throw new Error('chain-model-history:scope-mismatch');
  const qualified = normalizeChainModelHistory([fact], {
    projectPath: session.projectPath,
    sessionId: session.id,
  });
  if (qualified.length !== 1) throw new Error('chain-model-history:run-facts-mismatch');
  const existing = normalizeChainModelHistory(session.chainModelHistory, {
    projectPath: session.projectPath,
    sessionId: session.id,
  });
  const index = existing.findIndex((row) => row.runId === fact.runId);
  // A late projection cannot restart the elapsed clock of a finished/paused run.
  if (index !== -1 && existing[index]!.status !== 'running' && fact.status === 'running') return;
  if (index === -1) existing.push(qualified[0]!);
  else existing[index] = qualified[0]!;
  session.chainModelHistory = existing;
}
