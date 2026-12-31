import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';
import {
  createGatewayModels,
  resolveAssignmentProviderId,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';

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
const ref = { keyId: 'finite-result-route', modelId: 'finite-http' };
const projects: string[] = [];
const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  for (const project of projects.splice(0)) rmBestEffort(project);
});

describe('ordinary one-shot exact physical result identity', () => {
  it.each(['configuration', 'assignment'] as const)(
    'accepts the qualified %s projection and exact cold replay, rejecting corrupt provenance',
    async (projection) => {
      const projectPath = mkdtempSync(join(tmpdir(), 'native-result-route-'));
      projects.push(projectPath);
      const generation = { responseMode: 'json' as const };
      const alias = resolveAssignmentProviderId(ref.keyId, true, [], 64, generation);
      const physical = vi.fn(async (call: GatewayDispatchCall) => {
        await call.native.preparation!.assertCurrent();
        call.native.onMessage!({
          role: 'assistant',
          api: 'openai-completions',
          provider: projection === 'configuration' ? ref.keyId : alias,
          model: ref.modelId,
          content: [{ type: 'text', text: 'exact frozen producer' }],
          stopReason: 'stop',
          timestamp: Date.now(),
          usage: {
            input: 4,
            output: 3,
            totalTokens: 7,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        });
        return {
          model: ref.modelId,
          text: 'exact frozen producer',
          finishReason: 'stop' as const,
          usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 },
        };
      });
      const gateway = createGatewayModels({ gatewayDispatch: physical });
      gateway.setModelHardLimits(ref.keyId, ref.modelId, {
        version: 1,
        provenance: 'finite-result-responder',
        contextWindow: 256,
        maxOutputTokens: 128,
      });
      const options = {
        projectPath,
        gateway,
        resolveExternalModel: finiteHttpModelResolver([ref]),
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 10000 }) },
      };
      const host = await openClosureDialogueHost(options);
      hosts.push(host);
      const request = {
        projectPath,
        source: 'exact-result-fixture',
        invocationKey: 'author-current-action',
        attempt: 1,
        modelRef: ref,
        userContent: 'finite original input',
        maxOutputTokens: 64,
        generation,
        runPlan: { planId: 'finite-original' },
      };
      const first = await host.ports.runNativeOneShot(request);
      expect(first).toMatchObject({
        modelRef: ref,
        content: 'exact frozen producer',
        replayed: false,
      });
      expect(physical).toHaveBeenCalledOnce();
      await host.close();
      hosts.pop();
      const cold = await openClosureDialogueHost(options);
      hosts.push(cold);
      expect(await cold.ports.runNativeOneShot(request)).toMatchObject({
        modelRef: ref,
        nativeEntryId: first.nativeEntryId,
        replayed: true,
      });
      const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
      try {
        const entry = db
          .prepare('SELECT record FROM entries WHERE id=?')
          .get(Number(first.nativeEntryId)) as { record: string };
        const attempt = db
          .prepare("SELECT * FROM closure_pi_attempts WHERE status='settled'")
          .get() as Record<string, unknown>;
        expect(attempt.model_provider).toBe(alias);
        for (const variant of [
          'wrong-key',
          'unminted-suffix',
          'wrong-model',
          'foreign-task',
          'foreign-actor',
          'foreign-attempt-model',
          'forged-assignment',
        ] as const) {
          const changed = JSON.parse(entry.record);
          if (variant === 'wrong-key') changed.model[0].provider = 'foreign-key';
          if (variant === 'unminted-suffix')
            changed.model[0].provider = `${ref.keyId}::gen0000000000000000`;
          if (variant === 'wrong-model') changed.model[0].model = 'foreign-model';
          if (variant === 'foreign-task') changed.byTaskId = Number(changed.byTaskId) + 100000;
          if (variant === 'foreign-actor')
            db.prepare(
              "UPDATE closure_pi_attempts SET actor='foreign-actor' WHERE attempt_id=?",
            ).run(attempt.attempt_id);
          if (variant === 'foreign-attempt-model')
            db.prepare(
              "UPDATE closure_pi_attempts SET model_id='foreign-model' WHERE attempt_id=?",
            ).run(attempt.attempt_id);
          if (variant === 'forged-assignment')
            db.prepare('UPDATE closure_pi_attempts SET model_provider=? WHERE attempt_id=?').run(
              `${ref.keyId}::cap00000000`,
              attempt.attempt_id,
            );
          db.prepare('UPDATE entries SET record=? WHERE id=?').run(
            JSON.stringify(changed),
            Number(first.nativeEntryId),
          );
          const before = db.prepare('SELECT * FROM closure_pi_attempts').all();
          await expect(cold.ports.runNativeOneShot(request), variant).rejects.toThrow();
          expect(physical, variant).toHaveBeenCalledOnce();
          expect(db.prepare('SELECT * FROM closure_pi_attempts').all(), variant).toEqual(before);
          db.prepare('UPDATE entries SET record=? WHERE id=?').run(
            entry.record,
            Number(first.nativeEntryId),
          );
          db.prepare(
            'UPDATE closure_pi_attempts SET actor=?,model_provider=?,model_id=? WHERE attempt_id=?',
          ).run(attempt.actor, attempt.model_provider, attempt.model_id, attempt.attempt_id);
        }
      } finally {
        db.close();
      }
    },
  );
});
