import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FEEDBACK_LEDGER_ARTIFACT_KEYS } from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import type { ToolContext, ToolResult } from '../src/types';

// Context-carrier unit seam only; there is deliberately no native original or approval here.
const seams = vi.hoisted(() => ({
  current: vi.fn(),
  scope: vi.fn(),
  execute: vi.fn(),
  get: vi.fn(),
}));
vi.mock('../src/nodes/native-chapter-operation', () => ({
  currentNativeChapterOperation: seams.current,
}));
vi.mock('../src/runtime/chainNodeScope', () => ({ currentChainNodeScope: seams.scope }));
vi.mock('../src/gateway', () => ({ executeChainToolCall: seams.execute }));
vi.mock('../src/tool/registry', () => ({ registry: { get: seams.get } }));
import { createFeedbackLedgerNode } from '../src/nodes/feedback-ledger-node';

function run(): RunSnapshot {
  return {
    runId: 'unit-run',
    projectPath: '/unit-no-io-project',
    status: 'running',
    currentNodeId: 'feedback-ledger-node',
    completedNodes: [],
    pendingNodes: [],
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    artifacts: {
      chapter_brief_input: { episodeId: 'unit-episode' },
      ...Object.fromEntries(FEEDBACK_LEDGER_ARTIFACT_KEYS.map((key) => [key, { from: key }])),
    },
  };
}
function published(): ToolResult {
  return { title: 'unit-result', output: 'unit-applied', metadata: { ok: true } };
}
beforeEach(() => {
  vi.clearAllMocks();
  seams.scope.mockReturnValue({ effectSessionId: 'unit-real-carrier' });
  seams.get.mockReturnValue({ id: 'feedback_ledger_write' });
  seams.execute.mockResolvedValue(published());
});

describe('feedback ledger node result truth', () => {
  it('passes the operation-owned read context and exact artifact payload without replacing abort', async () => {
    const controller = new AbortController();
    const context: ToolContext = {
      projectPath: '/unit-no-io-project',
      sessionId: 'unit-real-carrier',
      abort: controller.signal,
    };
    const readToolContext = vi.fn(() => context);
    seams.current.mockReturnValue({ projectPath: context.projectPath, readToolContext });
    const input = run();
    const result = await createFeedbackLedgerNode().run({ run: input, requirement: '' });
    expect(seams.execute).toHaveBeenCalledTimes(3);
    for (const [call] of seams.execute.mock.calls) {
      expect(call.ctx).toMatchObject(context);
      expect(call.ctx.abort).toBe(controller.signal);
      expect(call.params.payload).toBe(input.artifacts[call.params.artifactKey]);
      expect(call.params.episodeId).toBe('unit-episode');
    }
    expect(result.artifact).toMatchObject({
      written: [...FEEDBACK_LEDGER_ARTIFACT_KEYS],
      failed: [],
      unknown: [],
    });
  });

  it('retains the other successful keys when a nonthrowing handler reports ok:false', async () => {
    seams.current.mockReturnValue({
      projectPath: '/unit-no-io-project',
      readToolContext: () => ({}),
    });
    seams.execute
      .mockResolvedValueOnce(published())
      .mockResolvedValueOnce({
        title: 'refused',
        output: 'repository unavailable',
        metadata: { ok: false, reason: 'write_failed' },
      })
      .mockResolvedValueOnce(published());
    const result = await createFeedbackLedgerNode().run({ run: run(), requirement: '' });
    expect(result.artifact).toMatchObject({
      written: ['review.latest', 'completeness_verify_result'],
      failed: [
        {
          artifactKey: 'emotion_verify_result',
          reason: 'feedback-ledger-write-not-confirmed:write_failed',
        },
      ],
    });
  });

  it('records UNKNOWN separately from written after settlement uncertainty', async () => {
    seams.current.mockReturnValue({
      projectPath: '/unit-no-io-project',
      readToolContext: () => ({}),
    });
    seams.execute.mockResolvedValue({
      title: 'uncertain',
      output: 'upsert applied',
      metadata: {
        ok: false,
        feedbackLedgerEffect: 'unknown',
        reason: 'feedback-ledger-settlement-unknown',
      },
    });
    const result = await createFeedbackLedgerNode().run({ run: run(), requirement: '' });
    expect(result.artifact).toMatchObject({
      written: [],
      unknown: [...FEEDBACK_LEDGER_ARTIFACT_KEYS],
    });
  });

  it('does not treat a fulfilled response without affirmative metadata as written', async () => {
    seams.current.mockReturnValue({
      projectPath: '/unit-no-io-project',
      readToolContext: () => ({}),
    });
    seams.execute.mockResolvedValue({ title: 'unproven', output: 'resolved' });
    const result = await createFeedbackLedgerNode().run({ run: run(), requirement: '' });
    expect(result.artifact).toMatchObject({ written: [] });
  });

  it('refuses missing or foreign operation context before dispatch', async () => {
    for (const operation of [null, { projectPath: '/other-project' }]) {
      seams.current.mockReturnValue(operation);
      const result = await createFeedbackLedgerNode().run({ run: run(), requirement: '' });
      expect(result.artifact).toMatchObject({
        written: [],
        failed: FEEDBACK_LEDGER_ARTIFACT_KEYS.map((artifactKey) => ({
          artifactKey,
          reason: 'feedback-native-operation-context-required',
        })),
      });
    }
    expect(seams.execute).not.toHaveBeenCalled();
  });
});
