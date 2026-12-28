import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelRef } from '@closure/shared-contracts';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://plan-supersede.invalid',
      apiKey: 'synthetic-only',
    }),
    handleGenerateText: () => {
      throw new Error('unowned transport forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('unowned transport forbidden');
    },
  })),
);

import { setTaskSlotResolver } from '@closure/desktop-agent';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { isPreDraftPlanningLoopEscalateSnapshot } from '../../main/runtime/piDurable/dialogueHost/ports/preDraftPlanPauseSupersede';
import { createPlanPauseSupersedeFixture } from './fixtures/planPauseSupersedeFixture';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  _setModelConfigDirForTest(null);
  setTaskSlotResolver(undefined);
});

describe('pre-draft planning-loop ESCALATE checkpoint superseding', () => {
  it('predicate strictly accepts pre-draft brief-reviewer ESCALATE and rejects post-draft or non-escalate pauses', () => {
    expect(
      isPreDraftPlanningLoopEscalateSnapshot({
        status: 'paused',
        currentNodeId: 'brief-reviewer-node',
        escalatePause: true,
        completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
        artifacts: { plan_review: { verdict: 'escalate' } },
      }),
    ).toBe(true);
    expect(
      isPreDraftPlanningLoopEscalateSnapshot({
        status: 'paused',
        currentNodeId: 'brief-reviewer-node',
        completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
        artifacts: { plan_review: { verdict: 'pass' } },
      }),
    ).toBe(false);
    expect(
      isPreDraftPlanningLoopEscalateSnapshot({
        status: 'paused',
        currentNodeId: 'brief-reviewer-node',
        escalatePause: true,
        completedNodes: ['brief-reviewer-node', 'draft-writer-agent'],
        artifacts: { plan_review: { verdict: 'escalate' }, 'draft.initial': { text: '已有草稿' } },
      }),
    ).toBe(false);
    expect(
      isPreDraftPlanningLoopEscalateSnapshot({
        status: 'paused',
        currentNodeId: 'route-agent',
        escalatePause: true,
        completedNodes: ['draft-writer-agent', 'route-agent'],
        artifacts: { 'draft.initial': { text: '已有草稿' } },
      }),
    ).toBe(false);
  });

  it('supersedes pre-draft ESCALATE pause after outline edit (next-turn), cancels only child, keeps parent active', async () => {
    const f = await createPlanPauseSupersedeFixture(cleanup, { verdict: 'escalate' });
    let first: Awaited<ReturnType<typeof f.runChain>> | undefined;
    await f.runTurn('turn-1-escalate', async (author) => {
      expect(
        await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
          sessionId: f.parent.id,
          ...author,
        }),
      ).toBeUndefined();
      first = await f.runChain(author, 'Initial outline');
      return 'Paused at brief-reviewer ESCALATE.';
    });
    expect(first?.status).toBe('paused');
    const pausedCur = f.readCurrent()!;
    const oldOp = f.readLatestOp();

    const updatedDoc = createEmptyProjectDocument('Plan Supersede Revised');
    updatedDoc.meta.version += 1;
    saveProject(f.projectPath, updatedDoc);

    let cont: unknown = 'unset';
    let second: Awaited<ReturnType<typeof f.runChain>> | undefined;
    await f.runTurn('turn-2-after-edit', async (author) => {
      cont = await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
        sessionId: f.parent.id,
        ...author,
      });
      second = await f.runChain(author, 'Revised outline');
      return 'Fresh chain started.';
    });
    expect(cont).toBeUndefined();
    expect(second?.status).toBe('paused');
    expect(second?.errors ?? []).toEqual([]);
    expect(second?.runId).not.toBe(pausedCur.run_id);
    expect(f.readCancelled(oldOp.sessionId)).toBe(1);
    expect(f.readCancelled(f.parent.id)).toBe(0);
  });

  it('supports same-turn write_chapter retry after brief-reviewer ESCALATE without input-order-invalid', async () => {
    const f = await createPlanPauseSupersedeFixture(cleanup, {
      verdict: 'escalate',
      sameTurnRetry: true,
    });
    let calls = 0;
    const continuations: unknown[] = [];
    const runIds: string[] = [];
    await f.runTurn('turn-same-turn-retry', async (author) => {
      calls += 1;
      continuations.push(
        await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
          sessionId: f.parent.id,
          ...author,
        }),
      );
      const summary = await f.runChain(author, `Attempt ${calls}`);
      expect(summary.status).toBe('paused');
      expect(summary.errors ?? []).toEqual([]);
      expect(summary.runId).toBeTruthy();
      runIds.push(summary.runId!);
      return `Attempt ${calls} paused.`;
    });
    expect(calls).toBe(2);
    expect(continuations).toEqual([undefined, undefined]);
    expect(runIds[0]).not.toBe(runIds[1]);
  });

  it('keeps non-escalate brief pause fail-closed after outline edit', async () => {
    const f = await createPlanPauseSupersedeFixture(cleanup, { verdict: 'pass' });
    let first: Awaited<ReturnType<typeof f.runChain>> | undefined;
    await f.runTurn('turn-1-non-escalate', async (author) => {
      first = await f.runChain(author, 'Non-escalate pause', ['brief']);
      return 'Paused at non-escalate brief checkpoint.';
    });
    expect(first?.status).toBe('paused');
    const pausedCur = f.readCurrent()!;

    const updatedDoc = createEmptyProjectDocument('Plan Non-Escalate Revised');
    updatedDoc.meta.version += 1;
    saveProject(f.projectPath, updatedDoc);

    let caught: unknown;
    await f.runTurn('turn-2-non-escalate-refused', async (author) => {
      try {
        await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
          sessionId: f.parent.id,
          ...author,
        });
      } catch (err) {
        caught = err;
      }
      return 'Refused.';
    });
    expect(caught).toBeInstanceOf(Error);
    expect(f.readCurrent()?.status).toBe('paused');
    expect(f.readCurrent()?.run_id).toBe(pausedCur.run_id);
  });
});
