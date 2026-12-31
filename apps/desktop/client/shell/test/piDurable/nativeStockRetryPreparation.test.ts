import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME, type PiNativeTurnEvent } from '@closure/shared-contracts';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: () => {
      throw new Error('finite resolver required');
    },
    handleGenerateText: () => {
      throw new Error('real provider forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('real provider forbidden');
    },
  })),
);
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';

const ref = { keyId: 'finite-stock-retry', modelId: 'synthetic-http' };
const hosts: ClosureDialogueHost[] = [];
const projects: string[] = [];
afterEach(async () => {
  _setModelConfigDirForTest(null);
  while (hosts.length) await hosts.pop()!.close();
  for (const project of projects.splice(0)) rmBestEffort(project);
});
type Attempt = {
  attempt_id: string;
  task_id: string;
  carrier_attempt: number;
  status: string;
  outcome_json: string;
  settled_at_ms: number | null;
};
const variants = [
  'normal',
  'active',
  'foreign-origin',
  'missing-origin',
  'corrupt-origin',
  'ordinal-gap',
  'foreign-model',
  'foreign-actor',
  'unknown-effect',
  'cli-invocation',
] as const;

describe('actual HTTP stock retry preparation lineage', () => {
  it.each(variants)(
    'retains unknown costs and qualifies only the exact completed model error (%s)',
    async (variant) => {
      const projectPath = mkdtempSync(join(tmpdir(), 'native-stock-retry-'));
      projects.push(projectPath);
      _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));
      const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
      let dispatches = 0;
      const gateway = createGatewayModels({
        gatewayDispatch: async () => {
          dispatches++;
          if (dispatches === 1) throw new Error('synthetic 503 service overloaded');
          if (dispatches !== 2) throw new Error('unqualified extra HTTP request');
          return {
            model: ref.modelId,
            text: 'Recovered HTTP response.',
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 4, totalTokens: 9 },
          };
        },
      });
      gateway.setModelHardLimits(ref.keyId, ref.modelId, {
        version: 1,
        provenance: 'bounded synthetic stock-retry responder',
        contextWindow: 1024,
        maxOutputTokens: 256,
      });
      const host = await openClosureDialogueHost({
        projectPath,
        gateway,
        resolveExternalModel: finiteHttpModelResolver([ref]),
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 10000 }) },
      });
      hosts.push(host);
      const events: PiNativeTurnEvent[] = [];
      let first: Attempt | undefined;
      let retainedFirst: Attempt | undefined;
      const onEvent = (event: PiNativeTurnEvent) => {
        events.push(event);
        if (event.kind !== 'assistant' || event.stopReason !== 'error' || first) return;
        const db = new Database(dbPath);
        try {
          first = db
            .prepare(
              'SELECT attempt_id,task_id,carrier_attempt,status,outcome_json,settled_at_ms FROM closure_pi_attempts WHERE carrier_attempt=1',
            )
            .get() as Attempt;
          expect(first.status).toBe('unknown');
          expect(first.settled_at_ms).not.toBeNull();
          const facts = JSON.parse(first.outcome_json);
          if (variant === 'active')
            db.prepare(
              "UPDATE closure_pi_attempts SET status='dispatching',settled_at_ms=NULL WHERE attempt_id=?",
            ).run(first.attempt_id);
          if (variant === 'foreign-origin') facts.nativeInputOrigin.requestId = 'foreign-request';
          if (variant === 'missing-origin') delete facts.nativeInputOrigin;
          if (variant === 'corrupt-origin') facts.nativeInputOrigin.bindingHash = '0'.repeat(64);
          if (variant === 'ordinal-gap')
            db.prepare('UPDATE closure_pi_attempts SET carrier_attempt=7 WHERE attempt_id=?').run(
              first.attempt_id,
            );
          if (variant === 'foreign-model')
            db.prepare(
              "UPDATE closure_pi_attempts SET model_id='foreign-model' WHERE attempt_id=?",
            ).run(first.attempt_id);
          if (variant === 'foreign-actor')
            db.prepare(
              "UPDATE closure_pi_attempts SET actor='foreign-actor' WHERE attempt_id=?",
            ).run(first.attempt_id);
          if (variant === 'cli-invocation')
            facts.cliInvocation = {
              version: 1,
              originalRequestId: 'stock-original',
              taskId: first.task_id,
            };
          if (variant === 'unknown-effect') {
            const entry = db
              .prepare('SELECT record FROM entries WHERE id=?')
              .get(Number(event.nativeEntryId)) as { record: string };
            const record = JSON.parse(entry.record);
            record.model[0].content.push({
              type: 'toolCall',
              id: 'unqualified-effect',
              name: 'write_file',
              arguments: {},
            });
            db.prepare('UPDATE entries SET record=? WHERE id=?').run(
              JSON.stringify(record),
              Number(event.nativeEntryId),
            );
          }
          db.prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?').run(
            JSON.stringify(facts),
            first.attempt_id,
          );
          retainedFirst = db
            .prepare(
              'SELECT attempt_id,task_id,carrier_attempt,status,outcome_json,settled_at_ms FROM closure_pi_attempts WHERE attempt_id=?',
            )
            .get(first.attempt_id) as Attempt;
        } finally {
          db.close();
        }
      };
      const result = await host.ports.runNativeTurn(
        {
          projectPath,
          sessionId: 'stock-session',
          requestId: 'stock-original',
          modelRef: ref,
          userContent: 'A finite read-only synthetic request.',
          tools: [],
          permissionMode: 'readonly',
          runPlan: { planId: 'finite-original' },
          abort: new AbortController().signal,
          onEvent,
        },
        async () => {
          throw new Error('model-only retry cannot execute a tool');
        },
      );
      const db = new Database(dbPath, { readonly: true });
      try {
        const attempts = db
          .prepare(
            'SELECT attempt_id,task_id,carrier_attempt,status,outcome_json,settled_at_ms FROM closure_pi_attempts ORDER BY rowid',
          )
          .all() as Attempt[];
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).toEqual(retainedFirst);
        expect(attempts[1].task_id).toBe(first!.task_id);
        const oldHold = JSON.parse(attempts[0].outcome_json).runBudget;
        expect(oldHold.reservedTokens).toBe(1280);
        expect(oldHold.settledTokens).toBeUndefined();
        const newHold = JSON.parse(attempts[1].outcome_json ?? 'null')?.runBudget;
        if (variant === 'active') {
          expect(attempts[1].status).toBe('denied');
          expect(attempts[1].outcome_json).toBeNull();
        } else {
          expect(newHold.budgetRef).toBe(oldHold.budgetRef);
          expect(newHold.ceilingTokens).toBe(10000);
          expect(newHold.reservedTokens).toBe(1280);
        }
        if (variant === 'normal') {
          expect(result.status, JSON.stringify(result)).toBe('completed');
          expect(dispatches).toBe(2);
          expect(attempts[1].status).toBe('settled');
          expect(newHold.settledTokens).toBe(9);
          expect(JSON.parse(attempts[1].outcome_json).nativeInputOrigin).toEqual(
            JSON.parse(attempts[0].outcome_json).nativeInputOrigin,
          );
        } else {
          expect(result.status, JSON.stringify(result)).toBe('error');
          expect(dispatches).toBe(1);
          if (variant !== 'active') {
            expect(attempts[1].status).toBe('unknown');
            expect(newHold.settledTokens).toBeUndefined();
          }
        }
        const task = JSON.parse(
          (
            db.prepare('SELECT record FROM tasks WHERE id=?').get(Number(first!.task_id)) as {
              record: string;
            }
          ).record,
        );
        expect(task.state.status).toBe('terminal');
        expect(
          events.filter((event) => event.kind === 'assistant' && event.stopReason === 'error'),
        ).toHaveLength(variant === 'normal' || variant === 'active' ? 1 : 2);
        expect(
          db
            .prepare(
              "SELECT count(*) AS n FROM tasks WHERE json_extract(record,'$.kind')='pi.tool'",
            )
            .get(),
        ).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    },
    15000,
  );
});
