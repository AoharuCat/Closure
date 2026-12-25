import { expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import type {
  Json,
  PiNativePreparationWitness,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  PREPARATION_ORIGIN_MEMO,
  readNativePreparationFacts,
} from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { buildAttemptRunBudgetHoldJson } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { rmBestEffort } from './piDurableFixture';

const wireProvider = 'TEST-stock-http';
const assignmentProvider = `${wireProvider}::cap8b926d75`;
const modelId = 'TEST-stock-model';
const actor = 'TEST-stock-author';
const requestId = 'TEST-stock-original';
const priorId = '11111111-1111-4111-8111-111111111111';
const currentId = '22222222-2222-4222-8222-222222222222';
const hardLimits = {
  version: 1 as const,
  provenance: 'TEST trusted finite bounds',
  contextWindow: 100000,
  maxOutputTokens: 4096,
};

// Synthetic SQLite task/entry/submission records, using the real host schema,
// authority issuer, preparation reader and installed SDK retry classifier.
// No generation, provider, HTTP or model execution occurs in this fixture.
function checkRetry(errorProvider: string, accepted: boolean, changedOrigin = false) {
  const projectPath = mkdtempSync(join(tmpdir(), 'TEST-stock-provider-'));
  let opened: BetterSqliteAdapter | undefined;
  try {
    const db = BetterSqliteAdapter.open(join(projectPath, 'fixture.sqlite'));
    opened = db;
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      tx.execSync(`CREATE TABLE tasks(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);
        CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);
        CREATE TABLE submissions(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL);`);
    });
    const ownerScope = {
      kind: 'project' as const,
      projectPath,
      workId: 'TEST-work',
      registryId: 'TEST-registry',
    };
    const authority = new ClosurePiAuthority(db, {
      defaultActor: actor,
      defaultProjectPath: projectPath,
      defaultOwnerScope: ownerScope,
    });
    const block: PiRunBudgetBindingBlock = {
      version: 1,
      budgetRef: 'TEST-original-budget',
      unit: 'total-tokens',
      ceilingTokens: 500000,
      source: 'ordinary-run-plan',
      sourceRef: 'TEST-original-plan',
      boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
    };
    authority.setAuthority({
      scope: 'conversation',
      scopeId: '11',
      actor,
      projectPath,
      ownerScope,
      model: { provider: assignmentProvider, modelId },
      revisions: {
        'closure.turn-controls': JSON.stringify({
          version: 1,
          budgetRef: block.budgetRef,
          validatedBound: hardLimits,
        }),
      },
    });
    const verdict = db.transactionSync((tx) =>
      authority.adjudicateInTx(tx, 'conversation', '11', {
        actor,
        expectedProjectPath: projectPath,
      }),
    );
    if (!verdict.ok) throw new Error(`TEST authority refused: ${verdict.code}`);
    const binding = {
      conversationId: '11',
      requestId,
      authority: verdict.binding,
      runBudget: block,
    };
    const bindingJson = JSON.stringify(binding);
    const persistedBinding: Json = JSON.parse(bindingJson);
    const user = {
      id: 20,
      conversationId: 11,
      kind: 'pi.user',
      model: [{ role: 'user', content: 'TEST original input, not a captured App request.' }],
    };
    const origin = {
      version: 1,
      conversationId: '11',
      taskId: '18',
      requestId,
      submissionId: 16,
      inputEntryId: 20,
      bindingHash: canonicalJsonHash(persistedBinding),
      inputEntryHash: canonicalJsonHash(user),
    };
    const message: AssistantMessage = {
      role: 'assistant',
      api: 'openai-completions',
      provider: errorProvider,
      model: modelId,
      content: [],
      stopReason: 'error',
      errorMessage: 'fetch failed',
      timestamp: 2000,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    // This is the installed SDK predicate, not a mocked retry classification.
    expect(isRetryableAssistantError(message)).toBe(true);
    const hold = JSON.parse(buildAttemptRunBudgetHoldJson(block, hardLimits, 104096));
    db.transactionSync((tx) => {
      tx.runSync(
        'INSERT INTO tasks VALUES(?,?,?)',
        18,
        11,
        JSON.stringify({
          id: 18,
          conversationId: 11,
          kind: 'pi.generation',
          abortRequested: false,
          state: { status: 'running', checkpoint: { phase: 'request', attempt: 2, cutoff: 21 } },
          memos: {
            [PREPARATION_ORIGIN_MEMO]: {
              version: 1,
              conversationId: 11,
              taskId: 18,
              requestId,
              submissionId: 16,
              inputEntryId: 20,
            },
          },
        }),
      );
      tx.runSync(
        'INSERT INTO submissions VALUES(?,?,?,?)',
        16,
        11,
        requestId,
        JSON.stringify({
          id: 16,
          conversationId: 11,
          type: 'input',
          status: 'placed',
          entry: 20,
          requestId,
        }),
      );
      tx.runSync('INSERT INTO entries VALUES(?,?,?)', 20, 11, JSON.stringify(user));
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        21,
        11,
        JSON.stringify({
          id: 21,
          conversationId: 11,
          byTaskId: 18,
          kind: 'pi.assistant',
          model: [message],
        }),
      );
      tx.runSync(
        'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
        '11',
        requestId,
        canonicalJsonHash(user),
        bindingJson,
        900,
      );
      const insert = (
        id: string,
        ordinal: number,
        status: string,
        cutoff: string,
        admitted: number,
        settled: number | null,
        outcome: object,
      ) =>
        tx.runSync(
          `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,carrier_attempt,actor,model_provider,model_id,
          status,cutoff,admitted_at_ms,settled_at_ms,outcome_json) VALUES(?,?,?,'generation',?,?,?,?,?,?,?,?,?)`,
          id,
          '11',
          '18',
          ordinal,
          actor,
          assignmentProvider,
          modelId,
          status,
          cutoff,
          admitted,
          settled,
          JSON.stringify(outcome),
        );
      insert(priorId, 1, 'unknown', '20', 1000, 2000, {
        ...hold,
        reason: 'fetch failed',
        nativeInputOrigin: changedOrigin
          ? { ...origin, requestId: 'TEST-foreign-original' }
          : origin,
      });
      insert(currentId, 2, 'dispatching', '21', 2001, null, hold);
    });
    const before = db.transactionSync((tx) =>
      tx.allSync('SELECT * FROM closure_pi_attempts ORDER BY carrier_attempt'),
    );
    const witness: PiNativePreparationWitness = {
      kind: 'model-preparation',
      projectPath,
      conversationId: '11',
      taskId: '18',
      phase: 'generation',
      ordinal: 2,
      attemptId: currentId,
    };
    let refusal: unknown;
    let result: ReturnType<typeof readNativePreparationFacts> | undefined;
    try {
      result = db.transactionSync((tx) =>
        readNativePreparationFacts(tx, { witness, authority, actor, projectPath }),
      );
    } catch (error) {
      refusal = error;
    }
    const after = db.transactionSync((tx) =>
      tx.allSync<{ status: string; outcome_json: string; usage_json: string | null }>(
        'SELECT * FROM closure_pi_attempts ORDER BY carrier_attempt',
      ),
    );
    expect(after).toEqual(before);
    expect(after[0].status).toBe('unknown');
    expect(after[0].usage_json).toBeNull();
    expect(JSON.parse(after[0].outcome_json).runBudget).toMatchObject({
      budgetRef: block.budgetRef,
      reservedTokens: 104096,
    });
    expect(JSON.parse(after[0].outcome_json).runBudget.settledTokens).toBeUndefined();
    expect(JSON.parse(after[1].outcome_json).runBudget.settledTokens).toBeUndefined();
    expect(after[1].status).toBe('dispatching');
    process.stdout.write(
      `TEST_STOCK_RETRY_PROVIDER ${JSON.stringify({
        errorProvider,
        assignmentProvider,
        changedOrigin,
        sdkRetryable: true,
        accepted: refusal === undefined,
        refusal: refusal instanceof Error ? refusal.message : null,
        priorCost: {
          status: after[0].status,
          reservedTokens: 104096,
          usage: null,
          settledTokensPresent: false,
        },
      })}\n`,
    );
    if (accepted) {
      expect(refusal).toBeUndefined();
      expect(result?.carrier.model).toEqual({ provider: assignmentProvider, modelId });
      expect(result?.originalRequestId).toBe(requestId);
      expect(result?.block).toEqual(block);
    } else {
      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).toBe('native-preparation-other-attempt-unsettled');
    }
  } finally {
    try {
      opened?.close();
    } finally {
      rmBestEffort(projectPath);
    }
  }
}

it('qualifies the exact assignment-provider error while retaining its unknown cost', () => {
  checkRetry(assignmentProvider, true);
});
it('qualifies the real-key wire error for the same assigned provider while retaining its unknown cost', () => {
  checkRetry(wireProvider, true);
});
it('refuses a genuinely foreign error provider without changing either hold', () => {
  checkRetry('TEST-foreign-http', false);
});
it('refuses a different capability assignment even when its real key matches', () => {
  checkRetry(`${wireProvider}::cap00000000`, false);
});
it('refuses a changed original input identity even with the accepted real-key wire error', () => {
  checkRetry(wireProvider, false, true);
});
