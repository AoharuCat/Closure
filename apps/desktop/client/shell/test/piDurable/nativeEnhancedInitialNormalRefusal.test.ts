import { describe, expect, it } from 'vitest';
import type { EnhancedScope } from '@closure/desktop-agent';
import type {
  Json,
  PiNativeEnhancedGoalConsumer,
  PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import {
  runNativeEnhancedGoal,
  type NativeEnhancedGoalHost,
} from '../../main/runtime/piDurable/nativeEnhancedGoal';
import type { NativeEnhancedGoalState } from '../../main/runtime/piDurable/nativeEnhancedGoalStore';

function createScope(): EnhancedScope {
  const controller = new AbortController();
  return {
    operationId: 'op-initial-refusal',
    requestId: 'req-initial-refusal',
    signal: controller.signal,
  } as EnhancedScope;
}

function createInput(): PiNativeEnhancedGoalRunInput {
  return {
    ref: {
      operation: {
        projectPath: 'C:/tmp/test-project',
        sessionId: 'sess-tvd-refusal',
        originalRequestId: 'req-tvd-refusal',
      },
      goalKey: 'goal-tvd-refusal',
    },
    family: 'write',
    role: 'chapter-writer',
    fields: [{ name: 'draft', type: 'string' }],
    materials: [],
    abort: new AbortController().signal,
    validateSource: () => undefined,
  };
}

function createHostHarness(options?: { failSaveOnPaused?: boolean }) {
  let stored: { revision: number; state: NativeEnhancedGoalState } | undefined;
  const savedStages: string[] = [];

  const host: NativeEnhancedGoalHost = {
    capture: {
      version: 1,
      config: {
        manualEnabled: true,
        executionMode: 'tvd',
        safetyRefusalFallback: true,
        directModels: [],
        taggedRetry: {
          enabled: true,
          models: [{ keyId: 'k-tagged', modelId: 'tagged-model-1' }],
        },
        tvdModel: {
          mode: 'specific',
          model: { keyId: 'k-tvd', modelId: 'tvd-model-1' },
          models: [],
        },
      },
      evaluator: { keyId: 'k-eval', modelId: 'eval-model-1' },
    } as unknown as NativeEnhancedGoalHost['capture'],
    scope: createScope(),
    sources: [{ kind: 'requirements', id: 'src-1', revision: '1', text: 'Write scene cleanly' }],
    forceEffective: true,
    async read() {
      return stored
        ? { revision: stored.revision, state: structuredClone(stored.state) }
        : undefined;
    },
    async save(state, revision) {
      savedStages.push(state.stage);
      if (options?.failSaveOnPaused && state.stage === 'resource-paused') {
        throw new Error('sqlite-busy-on-catch-save');
      }
      stored = { revision: revision + 1, state: structuredClone(state) };
      return stored.revision;
    },
    async assertCurrent() {},
    async decide() {
      return {
        answers: [{ id: 'goal', type: 'choice', value: 'completed' }],
      } as Awaited<ReturnType<NativeEnhancedGoalHost['decide']>>;
    },
    async propose() {
      return { content: '{}' };
    },
    async solve() {},
    async classify() {
      return { effective: true, pending: false, references: [] };
    },
    isSafetyRefusal(cause) {
      return cause instanceof Error && /PROHIBITED_CONTENT|content_filter/i.test(cause.message);
    },
    stopReason(cause) {
      return {
        kind: 'runtime-error',
        detail: cause instanceof Error ? cause.message : String(cause),
      } as unknown as ReturnType<NativeEnhancedGoalHost['stopReason']>;
    },
  };

  return { host, savedStages };
}

describe('nativeEnhancedGoal TVD initial normal refusal & catch save safety', () => {
  it('catches primary-model safety refusal during shouldTryInitialNormal and falls through to taggedRetry instead of pausing', async () => {
    const { host } = createHostHarness();
    const calls: string[] = [];

    const consumer: PiNativeEnhancedGoalConsumer = {
      async normal(req) {
        calls.push(req.strategy);
        if (req.strategy === 'normal') {
          throw new Error('HTTP 400 PROHIBITED_CONTENT');
        }
        return {
          kind: 'candidate',
          data: { draft: 'Recovered by tagged retry model' } as Record<string, Json>,
        };
      },
      async executeTool() {
        return { output: '{}', isError: false };
      },
      async publish({ data }) {
        return { published: true, len: String(data.draft ?? '').length };
      },
      async validatePublished() {
        return true;
      },
    };

    const res = await runNativeEnhancedGoal(createInput(), consumer, host);

    expect(calls).toEqual(['normal', 'tagged']);
    expect(res.view.completed).toBe(true);
    expect(res.view.stage).not.toBe('resource-paused');
    expect(res.data).toEqual({ draft: 'Recovered by tagged retry model' });
  });

  it('preserves original root-cause error when catch-block save() throws a secondary storage error', async () => {
    const { host } = createHostHarness({ failSaveOnPaused: true });
    const originalError = new Error('primary-upstream-timeout-504');
    const consumer: PiNativeEnhancedGoalConsumer = {
      async normal() {
        throw originalError;
      },
      async executeTool() {
        return { output: '{}', isError: false };
      },
      async publish() {
        return {};
      },
      async validatePublished() {
        return true;
      },
    };

    await expect(runNativeEnhancedGoal(createInput(), consumer, host)).rejects.toThrow(
      'primary-upstream-timeout-504',
    );
  });
});
