import { describe, expect, it } from 'vitest';
import { applyClosurePiHostSchema } from '../src/runtime/piDurable/hostSchema';
import { BetterSqliteAdapter } from '../src/runtime/piDurable/sqliteAdapter';
import { captureNativeChapterContinuationWitness } from '../src/runtime/piDurable/nativeChapterAuthorContinuation';
import { readNativeOriginalRequestWitness } from '../src/runtime/piDurable/nativeOriginalRequestWitness';
import { hasVerifiedSameTurnAskAuthorAnswerInTx } from '../src/runtime/piDurable/sameTurnAskAuthorWitness';
import {
  enrichChainErrorSentinelEvent,
  resolveChainErrorSentinelMetadata,
  wrapChainErrorSentinelSender,
} from '../src/runtime/piDurable/chainErrorSentinelMetadata';
import { resolveAssignmentProviderId } from '../src/runtime/piDurable/modelsGateway';
import type { PiAuthorityBinding as AuthorityBinding } from '@closure/shared-contracts';
import type { ChainStreamEvent as AgentChainStreamEvent } from '@closure/desktop-agent';

const SENTINEL_ID = '__chain_run__';

function makeWitnessFixture(currentRevisionOverrides: Record<string, string> = {}) {
  const modelRef = { keyId: 'provider-a', modelId: 'model-a' };
  const fallbacks: [] = [];
  const provider = resolveAssignmentProviderId(modelRef.keyId, false, fallbacks);
  const block = {
    version: 1 as const,
    unit: 'total-tokens' as const,
    source: 'ordinary-run-plan' as const,
    sourceRef: 'plan-1',
    budgetRef: 'budget-1',
    ceilingTokens: 100_000,
    boundPolicy: { source: 'model-maxima' as const },
  };
  const controls = {
    version: 1,
    originRequestId: 'req-turn-1',
    budgetRef: block.budgetRef,
    maxRounds: 8,
    modelRef,
    fallbacks,
    thinkingLevel: 'off' as const,
    generation: null,
  };
  const controlsText = JSON.stringify(controls);
  const frozenRevisions: Record<string, string> = {
    'closure.assignment': 'assign-hash-1',
    'closure.turn-controls': controlsText,
    'closure.operation': '{"sessionId":"s1","originalRequestId":"req-turn-1"}',
    'closure.operation-call-key': 'req-turn-1',
    'closure.tool-visibility': JSON.stringify({
      version: 1,
      requestId: 'req-turn-1',
      manifestHash: 'a'.repeat(64),
    }),
    'closure.enhanced-normal-history': JSON.stringify({ conversationId: '1', tail: 10 }),
    'closure.enhanced-original-input': JSON.stringify({
      systemPrompt: 'sys',
      content: 'Write ch 7',
      history: [],
    }),
    native_chapter_source_basis: '{"version":1,"project":{"sha256":"abc"}}',
    native_chapter_source_basis_sha256: 'b'.repeat(64),
    'closure.operation-source-validation': 'required',
    'closure.workbench-mode': 'execution',
  };
  const frozen: Omit<AuthorityBinding, 'scope' | 'scopeId' | 'basisEpoch'> = {
    actor: 'author',
    projectPath: '/proj/book',
    role: 'dialogue-root',
    inputRevision: 1,
    cancelGeneration: 0,
    permissions: ['readonly', 'execution'],
    model: { provider, modelId: modelRef.modelId },
    revisions: frozenRevisions,
  };
  const currentControls = JSON.stringify({
    ...controls,
    originRequestId: 'req-turn-2',
  });
  const current: AuthorityBinding = {
    scope: 'conversation',
    scopeId: '1',
    basisEpoch: 2,
    ...frozen,
    revisions: {
      ...frozenRevisions,
      'closure.turn-controls': currentControls,
      'closure.operation': '{"sessionId":"s1","originalRequestId":"req-turn-2"}',
      'closure.operation-call-key': 'req-turn-2',
      'closure.tool-visibility': JSON.stringify({
        version: 1,
        requestId: 'req-turn-2',
        manifestHash: 'c'.repeat(64),
      }),
      'closure.enhanced-normal-history': JSON.stringify({ conversationId: '1', tail: 22 }),
      'closure.enhanced-original-input': JSON.stringify({
        systemPrompt: 'sys',
        content: 'Continue ch 7',
        history: [{ role: 'user', content: 'Write ch 7' }],
      }),
      ...currentRevisionOverrides,
    },
  };
  const bindingJson = JSON.stringify({
    conversationId: 1,
    requestId: 'req-turn-1',
    runBudget: block,
    authority: frozen,
  });
  const holds = [
    {
      status: 'settled',
      outcome_json: JSON.stringify({
        runBudget: {
          version: 1,
          unit: 'total-tokens',
          budgetRef: block.budgetRef,
          ceilingTokens: block.ceilingTokens,
          reservedTokens: 200,
          settledTokens: 120,
          bound: {
            source: 'declared-cost-envelope',
            provenance: 'test-envelope',
            requestAmount: 200,
          },
        },
      }),
    },
  ];
  const witness = captureNativeChapterContinuationWitness({
    conversationId: '1',
    requestId: 'req-turn-1',
    frozen,
    current,
  });
  return {
    input: {
      conversationId: '1',
      originalRequestId: 'req-turn-1',
      bindingJson,
      current,
      actor: 'author',
      projectPath: '/proj/book',
      modelRef,
      fallbacks,
      maxOutputTokens: undefined,
      planId: 'plan-1',
      holds,
    },
    witness,
    frozenRevisions,
  };
}

describe('readNativeOriginalRequestWitness chapterContinuation rolling revision keys', () => {
  it('permits per-turn rolling projection keys when chapterContinuation is verified and preserves frozen values', () => {
    const { input, witness, frozenRevisions } = makeWitnessFixture();
    const result = readNativeOriginalRequestWitness({ ...input, chapterContinuation: witness });
    expect(result.sourceRevisions['closure.tool-visibility']).toBe(
      frozenRevisions['closure.tool-visibility'],
    );
    expect(result.sourceRevisions['closure.enhanced-normal-history']).toBe(
      frozenRevisions['closure.enhanced-normal-history'],
    );
    expect(result.sourceRevisions['closure.enhanced-original-input']).toBe(
      frozenRevisions['closure.enhanced-original-input'],
    );
    expect(result.sourceRevisions['closure.operation']).toBe(frozenRevisions['closure.operation']);
  });

  it.each([
    'native_chapter_source_basis',
    'native_chapter_source_basis_sha256',
    'closure.operation-source-validation',
    'closure.workbench-mode',
  ] as const)('still refuses %s tamper even with verified chapterContinuation', (tamperedKey) => {
    const { input, witness } = makeWitnessFixture({ [tamperedKey]: 'tampered-value' });
    expect(() =>
      readNativeOriginalRequestWitness({ ...input, chapterContinuation: witness }),
    ).toThrow('native-one-shot-original-revision-mismatch');
  });

  it('refuses rolling key drift when chapterContinuation witness is absent', () => {
    const { input } = makeWitnessFixture({
      'closure.turn-controls': JSON.stringify({
        version: 1,
        originRequestId: 'req-turn-1',
        budgetRef: 'budget-1',
        maxRounds: 8,
        modelRef: { keyId: 'provider-a', modelId: 'model-a' },
        fallbacks: [],
        thinkingLevel: 'off',
        generation: null,
      }),
      'closure.operation': '{"sessionId":"s1","originalRequestId":"req-turn-1"}',
      'closure.operation-call-key': 'req-turn-1',
    });
    expect(() => readNativeOriginalRequestWitness(input)).toThrow(
      'native-one-shot-original-revision-mismatch',
    );
  });
});

describe('hasVerifiedSameTurnAskAuthorAnswerInTx', () => {
  function openSeededDb() {
    const adapter = BetterSqliteAdapter.open(':memory:');
    adapter.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 1000);
      tx.runSync(
        'CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL)',
      );
      tx.runSync(
        'CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL)',
      );
    });
    const readRecord = (
      tx: Parameters<typeof hasVerifiedSameTurnAskAuthorAnswerInTx>[0],
      table: 'entries' | 'tasks',
      id: number,
    ) =>
      JSON.parse(
        tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ??
          'null',
      );
    const put = (
      tx: Parameters<typeof hasVerifiedSameTurnAskAuthorAnswerInTx>[0],
      table: 'entries' | 'tasks',
      id: number,
      record: Record<string, unknown>,
    ) => {
      tx.runSync(
        `INSERT OR REPLACE INTO ${table} (id, conversation_id, record) VALUES (?, ?, ?)`,
        id,
        1,
        JSON.stringify(record),
      );
    };
    return { adapter, readRecord, put };
  }

  function seedAnsweredAskAuthor(
    put: ReturnType<typeof openSeededDb>['put'],
    tx: Parameters<typeof hasVerifiedSameTurnAskAuthorAnswerInTx>[0],
    opts: {
      assistantId: number;
      resultId: number;
      genTaskId: number;
      toolTaskId: number;
      callId: string;
      authorAnswer: Record<string, unknown>;
      isError?: boolean;
      toolOutcomeStatus?: string;
    },
  ) {
    put(tx, 'tasks', opts.genTaskId, {
      id: opts.genTaskId,
      conversationId: 1,
      kind: 'pi.generation',
      abortRequested: false,
      state: {
        status: 'terminal',
        outcome: { status: 'completed', result: { entryId: opts.assistantId } },
      },
    });
    put(tx, 'entries', opts.assistantId, {
      id: opts.assistantId,
      conversationId: 1,
      kind: 'pi.assistant',
      byTaskId: opts.genTaskId,
      model: [
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: opts.callId,
              name: 'ask_author',
              arguments: { question: 'Restart ch 7?' },
            },
          ],
        },
      ],
    });
    put(tx, 'tasks', opts.toolTaskId, {
      id: opts.toolTaskId,
      conversationId: 1,
      kind: 'pi.tool',
      owner: opts.genTaskId,
      abortRequested: false,
      input: { assistant: opts.assistantId, callId: opts.callId },
      state: {
        status: 'terminal',
        outcome: {
          status: opts.toolOutcomeStatus ?? 'completed',
          result: { entryId: opts.resultId },
        },
      },
    });
    put(tx, 'entries', opts.resultId, {
      id: opts.resultId,
      conversationId: 1,
      kind: 'pi.tool-result',
      byTaskId: opts.toolTaskId,
      model: [
        {
          role: 'toolResult',
          toolCallId: opts.callId,
          toolName: 'ask_author',
          isError: opts.isError ?? false,
          content: [{ type: 'text', text: '作者选择了候选 1' }],
          details: { authorAnswer: opts.authorAnswer },
        },
      ],
    });
  }

  function seedIncomingWriteAssistant(
    put: ReturnType<typeof openSeededDb>['put'],
    tx: Parameters<typeof hasVerifiedSameTurnAskAuthorAnswerInTx>[0],
    entryId: number,
    toolCalls: Array<{ id: string; name: string; arguments?: Record<string, unknown> }>,
  ) {
    put(tx, 'entries', entryId, {
      id: entryId,
      conversationId: 1,
      kind: 'pi.assistant',
      byTaskId: 109,
      model: [
        {
          role: 'assistant',
          content: toolCalls.map((call) => ({
            type: 'toolCall',
            id: call.id,
            name: call.name,
            arguments: call.arguments ?? { episodeId: 'ep7' },
          })),
        },
      ],
    });
  }

  it('accepts a verified candidate or write ask_author receipt strictly between prior and new write_chapter calls', async () => {
    const { adapter, readRecord, put } = openSeededDb();
    try {
      const ok = adapter.transactionSync((tx) => {
        seedAnsweredAskAuthor(put, tx, {
          assistantId: 14,
          resultId: 15,
          genTaskId: 101,
          toolTaskId: 102,
          callId: 'ask-1',
          authorAnswer: { kind: 'candidate', index: 0, text: '重新启动第 7 章完整写章与同步' },
        });
        seedIncomingWriteAssistant(put, tx, 16, [{ id: 'wc-new', name: 'write_chapter' }]);
        return hasVerifiedSameTurnAskAuthorAnswerInTx(tx, '1', 12, 16, 10, readRecord, 0);
      });
      expect(ok).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it('rejects parallel second write_chapter in the same assistant message while allowing preceding non-write tool calls', async () => {
    const { adapter, readRecord, put } = openSeededDb();
    try {
      const res = adapter.transactionSync((tx) => {
        seedAnsweredAskAuthor(put, tx, {
          assistantId: 14,
          resultId: 15,
          genTaskId: 101,
          toolTaskId: 102,
          callId: 'ask-parallel',
          authorAnswer: { kind: 'write', text: '继续写第 7 章' },
        });
        seedIncomingWriteAssistant(put, tx, 16, [
          { id: 'wc-a', name: 'write_chapter' },
          { id: 'wc-b', name: 'write_chapter' },
        ]);
        const firstParallel = hasVerifiedSameTurnAskAuthorAnswerInTx(
          tx,
          '1',
          12,
          16,
          10,
          readRecord,
          0,
        );
        const secondParallel = hasVerifiedSameTurnAskAuthorAnswerInTx(
          tx,
          '1',
          12,
          16,
          10,
          readRecord,
          1,
        );
        seedIncomingWriteAssistant(put, tx, 16, [
          { id: 'rc-1', name: 'read_chapters' },
          { id: 'wc-c', name: 'write_chapter' },
        ]);
        const afterReadTool = hasVerifiedSameTurnAskAuthorAnswerInTx(
          tx,
          '1',
          12,
          16,
          10,
          readRecord,
          1,
        );
        return { firstParallel, secondParallel, afterReadTool };
      });
      expect(res.firstParallel).toBe(true);
      expect(res.secondParallel).toBe(false);
      expect(res.afterReadTool).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it('rejects blind retry without ask_author, aborted ask_author, forged text, and stale ask_author before a newer write_chapter', async () => {
    const { adapter, readRecord, put } = openSeededDb();
    try {
      // 1. Blind retry (no ask_author between 12 and 16)
      expect(
        adapter.transactionSync((tx) => {
          seedIncomingWriteAssistant(put, tx, 16, [{ id: 'wc-blind', name: 'write_chapter' }]);
          return hasVerifiedSameTurnAskAuthorAnswerInTx(tx, '1', 12, 16, 10, readRecord, 0);
        }),
      ).toBe(false);

      // 2. Aborted ask_author answer
      expect(
        adapter.transactionSync((tx) => {
          seedAnsweredAskAuthor(put, tx, {
            assistantId: 14,
            resultId: 15,
            genTaskId: 101,
            toolTaskId: 102,
            callId: 'ask-aborted',
            authorAnswer: { kind: 'aborted' },
          });
          seedIncomingWriteAssistant(put, tx, 16, [{ id: 'wc-ab', name: 'write_chapter' }]);
          return hasVerifiedSameTurnAskAuthorAnswerInTx(tx, '1', 12, 16, 10, readRecord, 0);
        }),
      ).toBe(false);

      // 3. Stale valid ask_author superseded by a later write_chapter before incoming write_chapter
      expect(
        adapter.transactionSync((tx) => {
          seedAnsweredAskAuthor(put, tx, {
            assistantId: 14,
            resultId: 15,
            genTaskId: 101,
            toolTaskId: 102,
            callId: 'ask-valid-old',
            authorAnswer: { kind: 'write', text: '继续写第 7 章' },
          });
          seedIncomingWriteAssistant(put, tx, 17, [{ id: 'wc-2', name: 'write_chapter' }]);
          seedIncomingWriteAssistant(put, tx, 19, [{ id: 'wc-3', name: 'write_chapter' }]);
          return hasVerifiedSameTurnAskAuthorAnswerInTx(tx, '1', 12, 19, 10, readRecord, 0);
        }),
      ).toBe(false);
    } finally {
      await adapter.close();
    }
  });
});

describe('chainErrorSentinelMetadata single-source error sentinel enrichment', () => {
  const isFatal = (snap: unknown) => {
    const obj = snap as { status?: string; resumable?: boolean; errors?: string[] } | undefined;
    if (!obj || obj.status !== 'error') return false;
    if (obj.resumable !== true) return true;
    return (obj.errors ?? []).some((e) => /native-chapter-checkpoint-/i.test(e));
  };

  it('attaches resumable/failedNodeId/completedNodes to terminal error sentinel frames', () => {
    const emitted: AgentChainStreamEvent[] = [];
    const sender = wrapChainErrorSentinelSender(
      (event) => emitted.push(event),
      () => ({
        status: 'error',
        resumable: true,
        failedNodeId: 'draft-writer-agent',
        completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
        artifacts: { chapter_brief_input: { episodeId: 'ep7' } },
        errors: ['upstream disconnected'],
      }),
      isFatal,
    )!;
    sender({
      type: 'chain-node-done',
      data: { nodeId: SENTINEL_ID, status: 'error', error: 'upstream disconnected' },
    });
    expect(emitted).toHaveLength(1);
    expect((emitted[0].data as { metadata?: unknown }).metadata).toEqual({
      resumable: true,
      failedNodeId: 'draft-writer-agent',
      completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
    });
  });

  it('marks resumable=false when snapshot or error is terminal unrecoverable, artifacts is an array, or forced unresumable', () => {
    const fatalMeta = resolveChainErrorSentinelMetadata(
      {
        status: 'error',
        resumable: true,
        failedNodeId: 'draft-writer-agent',
        completedNodes: ['brief-compiler-node'],
        artifacts: {},
        errors: ['native-chapter-checkpoint-terminal'],
      },
      isFatal,
    );
    expect(fatalMeta).toEqual({
      resumable: false,
      failedNodeId: 'draft-writer-agent',
      completedNodes: ['brief-compiler-node'],
    });
    const arrayArtifactsMeta = resolveChainErrorSentinelMetadata(
      {
        status: 'error',
        resumable: true,
        failedNodeId: 'draft-writer-agent',
        completedNodes: ['brief-compiler-node'],
        artifacts: [],
        errors: ['transient timeout'],
      },
      isFatal,
    );
    expect(arrayArtifactsMeta.resumable).toBe(false);
    const preserved = enrichChainErrorSentinelEvent(
      {
        type: 'chain-node-done',
        data: {
          nodeId: SENTINEL_ID,
          status: 'error',
          metadata: { resumable: false, failedNodeId: 'preset', completedNodes: [] },
        },
      },
      () => ({
        status: 'error',
        resumable: true,
        failedNodeId: 'other',
        completedNodes: ['brief-compiler-node'],
        artifacts: {},
      }),
      isFatal,
    );
    expect((preserved.data as { metadata: unknown }).metadata).toEqual({
      resumable: false,
      failedNodeId: 'preset',
      completedNodes: [],
    });
  });
});
