import { expect, it } from 'vitest';
import {
  currentChapterReviewSchema,
  incompleteChapterOutputSchema,
} from '../../../../packages/shared-contracts/src/contracts/chapter-review-presentation';
import { summarizeRunSnapshot } from '../src/runtime/chainRunner';
import type { RunSnapshot } from '../src/contracts/run';

it.each([false, true])(
  'retained output presentation keeps the same checkpoint and prior complete draft distinct (%s)',
  (previous) => {
    const draft = { title: 'Earlier complete draft', text: 'Earlier complete text.', wordCount: 3 };
    const snapshot: RunSnapshot = {
      runId: 'current-run',
      projectPath: '/current-project',
      status: 'paused',
      currentNodeId: 'draft-writer-agent',
      completedNodes: ['brief-compiler-node'],
      pendingNodes: ['draft-writer-agent'],
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      artifacts: {
        'draft.continuation': {
          version: 1,
          status: 'incomplete',
          rawContent: '{"text":"Retained unfinished bytes',
          stablePrefix: 'private prompt',
          roundsUsed: 1,
          roundLimit: 50,
          continuation: {
            turnSequence: 2,
            predecessor: {
              sessionId: 'private-native-session',
              requestId: 'private-native-request',
            },
          },
        },
        ...(previous ? { 'draft.initial': draft } : {}),
      },
    };
    const before = structuredClone(snapshot);
    const summary = summarizeRunSnapshot(snapshot, { pausedStage: 'draft' });
    expect(summary.incompleteOutput).toEqual({
      reason: 'output-limit',
      rawContent: '{"text":"Retained unfinished bytes',
      ...(previous ? { previousCompleteDraft: draft } : {}),
    });
    expect(summary.draftContent).toBe(previous ? draft.text : undefined);
    expect(snapshot).toEqual(before);
    expect(summary.chapter_accept).toBeUndefined();
    const presentation = currentChapterReviewSchema.parse({
      projectPath: snapshot.projectPath,
      sessionId: 'current-owner',
      chapterId: 'current-chapter',
      runId: summary.runId,
      revision: 4,
      snapshotHash: 'a'.repeat(64),
      at: 12,
      summary: {
        runId: summary.runId,
        pausedStage: summary.pausedStage,
        incompleteOutput: summary.incompleteOutput,
      },
    });
    expect(presentation.summary).toMatchObject({
      runId: 'current-run',
      incompleteOutput: summary.incompleteOutput,
    });
    expect(JSON.stringify(presentation)).not.toMatch(
      /private-native|private prompt|turnSequence|predecessor/,
    );
    expect(
      incompleteChapterOutputSchema.safeParse({
        ...summary.incompleteOutput,
        predecessor: { sessionId: 'forged' },
      }).success,
    ).toBe(false);
    snapshot.status = 'completed';
    expect(summarizeRunSnapshot(snapshot).incompleteOutput).toBeUndefined();
    snapshot.status = 'paused';
    (snapshot.artifacts['draft.continuation'] as { status: string }).status = 'completed';
    expect(
      summarizeRunSnapshot(snapshot, { pausedStage: 'final' }).incompleteOutput,
    ).toBeUndefined();
  },
);
