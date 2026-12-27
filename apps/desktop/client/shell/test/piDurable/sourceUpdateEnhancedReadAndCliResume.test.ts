import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { OPERATION_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { assertSourceUpdateFamilyRetiredInTx } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { assertNativeSourceUpdateNoOverlapInTx } from '../../main/runtime/piDurable/sourceUpdateActions';
import { projectNativeSourceUpdateInTx } from '../../main/runtime/piDurable/sourceUpdateRead';
import { createSourceUpdateSelectors } from '../../main/runtime/piDurable/dialogueHost/readSelectors/sourceUpdateSelectors';
import {
  initPiDurableTestTables,
  insertEnhancedNormalChild,
  insertOneshotMember,
  makeRoleControls,
  seedRootSourceUpdateFixture,
} from './sourceUpdateTestFixture';

describe('source-update enhanced-normal read qualification & CLI-observed resume retirement', () => {
  let root: string;
  let projectDir: string;
  let adapter: BetterSqliteAdapter;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'closure-su-enh-cli-'));
    projectDir = path.join(root, 'book');
    mkdirSync(projectDir, { recursive: true });
    allowPath(projectDir);
    saveProject(projectDir, createEmptyProjectDocument('Enhanced Source Update Book'));
    adapter = BetterSqliteAdapter.open(':memory:');
    initPiDurableTestTables(adapter);
  });

  afterEach(async () => {
    await adapter.close();
    revokePath(projectDir);
    rmSync(root, { recursive: true, force: true });
  });

  it('qualifies persisted source-update-enhanced-normal child without origin.enhanced and rejects forged goalId or parentConversationId', () => {
    const seeded = seedRootSourceUpdateFixture(adapter, projectDir);
    const childBase = {
      operation: seeded.operation,
      goalId: seeded.goalId,
      parentConversationId: '100',
      roleSelection: seeded.roleSelection,
      enhancedGeneration: seeded.enhancedGeneration,
      runBudget: seeded.runBudget,
    };
    insertEnhancedNormalChild(adapter, projectDir, { ...childBase, convId: '2376' });
    const view = adapter.transactionSync((tx) =>
      projectNativeSourceUpdateInTx(tx, { operation: seeded.operation }, 'author'),
    );
    expect(view.operation).toEqual(seeded.operation);
    expect(view.facts.every((fact) => fact.conversationId !== '2376')).toBe(true);

    // Forged goalId MUST fail closed with native-source-update-history-step-mismatch
    insertEnhancedNormalChild(adapter, projectDir, {
      ...childBase,
      convId: '2377',
      goalId: 'forged-goal-id',
    });
    expect(() =>
      adapter.transactionSync((tx) =>
        projectNativeSourceUpdateInTx(tx, { operation: seeded.operation }, 'author'),
      ),
    ).toThrow('native-source-update-history-step-mismatch');

    // Remove forged goalId row, insert mismatched parentConversationId -> MUST still fail closed
    adapter.transactionSync((tx) => {
      tx.runSync('DELETE FROM closure_pi_bindings WHERE conversation_id=?', '2377');
      tx.runSync('DELETE FROM closure_pi_session_map WHERE conversation_id=?', '2377');
    });
    insertEnhancedNormalChild(adapter, projectDir, {
      ...childBase,
      convId: '2378',
      parentConversationId: '999',
      axis: 'relational',
    });
    expect(() =>
      adapter.transactionSync((tx) =>
        projectNativeSourceUpdateInTx(tx, { operation: seeded.operation }, 'author'),
      ),
    ).toThrow('native-source-update-history-step-mismatch');
  });

  it('accepts retired CLI-observed attempts across resume, overlap, and step-answer selectors, rejecting incomplete/violated ones', () => {
    const seeded = seedRootSourceUpdateFixture(adapter, projectDir);
    const step = seeded.packet.steps[0]!;
    const stepSession = `oneshot:source-update:${step.invocationKey}`;
    const stepReq = `${stepSession}#1`;
    insertOneshotMember(adapter, projectDir, {
      convId: '2380',
      sessionId: stepSession,
      requestId: stepReq,
      runBudget: seeded.runBudget,
      revisions: {
        [OPERATION_REVISION]: JSON.stringify({
          version: 1,
          projectPath: projectDir,
          planId: 'plan-su-1',
          ceilingTokens: 100_000,
          roles: { 'source-update-world': seeded.roleSelection },
          authorPermissionMode: 'auto',
          sessionId: stepSession,
          originalRequestId: stepReq,
          rootRole: 'source-update-world',
          rootCallKey: `${step.invocationKey}#1`,
          rootSource: 'source-update',
          rootInvocationKey: step.invocationKey,
          rootAttempt: 1,
          parentOperation: { operation: seeded.operation, role: 'source-update-world' },
        }),
        'closure.turn-controls': JSON.stringify(
          makeRoleControls(projectDir, seeded.roleSelection, stepReq, seeded.runBudget.budgetRef),
        ),
      },
    });
    adapter.transactionSync((tx) => {
      tx.runSync("UPDATE closure_pi_authority SET cancelled=1 WHERE scope_id='100'");
      tx.runSync(
        'INSERT INTO submissions(id,conversation_id,request_id,record) VALUES(?,?,?,?)',
        2,
        2380,
        stepReq,
        JSON.stringify({
          id: 2,
          conversationId: 2380,
          type: 'input',
          status: 'done',
          requestId: stepReq,
          entry: 21,
          answer: 22,
        }),
      );
      for (const [id, rec] of [
        [
          20,
          {
            id: 20,
            conversationId: 2380,
            kind: 'pi.system',
            model: [
              {
                role: 'system',
                content: '',
                sections: { instructions: '<instructions>\nsys-prompt\n</instructions>' },
              },
            ],
          },
        ],
        [
          21,
          {
            id: 21,
            conversationId: 2380,
            kind: 'pi.user',
            model: [{ role: 'user', content: 'user-prompt' }],
          },
        ],
        [
          22,
          {
            id: 22,
            conversationId: 2380,
            kind: 'pi.assistant',
            byTaskId: 500,
            model: [{ role: 'assistant', content: [{ type: 'text', text: '{"ok":true}' }] }],
          },
        ],
      ] as const) {
        tx.runSync(
          'INSERT INTO entries(id,conversation_id,record) VALUES(?,?,?)',
          id,
          2380,
          JSON.stringify(rec),
        );
      }
      tx.runSync(
        'INSERT INTO tasks(id,conversation_id,record) VALUES(?,?,?)',
        500,
        2380,
        JSON.stringify({
          id: 500,
          conversationId: 2380,
          kind: 'pi.turn',
          abortRequested: false,
          memos: {
            'closure.preparation-origin': {
              version: 1,
              conversationId: '2380',
              taskId: 500,
              requestId: stepReq,
              submissionId: 2,
              inputEntryId: 21,
            },
          },
          input: { requestId: stepReq, inputs: [21] },
          state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 22 } } },
        }),
      );
    });
    const setAttempt = (status: string, outcome: Record<string, unknown>) =>
      adapter.transactionSync((tx) => {
        tx.runSync('DELETE FROM closure_pi_attempts WHERE conversation_id=?', '2380');
        tx.runSync(
          'INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,model_provider,model_id,cutoff,status,admitted_at_ms,settled_at_ms,outcome_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          'att-cli-1',
          '2380',
          '500',
          'generation',
          'antigravity-cli',
          'antigravity-pro',
          '21',
          status,
          2,
          3,
          JSON.stringify(outcome),
        );
      });
    const selectors = createSourceUpdateSelectors(projectDir, 'author', () => {
      throw new Error('unused');
    });
    const nextArtifact = {
      ...seeded.artifact,
      packet: { ...seeded.packet, actionId: 'action-su-next' },
    };
    const validCliOutcome = {
      runBudget: {
        version: 1,
        unit: 'total-tokens',
        budgetRef: seeded.runBudget.budgetRef,
        ceilingTokens: 100_000,
        reservedTokens: 16_000,
        bound: {
          source: 'cli-observed',
          mode: 'cli-observed',
          deadlineMs: 60_000,
          maxVisibleRounds: 6,
          reservationTokens: 16_000,
        },
        observedTokens: 1420,
      },
      cliProviderCompletion: { version: 1, phase: 'final', completedAtMs: 3 },
      cliNativeCompletion: { version: 1, entryId: 22 },
    };

    setAttempt('unknown', validCliOutcome);
    expect(() =>
      adapter.transactionSync((tx) => {
        assertSourceUpdateFamilyRetiredInTx(tx, seeded.operation, 'author');
        assertNativeSourceUpdateNoOverlapInTx(tx, nextArtifact, 'author');
      }),
    ).not.toThrow();
    const answer = adapter.transactionSync((tx) =>
      selectors.sourceUpdateAnswerAtInTx(tx, seeded.operation, seeded.artifact, step, 1),
    );
    expect(answer).toEqual({ stepId: step.id, entryId: '22', raw: '{"ok":true}' });

    for (const badOutcome of [
      {
        runBudget: validCliOutcome.runBudget,
        cliNativeCompletion: validCliOutcome.cliNativeCompletion,
      },
      {
        runBudget: validCliOutcome.runBudget,
        cliProviderCompletion: validCliOutcome.cliProviderCompletion,
      },
      {
        ...validCliOutcome,
        runBudget: {
          ...validCliOutcome.runBudget,
          violation: { actualTokens: 20_000, reservedTokens: 16_000, atMs: 3 },
        },
      },
      {
        runBudget: {
          version: 1,
          unit: 'total-tokens',
          budgetRef: seeded.runBudget.budgetRef,
          ceilingTokens: 100_000,
          reservedTokens: 16_000,
          bound: {
            source: 'validated-hard-model-limits',
            provenance: 'test',
            contextWindow: 100_000,
            maxOutputTokens: 4096,
            requestAmount: 16_000,
          },
        },
        cliProviderCompletion: validCliOutcome.cliProviderCompletion,
        cliNativeCompletion: validCliOutcome.cliNativeCompletion,
      },
    ]) {
      setAttempt('unknown', badOutcome);
      expect(() =>
        adapter.transactionSync((tx) =>
          assertSourceUpdateFamilyRetiredInTx(tx, seeded.operation, 'author'),
        ),
      ).toThrow('native-source-update-resume-usage-unknown');
      expect(() =>
        adapter.transactionSync((tx) =>
          assertNativeSourceUpdateNoOverlapInTx(tx, nextArtifact, 'author'),
        ),
      ).toThrow('native-source-update-overlapping-operation');
      expect(() =>
        adapter.transactionSync((tx) =>
          selectors.sourceUpdateAnswerAtInTx(tx, seeded.operation, seeded.artifact, step, 1),
        ),
      ).toThrow('native-source-update-step-usage-unsettled');
    }
  });
});
