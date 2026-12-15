import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  enhancedGenerationConfigSchema,
  type Json,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import {
  createEnhancedGenerationEngine,
  type EnhancedCandidate,
  type EnhancedRequirementIR,
} from '../../../../agent/src/runtime/enhancedGeneration';
import {
  runNativeEnhancedGoal,
  type NativeEnhancedGoalHost,
} from '../../main/runtime/piDurable/nativeEnhancedGoal';
import {
  installNativeEnhancedGoalSchema,
  readNativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
  type NativeEnhancedGoalState,
} from '../../main/runtime/piDurable/nativeEnhancedGoalStore';
import {
  nativeEnhancedValidator,
  prepareNativeEnhancedProgram,
  type NativeEnhancedDecide,
} from '../../main/runtime/piDurable/nativeEnhancedRequirements';
import { nativeDecisionIdentity } from '../../main/runtime/piDurable/nativeDecisionIdentity';
import { nativeEnhancedBudgetFailureDimension } from '../../main/runtime/piDurable/nativeEnhancedBudget';
import {
  emptyBudgetUsage,
  multiUnitAdmissionRefusal,
} from '../../main/runtime/piDurable/multiUnitBudget';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { rmBestEffort } from '../rmBestEffort';

const root = mkdtempSync(path.join(tmpdir(), 'native-enhanced-recovery-'));
afterAll(() => rmBestEffort(root));
let ordinal = 0;
const selection = {
  modelRef: { keyId: 'judge', modelId: 'gemini-decision-1' },
  connection: {
    backend: 'google-decisions' as const,
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
  },
};
const capture = {
  version: 1 as const,
  generators: [],
  evaluator: selection,
  config: enhancedGenerationConfigSchema.parse({
    manualEnabled: true,
    executionMode: 'tvd',
    evaluator: selection.modelRef,
  }),
};
const sources = [
  {
    id: 'original-native-input',
    revision: 'original-revision',
    kind: 'requirements' as const,
    text: 'Save the complete body saved edit.',
  },
];
const fields = [{ name: 'content', type: 'string' as const }];
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const decide: NativeEnhancedDecide = async (request) => ({
  ...request,
  model: selection.modelRef,
  backend: selection.connection.backend,
  answers: request.questions.map((question) => ({
    id: question.id,
    type: 'choice' as const,
    value: question.id === 'fidelity' ? 'faithful' : 'completed',
  })),
});
const input = (id: string): PiNativeEnhancedGoalRunInput => ({
  ref: {
    operation: { projectPath: root, sessionId: id, originalRequestId: 'original' },
    goalKey: id,
  },
  family: 'chat',
  role: 'draft',
  fields,
  materials: [],
  abort: new AbortController().signal,
  validateSource: async () => {},
});

describe('native enhanced recovery across persisted step boundaries', () => {
  it('retains an active TVD checkpoint across cooperative batches without requiring Continue', async () => {
    const goal = input(`cooperative-${++ordinal}`),
      adapter = BetterSqliteAdapter.open(path.join(root, `${ordinal}.sqlite`));
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
    let solves = 0,
      published = 0;
    const propose = vi.fn(async (prompt: string) => {
      const supplied = JSON.parse(prompt),
        anchor = {
          id: supplied.sources[0].id,
          revision: supplied.sources[0].revision,
          hash: supplied.sources[0].hash,
          locator: `utf16:0:${sources[0]!.text.length}`,
        };
      return {
        content: JSON.stringify({
          version: 'closure-requirements/1',
          revision: 'cooperative-ir',
          sources: supplied.sources.map(
            ({ id, revision, hash }: { id: string; revision: string; hash: string }) => ({
              id,
              revision,
              hash,
            }),
          ),
          requirements: [{ id: 'body', interpretation: 'structured', anchors: [anchor] }],
          fields,
          assertions: [
            {
              id: 'body',
              requirementIds: ['body'],
              anchors: [anchor],
              predicate: { kind: 'equals', path: ['content'], value: 'saved edit' },
            },
          ],
          expression: { op: 'assertion', id: 'body' },
          materials: [],
        }),
      };
    });
    const normal = vi.fn(async () => ({ kind: 'failed' as const }));
    const host: NativeEnhancedGoalHost = {
      capture,
      sources,
      scope: { operationId: 'original-operation', requestId: goal.ref.goalKey, signal: goal.abort },
      read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
      save: (state, expected) =>
        adapter.transactionSyncQueued((tx) =>
          writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
        ),
      assertCurrent: async () => {},
      decide,
      propose,
      solve: async (workspace) => {
        const current = await workspace.executeTool('tvd_read_data', {});
        if (!current.ok) throw new Error(current.code);
        const rev = (current.value as { revision: number }).revision;
        const edit = await workspace.executeTool('tvd_write_data', {
          expectedRevision: rev,
          data: { content: ++solves === 12 ? 'saved edit' : `progressive-draft-${solves}` },
        });
        if (!edit.ok) throw new Error(edit.code);
      },
      classify: async () => ({ effective: true, pending: false, references: [] }),
      stopReason: () => ({ kind: 'host-fault', step: 'unexpected-cooperative-failure' }),
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      normal,
      executeTool: async () => {
        throw new Error('unused');
      },
      publish: async () => {
        published++;
        return { delivered: true };
      },
      validatePublished: async () => published === 1,
    };
    try {
      const first = await runNativeEnhancedGoal(goal, consumer, host);
      expect(first.view).toMatchObject({ completed: false, stage: 'tvd', canContinue: false });
      expect((await host.read())!.state).toMatchObject({
        cooperativeYield: true,
        continueActionIds: [],
      });
      expect((await host.read())!.state.processingReason).toBeUndefined();
      const second = await runNativeEnhancedGoal(goal, consumer, host);
      expect(second.view).toMatchObject({ completed: true, publication: 'confirmed' });
      expect(solves).toBe(12);
      expect(published).toBe(1);
      expect(normal).toHaveBeenCalledTimes(0);
      expect(propose).toHaveBeenCalledTimes(1);
      expect((await host.read())!.state.continueActionIds).toEqual([]);
    } finally {
      await adapter.close();
    }
  });
  it('reopens a genuine workspace edit from SQLite and revalidates the same candidate before publishing', async () => {
    const goal = input(`cold-${++ordinal}`),
      database = path.join(root, `${ordinal}.sqlite`),
      output = path.join(root, `${ordinal}.txt`);
    const originalSha256 = nativeDecisionIdentity({
      sources,
      fields,
      role: goal.role,
      family: goal.family,
      capture,
    });
    let adapter = BetterSqliteAdapter.open(database);
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
    let revision = 0;
    const save = async (state: NativeEnhancedGoalState) => {
      revision = await adapter.transactionSyncQueued((tx) =>
        writeNativeEnhancedGoalState(tx, state, revision, Date.now()),
      );
    };
    const program = await prepareNativeEnhancedProgram({
      goalId: goal.ref.goalKey,
      sources,
      fields,
      assertCurrent: async () => {},
      decide,
      propose: async (prompt) => {
        const supplied = JSON.parse(prompt),
          anchor = { ...supplied.sources[0], locator: `utf16:0:${sources[0]!.text.length}` };
        delete anchor.kind;
        delete anchor.text;
        const ir: EnhancedRequirementIR = {
          version: 'closure-requirements/1',
          revision: 'original-ir',
          sources: supplied.sources.map(
            ({ id, revision, hash }: { id: string; revision: string; hash: string }) => ({
              id,
              revision,
              hash,
            }),
          ),
          requirements: [{ id: 'body', interpretation: 'structured', anchors: [anchor] }],
          fields,
          assertions: [
            {
              id: 'body',
              requirementIds: ['body'],
              anchors: [anchor],
              predicate: { kind: 'equals', path: ['content'], value: 'saved edit' },
            },
          ],
          expression: { op: 'assertion', id: 'body' },
          materials: [],
        };
        return JSON.stringify(ir);
      },
    });
    const validator = nativeEnhancedValidator({
      program,
      originalSources: sources,
      qualificationRef: nativeDecisionIdentity(selection),
      decide,
      assertCurrent: async () => {},
    });
    const scope = {
      operationId: 'same-native-operation',
      requestId: goal.ref.goalKey,
      signal: goal.abort,
    };
    const { abort: _abort, validateSource: _validate, ...descriptor } = goal;
    const state: NativeEnhancedGoalState = {
      ref: goal.ref,
      family: goal.family,
      originalSha256,
      completed: false,
      stage: 'tvd',
      effective: true,
      rejectedHashes: [],
      classificationReferences: [],
      normalAttempts: 1,
      initialNormalComplete: true,
      nextTaggedIndex: 0,
      solverAttempts: 1,
      continueActionIds: [],
      publication: { status: 'pending' },
      requirements: program.ir,
      fidelity: program.fidelity,
      input: descriptor,
    };
    let edited: EnhancedCandidate | undefined;
    const engine = createEnhancedGenerationEngine<Json>({
      scope,
      validator,
      host: {
        gate: async () => ({ allowed: true }),
        normal: async () => ({ kind: 'failed' }),
        solve: async (workspace) => {
          const edit = await workspace.executeTool('tvd_write_data', {
            expectedRevision: 0,
            data: { content: 'saved edit' },
          });
          if (!edit.ok) throw new Error(edit.code);
          edited = edit.value as EnhancedCandidate;
          state.pendingTvdData = edited;
          await save(state);
          // The durable edit committed, but the enclosing solver step checkpoint
          // has not. Discard this in-memory engine just as after process loss.
          throw new Error('process-boundary-after-durable-edit');
        },
        readMaterial: async () => {
          throw new Error('no material');
        },
        publish: async () => {
          throw new Error('old process cannot publish');
        },
      },
    });
    await engine.advance();
    await engine.advance();
    state.engine = engine.checkpoint();
    await save(state);
    await engine.advance();
    expect(edited?.data).toEqual({ content: 'saved edit' });
    await adapter.close();
    adapter = BetterSqliteAdapter.open(database);
    try {
      const saved = await adapter.transactionSyncQueued((tx) =>
        readNativeEnhancedGoalState(tx, goal.ref),
      );
      expect(saved!.state.pendingTvdData).toEqual(edited);
      expect(saved!.state.engine!.phase).toBe('solver');
      const judged: unknown[] = [];
      const freshHost: NativeEnhancedGoalHost = {
        capture,
        scope,
        sources,
        read: () =>
          adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
        save: (next, expected) =>
          adapter.transactionSyncQueued((tx) =>
            writeNativeEnhancedGoalState(tx, next, expected, Date.now()),
          ),
        assertCurrent: async () => {},
        decide: async (request) => {
          judged.push(request);
          return decide(request);
        },
        propose: async () => {
          throw new Error('must not recompile');
        },
        solve: async () => {
          throw new Error('must not replace the saved edit');
        },
        classify: async () => ({ effective: true, pending: false, references: [] }),
        stopReason: () => ({ kind: 'host-fault', step: 'unexpected-recovery-failure' }),
      };
      const normal = vi.fn(async () => {
        throw new Error('must not rerun normal');
      });
      const consumer: PiNativeEnhancedGoalConsumer = {
        normal,
        executeTool: async () => {
          throw new Error('no external tool');
        },
        publish: async ({ data, candidateSha256 }) => {
          expect(candidateSha256).toBe(edited!.hash);
          writeFileSync(output, String(data.content));
          return { path: output, sha256: sha(readFileSync(output, 'utf8')) };
        },
        validatePublished: async ({ data, receipt }) =>
          readFileSync(output, 'utf8') === data.content &&
          (receipt as { sha256: string }).sha256 === sha(String(data.content)),
      };
      const result = await runNativeEnhancedGoal(goal, consumer, freshHost);
      expect(result.view).toMatchObject({ completed: true, publication: 'confirmed' });
      expect(result.data).toEqual(edited!.data);
      expect(normal).not.toHaveBeenCalled();
      expect(judged).toHaveLength(2);
      const final = await freshHost.read();
      expect(final!.state.candidate).toEqual(edited);
      expect(final!.state.pendingTvdData).toBeUndefined();
    } finally {
      await adapter.close();
    }
  });

  it('releases a complete non-triggering normal candidate without buying goal judgments', async () => {
    const goal = input(`ordinary-${++ordinal}`),
      database = path.join(root, `${ordinal}.sqlite`),
      adapter = BetterSqliteAdapter.open(database);
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
    const ordinaryCapture = {
      ...capture,
      config: enhancedGenerationConfigSchema.parse({
        manualEnabled: false,
        sexAuto: { enabled: true, threshold: 'S4' },
        classifier: selection.modelRef,
        evaluator: selection.modelRef,
      }),
      classifier: selection,
    };
    const paid = vi.fn(decide),
      normal = vi.fn(async () => ({
        kind: 'candidate' as const,
        data: { content: 'ordinary accepted output' },
      }));
    const published: Json[] = [];
    const host: NativeEnhancedGoalHost = {
      capture: ordinaryCapture,
      sources,
      scope: { operationId: 'original-operation', requestId: goal.ref.goalKey, signal: goal.abort },
      read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
      save: (state, expected) =>
        adapter.transactionSyncQueued((tx) =>
          writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
        ),
      assertCurrent: async () => {},
      decide: paid,
      propose: async () => {
        throw new Error('not effective');
      },
      solve: async () => {
        throw new Error('not effective');
      },
      classify: async () => ({ effective: false, pending: false, references: [] }),
      stopReason: () => ({ kind: 'host-fault', step: 'unexpected-normal-failure' }),
    };
    try {
      const result = await runNativeEnhancedGoal(
        goal,
        {
          normal,
          executeTool: async () => {
            throw new Error('unused');
          },
          publish: async ({ data }) => {
            published.push(data);
            return { delivered: true };
          },
          validatePublished: async ({ data, receipt }) =>
            published[0] === data && (receipt as { delivered: boolean }).delivered,
        },
        host,
      );
      expect(result.view).toMatchObject({ completed: true, publication: 'confirmed' });
      expect(paid).not.toHaveBeenCalled();
      expect(normal).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });
});

describe('actual native budget refusal dimensions', () => {
  it.each([{ tokens: 0 }, { billableRequests: 0 }, { decisions: 0 }, { moneyMicros: { USD: 0 } }])(
    'retains the actual configured dimension: %j',
    (limits) => {
      const upperBounds = { tokens: 1, billableRequests: 1, decisions: 1, moneyMicros: { USD: 1 } };
      const refusal = multiUnitAdmissionRefusal(
        { version: 1, rootOperationId: 'root', operationId: 'op', cancelGeneration: 0, limits },
        emptyBudgetUsage(),
        { version: 1, upperBounds, provenance: 'fixture' },
      );
      const expected = limits.moneyMicros ? 'money:USD' : Object.keys(limits)[0];
      expect(nativeEnhancedBudgetFailureDimension(refusal!)).toBe(expected);
    },
  );
  it('interprets the legacy domain as token accounting, never as a dimension', () => {
    expect(
      nativeEnhancedBudgetFailureDimension(
        'run-budget-exceeded: domain original-budget consumed 5 + held 6 + request 7 > ceiling 8',
      ),
    ).toBe('tokens');
    expect(
      nativeEnhancedBudgetFailureDimension(
        'run-budget-exceeded:tokens occupied 1 + request 1 > ceiling 1',
      ),
    ).toBe('tokens');
    expect(nativeEnhancedBudgetFailureDimension('a normal host error')).toBeUndefined();
  });
});
