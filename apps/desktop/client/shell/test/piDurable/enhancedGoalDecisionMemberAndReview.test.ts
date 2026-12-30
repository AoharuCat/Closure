import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Json,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { enhancedGenerationConfigSchema } from '@closure/shared-contracts';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  writeNativeEnhancedGoalState,
  type NativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  OPERATION_LINEAGE_REVISION,
  OPERATION_ORIGIN_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { createEnhancedGoalOriginalReader } from '../../main/runtime/piDurable/dialogueHost/ports/enhancedGoalOriginalReader';

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'durable-chapter-fixture',
        name: 'Owned responder',
        protocol: 'openai-compatible',
        baseUrl: 'https://durable-chapter.invalid/v1',
        apiKey: 'synthetic-only',
        models: [
          { id: 'bounded-chapter', alias: 'Owned chapter', capability: 'text', enabled: true },
        ],
      },
    ],
    enhancedGeneration: enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      manualEnabled: false,
    }),
  }),
}));

const adapters: BetterSqliteAdapter[] = [];

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.close();
});

const PROJECT = '/tmp/proj-enhanced-decision-member';
const ACTOR = 'test-actor';
const ROOT_OP: PiNativeOperationRef = {
  projectPath: PROJECT,
  sessionId: 'chain:2db36c70:director',
  originalRequestId: 'child:chain:2db36c70:director',
};
const WRITER_CHILD_OP: PiNativeOperationRef = {
  projectPath: PROJECT,
  sessionId: 'chain:2db36c70:draft-writer-agent:revision:3:writer-draft:child:1:turn:1',
  originalRequestId:
    'child:chain:2db36c70:draft-writer-agent:revision:3:writer-draft:child:1:turn:1',
};
const RAW_BLOCK: PiRunBudgetBindingBlock = {
  version: 1,
  budgetRef: 'budget-1',
  unit: 'total-tokens',
  source: 'ordinary-run-plan',
  sourceRef: 'plan-1',
  ceilingTokens: 200_000,
  boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
};

function setupDecisionMemberFixture(opts?: {
  cancelled?: boolean;
  cancelGenerationDrift?: boolean;
  abortedAnswerTask?: boolean;
  wrongBudget?: boolean;
  unrelatedOrigin?: boolean;
  continueActionIds?: string[];
  rootPlacedWithOccurrence?: PiNativeLiveToolOccurrence;
  writerSubStatus?: 'done' | 'placed';
  writerMissingUserEntry?: boolean;
  writerAbortedPlacedTask?: boolean;
}) {
  const adapter = BetterSqliteAdapter.open(':memory:');
  adapters.push(adapter);
  const ref = {
    operation: ROOT_OP,
    goalKey: 'chapter:{"sessionId":"d7c52ac7","runId":"5be83e0f"}',
  };
  const capture = {
    version: 1,
    config: enhancedGenerationConfigSchema.parse({ executionMode: 'tvd', manualEnabled: false }),
  };

  adapter.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync(
      'CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT);' +
        'CREATE TABLE submissions(id INTEGER PRIMARY KEY, conversation_id INTEGER, request_id TEXT, status TEXT, record TEXT);' +
        'CREATE TABLE tasks(id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT);',
    );
    tx.runSync(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
      PROJECT,
      'child',
      ROOT_OP.sessionId,
      '100',
      0,
    );
    tx.runSync(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
      PROJECT,
      'child',
      WRITER_CHILD_OP.sessionId,
      '200',
      0,
    );
    tx.runSync(
      'INSERT INTO submissions VALUES(?,?,?,?,?)',
      10,
      100,
      ROOT_OP.originalRequestId,
      opts?.rootPlacedWithOccurrence ? 'placed' : 'done',
      JSON.stringify({
        id: 10,
        conversationId: 100,
        type: 'input',
        status: opts?.rootPlacedWithOccurrence ? 'placed' : 'done',
        requestId: ROOT_OP.originalRequestId,
        entry: 11,
        ...(opts?.rootPlacedWithOccurrence ? {} : { answer: 12 }),
      }),
    );

    const originOp = opts?.unrelatedOrigin
      ? { projectPath: PROJECT, sessionId: 'other-op', originalRequestId: 'other-req' }
      : ROOT_OP;
    const memberBlock = opts?.wrongBudget ? { ...RAW_BLOCK, budgetRef: 'budget-other' } : RAW_BLOCK;
    const writerBinding = {
      conversationId: '200',
      requestId: WRITER_CHILD_OP.originalRequestId,
      runBudget: memberBlock,
      authority: {
        actor: ACTOR,
        projectPath: PROJECT,
        cancelGeneration: 0,
        inputRevision: 1,
        permissions: ['execution'],
        revisions: {
          [OPERATION_ORIGIN_REVISION]: JSON.stringify({
            kind: 'operation',
            operation: originOp,
            role: 'writer-draft',
            source: 'chapter-chain',
          }),
          [OPERATION_LINEAGE_REVISION]: JSON.stringify([originOp]),
          'origin-parent-conversation': '100',
          'origin-session': originOp.sessionId,
        },
      },
    };
    tx.runSync(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
      '200',
      WRITER_CHILD_OP.originalRequestId,
      'hash-writer',
      JSON.stringify(writerBinding),
      0,
    );
    if (!opts?.writerMissingUserEntry) {
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        21,
        200,
        JSON.stringify({
          id: 21,
          conversationId: 200,
          kind: 'pi.user',
          model: [{ role: 'user', content: 'write chapter 10' }],
        }),
      );
    }
    tx.runSync(
      'INSERT INTO tasks VALUES(?,?,?)',
      22,
      200,
      JSON.stringify({
        id: 22,
        conversationId: 200,
        kind: 'pi.generation',
        abortRequested: Boolean(opts?.abortedAnswerTask || opts?.writerAbortedPlacedTask),
        state:
          opts?.writerSubStatus === 'placed'
            ? { status: 'running' }
            : opts?.abortedAnswerTask
              ? { status: 'terminal', outcome: { status: 'aborted' } }
              : { status: 'terminal', outcome: { status: 'completed', result: { entryId: 23 } } },
      }),
    );
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      23,
      200,
      JSON.stringify({
        id: 23,
        conversationId: 200,
        kind: 'pi.assistant',
        byTaskId: 22,
        model: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: '渡口起火正文' }],
            stopReason: 'stop',
          },
        ],
      }),
    );
    const writerStatus = opts?.writerSubStatus ?? 'done';
    tx.runSync(
      'INSERT INTO submissions VALUES(?,?,?,?,?)',
      20,
      200,
      WRITER_CHILD_OP.originalRequestId,
      writerStatus,
      JSON.stringify({
        id: 20,
        conversationId: 200,
        type: 'input',
        status: writerStatus,
        requestId: WRITER_CHILD_OP.originalRequestId,
        entry: 21,
        ...(writerStatus === 'done' ? { answer: 23 } : {}),
      }),
    );

    const goalState: NativeEnhancedGoalState = {
      ref,
      family: 'write',
      originalSha256: 'a'.repeat(64),
      completed: false,
      stage: 'resource-paused',
      processingReason: 'host-fault',
      effective: false,
      rejectedHashes: [],
      classificationReferences: [],
      normalAttempts: 1,
      initialNormalComplete: true,
      solverAttempts: 0,
      continueActionIds: opts?.continueActionIds ?? [],
      decisionOriginal: WRITER_CHILD_OP,
      publication: { status: 'pending' },
    };
    writeNativeEnhancedGoalState(tx, goalState, 0, 1_700_000_000_000);
  });

  const rootBinding = {
    conversationId: '100',
    rawBlock: RAW_BLOCK,
    block: RAW_BLOCK,
    lineage: [ROOT_OP],
    revisions: { 'closure.enhanced-original-input': '写第十章《渡口起火》' },
    snapshot: {
      enhancedGeneration: capture,
      roles: {
        'writer-draft': {
          modelRef: { keyId: 'k', modelId: 'm' },
          fallbacks: [],
          thinkingLevel: 'off',
          generation: {},
        },
      },
    },
  };

  const exactOperationBindingInTx = vi.fn(
    (_host, _tx, op: PiNativeOperationRef, _mode?: unknown, occ?: unknown) => {
      if (
        canonicalJsonHash(op as unknown as Json) === canonicalJsonHash(ROOT_OP as unknown as Json)
      ) {
        if (opts?.rootPlacedWithOccurrence && !occ) {
          throw new Error('native-one-shot-original-submission-unavailable');
        }
        return rootBinding;
      }
      throw new Error('native-operation-snapshot-corrupt');
    },
  );

  const host = {
    runtime: {
      authority: {
        adjudicateInTx: (_tx: unknown, _scope: string, scopeId: string) => {
          if (scopeId === '200' && opts?.cancelled) {
            return { ok: false, code: 'conversation-cancelled' };
          }
          return {
            ok: true,
            binding: {
              scope: 'conversation',
              scopeId,
              actor: ACTOR,
              projectPath: PROJECT,
              inputRevision: 1,
              cancelGeneration: scopeId === '200' && opts?.cancelGenerationDrift ? 1 : 0,
              basisEpoch: 1,
              permissions: ['execution'],
              revisions: {},
            },
          };
        },
      },
    },
  };

  const readOriginal = createEnhancedGoalOriginalReader({
    deps: {
      kernel: {
        actor: ACTOR,
        exactOperationBindingInTx,
        projectPath: PROJECT,
        readOperationSourceReceiptsInTx: () => [],
      },
      enhanced: { researchReportInTx: vi.fn() },
      workflow: { summaryBindingHash: vi.fn(), summaryOccurrenceInTx: vi.fn() },
    } as never,
    host: host as never,
    input: {
      ref,
      family: 'write',
      role: 'writer-draft',
      fields: [],
      materials: [],
      ...(opts?.rootPlacedWithOccurrence ? { toolOccurrence: opts.rootPlacedWithOccurrence } : {}),
      abort: new AbortController().signal,
      validateSource: async () => undefined,
    },
    signal: new AbortController().signal,
  });

  return { adapter, readOriginal, exactOperationBindingInTx };
}

describe('enhancedGoalOriginalReader delegated child decisionOriginal', () => {
  it('verifies a completed delegated writer child decisionOriginal (no OPERATION_REVISION) cleanly on initial publish, live placed+occurrence root, and continue', () => {
    const initial = setupDecisionMemberFixture();
    const res1 = initial.adapter.transactionSync((tx) => initial.readOriginal(tx));
    expect(res1.original).toBe('写第十章《渡口起火》');
    expect(res1.decisionOperation).toEqual(ROOT_OP);

    const livePlaced = setupDecisionMemberFixture({
      rootPlacedWithOccurrence: {
        kind: 'live-tool',
        sourceMessageId: 'pi@12',
        callIndex: 0,
        callId: 'call-write',
        toolName: 'write_chapter',
      },
    });
    const resLive = livePlaced.adapter.transactionSync((tx) => livePlaced.readOriginal(tx));
    expect(resLive.decisionOperation).toEqual(ROOT_OP);
    expect(livePlaced.exactOperationBindingInTx).toHaveBeenCalledTimes(1);

    const resumed = setupDecisionMemberFixture({ continueActionIds: ['act-continue-1'] });
    const res2 = resumed.adapter.transactionSync((tx) => resumed.readOriginal(tx));
    expect(res2.original).toBe('写第十章《渡口起火》');
    expect(res2.decisionOperation).toEqual(ROOT_OP);
  });

  it('still rejects cancelled, drifted, aborted, placed-corrupt, cross-budget, and unrelated delegated child decisionOriginals fail-closed', () => {
    const cancelled = setupDecisionMemberFixture({ cancelled: true });
    expect(() => cancelled.adapter.transactionSync((tx) => cancelled.readOriginal(tx))).toThrow(
      'native-enhanced-decision-member-conversation-cancelled',
    );

    const drifted = setupDecisionMemberFixture({ cancelGenerationDrift: true });
    expect(() => drifted.adapter.transactionSync((tx) => drifted.readOriginal(tx))).toThrow(
      'native-enhanced-decision-member-cancelled',
    );

    const aborted = setupDecisionMemberFixture({ abortedAnswerTask: true });
    expect(() => aborted.adapter.transactionSync((tx) => aborted.readOriginal(tx))).toThrow(
      'native-one-shot-original-',
    );

    const placedMissingEntry = setupDecisionMemberFixture({
      writerSubStatus: 'placed',
      writerMissingUserEntry: true,
    });
    expect(() =>
      placedMissingEntry.adapter.transactionSync((tx) => placedMissingEntry.readOriginal(tx)),
    ).toThrow('native-enhanced-decision-member-submission-unavailable');

    const placedAbortedTask = setupDecisionMemberFixture({
      writerSubStatus: 'placed',
      writerAbortedPlacedTask: true,
    });
    expect(() =>
      placedAbortedTask.adapter.transactionSync((tx) => placedAbortedTask.readOriginal(tx)),
    ).toThrow('native-enhanced-decision-member-submission-unavailable');

    const wrongBudget = setupDecisionMemberFixture({ wrongBudget: true });
    expect(() => wrongBudget.adapter.transactionSync((tx) => wrongBudget.readOriginal(tx))).toThrow(
      'native-enhanced-decision-member-unrelated',
    );

    const unrelated = setupDecisionMemberFixture({ unrelatedOrigin: true });
    expect(() => unrelated.adapter.transactionSync((tx) => unrelated.readOriginal(tx))).toThrow(
      'native-operation-snapshot-corrupt',
    );
  });
});
