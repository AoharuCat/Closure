import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeChainModelHistory,
  updateChainModelHistory,
} from '../src/runtime/chainModelHistory';
import { createSession, loadSession, getSession, evictSession } from '../src/agent/session';
import { persistSession, closeDb } from '../src/agent/persistence';
import { forkSession } from '../src/runtime/sessionTree';
import { rmBestEffort } from './rmBestEffort';
import type { ChainModelHistory, NativeDialoguePorts } from '@closure/shared-contracts';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeDb(root);
    rmBestEffort(root);
  }
});
function setup() {
  const projectPath = mkdtempSync(join(tmpdir(), 'native-chain-model-history-'));
  roots.push(projectPath);
  return createSession({ agentName: 'writer', projectPath });
}
function fact(
  session: ReturnType<typeof setup>,
  runId: string,
  status: string,
  modelId: string,
): ChainModelHistory {
  return {
    projectPath: session.projectPath,
    sessionId: session.id,
    runId,
    status,
    updatedAt: status === 'running' ? 10 : 20,
    modelSelections: [
      {
        runId,
        nodeId: 'draft-writer-agent',
        role: 'writer-draft',
        phase: 'writing',
        modelRef: { keyId: 'captured', modelId },
        source: 'native-frozen-selection',
      },
    ],
    modelFallbacks: [],
  };
}
describe('durable chain model presentation projection', () => {
  it('keeps pause and resume actual runs distinct and restores the final selection/fallback on first cold load', () => {
    const session = setup();
    const paused = fact(session, 'paused-run', 'paused', 'first');
    updateChainModelHistory(session, paused);
    persistSession(session);
    const resumed = fact(session, 'resumed-run', 'completed', 'second');
    resumed.modelFallbacks = [
      {
        runId: resumed.runId,
        nodeId: 'draft-writer-agent',
        role: 'writer-draft',
        phase: 'writing',
        from: paused.modelSelections[0]!.modelRef,
        to: resumed.modelSelections[0]!.modelRef,
        reason: 'provider unavailable',
        attempt: 1,
      },
    ];
    updateChainModelHistory(session, resumed);
    persistSession(session);
    // Evict only this owned projection; cold load reads disk with no host/provider.
    evictSession(session.id);
    expect(getSession(session.id)).toBeUndefined();
    const cold = loadSession(session.id, session.projectPath)!;
    expect(cold.chainModelHistory).toEqual([paused, resumed]);
    resumed.modelSelections[0]!.modelRef.modelId = 'mutable-current-setting';
    expect(cold.chainModelHistory![1]!.modelSelections[0]!.modelRef.modelId).toBe('second');
    expect(cold.chainModelHistory![1]!.updatedAt).toBe(20);
  });
  it('refuses foreign scope or mismatched run facts without altering a prior valid run', () => {
    const session = setup();
    const valid = fact(session, 'old-run', 'paused', 'old');
    updateChainModelHistory(session, valid);
    for (const invalid of [
      { ...valid, projectPath: join(session.projectPath, 'foreign') },
      { ...valid, sessionId: 'foreign' },
      { ...valid, runId: 'new-run' },
    ])
      expect(() => updateChainModelHistory(session, invalid)).toThrow(
        /scope-mismatch|run-facts-mismatch/,
      );
    expect(session.chainModelHistory).toEqual([valid]);
    updateChainModelHistory(session, { ...valid, status: 'running', updatedAt: 999 });
    expect(session.chainModelHistory).toEqual([valid]);
    expect(
      normalizeChainModelHistory([valid], {
        projectPath: session.projectPath,
        sessionId: 'branch',
      }),
    ).toEqual([]);
    expect(
      normalizeChainModelHistory([valid, valid], {
        projectPath: session.projectPath,
        sessionId: session.id,
      }),
    ).toEqual([]);
  });
  it('does not copy a parent latest projection to an exact earlier fork, even through a later spread/disk clone', async () => {
    const source = setup();
    source.messages = [
      {
        id: 'early',
        nativeEntryId: 'pi@7',
        role: 'assistant',
        content: 'early committed text',
        createdAt: 1,
      },
      {
        id: 'later',
        nativeEntryId: 'pi@9',
        role: 'assistant',
        content: 'later text',
        createdAt: 2,
      },
    ];
    const later = fact(source, 'parent-after-cutoff', 'completed', 'later-model');
    updateChainModelHistory(source, later);
    persistSession(source);
    const port: Pick<NativeDialoguePorts, 'forkNativeSession'> = {
      forkNativeSession: async (input) => ({
        status: 'ok',
        sessionId: input.targetSessionId,
        entryId: input.entryId,
      }),
    };
    const branch = await forkSession({
      sourceSessionId: source.id,
      nativeEntryId: 'pi@7',
      nativeDialogue: port as NativeDialoguePorts,
    });
    expect(branch.messages.map((message) => message.nativeEntryId)).toEqual(['pi@7']);
    expect(branch.chainModelHistory).toBeUndefined();
    // A consumer spread cannot make the parent's row a fact about this branch.
    persistSession({ ...branch, chainModelHistory: source.chainModelHistory });
    const file = join(
      branch.projectPath,
      `${WORKSPACE_DIRECTORY_NAME}/sessions`,
      `${branch.id}.meta.json`,
    );
    expect(JSON.parse(readFileSync(file, 'utf8')).chainModelHistory).toEqual([]);
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...raw, chainModelHistory: [later] }));
    evictSession(branch.id);
    expect(loadSession(branch.id, branch.projectPath)!.chainModelHistory).toEqual([]);
  });
});
