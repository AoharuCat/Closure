import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  enhancedGenerationConfigSchema,
  type NativeReadContext,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import { captureNativeEnhancedGeneration } from '../../main/runtime/piDurable/nativeEnhancedCapture';
import {
  runNativeEnhancedGoal,
  type NativeEnhancedGoalHost,
} from '../../main/runtime/piDurable/nativeEnhancedGoal';
import {
  installNativeEnhancedGoalSchema,
  readNativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
} from '../../main/runtime/piDurable/nativeEnhancedGoalStore';
import { NativeResearchManifestCapture } from '../../main/runtime/piDurable/nativeResearchManifest';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { rmBestEffort } from '../rmBestEffort';

const root = mkdtempSync(path.join(tmpdir(), 'native-enhanced-no-eval-'));
afterAll(() => rmBestEffort(root));

let seq = 0;

function makeGoalInput(
  id: string,
  overrides?: Partial<PiNativeEnhancedGoalRunInput>,
): PiNativeEnhancedGoalRunInput {
  return {
    ref: {
      operation: { projectPath: root, sessionId: id, originalRequestId: `req-${id}` },
      goalKey: id,
    },
    family: 'write',
    role: 'writer-draft',
    fields: [
      { name: 'title', type: 'string' },
      { name: 'content', type: 'string' },
    ],
    materials: [],
    abort: new AbortController().signal,
    validateSource: async () => {},
    ...overrides,
  };
}

describe('P0-4 Link 1 & 2 & 3: evaluator-less TVD, safetyRefusal fallback, forceDirect', () => {
  it('captureNativeEnhancedGeneration arms tvd without evaluator when direct/tvd models exist', () => {
    const config = enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tvd',
      directModel: { keyId: 'uncensored', modelId: 'direct-1' },
      tvdModel: { mode: 'specific', model: { keyId: 'uncensored', modelId: 'tvd-1' } },
      safetyRefusalFallback: true,
      r18TagDirectTrigger: true,
    });
    const captured = captureNativeEnhancedGeneration({
      enhancedGeneration: config,
      keys: [
        {
          id: 'uncensored',
          name: 'Uncensored',
          protocol: 'openai-compatible',
          apiKey: 'k',
          providerTag: 'unmoderated',
          models: [
            { id: 'direct-1', alias: 'direct-1', capability: 'text', enabled: true },
            { id: 'tvd-1', alias: 'tvd-1', capability: 'text', enabled: true },
          ],
        },
      ],
    });
    expect(captured).toBeDefined();
    expect(captured?.evaluator).toBeUndefined();
    expect(captured?.generators).toHaveLength(2);
  });

  it('runNativeEnhancedGoal auto-degrades to tagged-direct without entering blind TVD when evaluator is unconfigured (0 decide, 0 solve calls)', async () => {
    const id = `no-eval-tvd-${++seq}`;
    const goal = makeGoalInput(id);
    const adapter = BetterSqliteAdapter.open(path.join(root, `${id}.sqlite`));
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);

    const capture = {
      version: 1 as const,
      generators: [],
      config: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        executionMode: 'tvd',
        tvdModel: { mode: 'specific', model: { keyId: 'uncensored', modelId: 'tvd-1' } },
      }),
    };
    const decide = vi.fn(async () => {
      throw new Error('must not call LLM decide when evaluator is unconfigured');
    });
    const propose = vi.fn(async () => {
      throw new Error('must not call LLM propose when evaluator is unconfigured');
    });
    const solve = vi.fn(async () => {
      throw new Error('must not enter blind TVD solve when evaluator is unconfigured');
    });
    let published = 0;
    const host: NativeEnhancedGoalHost = {
      capture,
      sources: [
        {
          id: 'original-native-input',
          revision: 'rev-1',
          kind: 'requirements',
          text: 'Write chapter 1.',
        },
      ],
      scope: { operationId: 'op-1', requestId: id, signal: goal.abort },
      read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
      save: (state, expected) =>
        adapter.transactionSyncQueued((tx) =>
          writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
        ),
      assertCurrent: async () => {},
      decide,
      propose,
      solve,
      directAdmission: async () => 'eligible',
      classify: async () => ({ effective: true, pending: false, references: [] }),
      stopReason: (cause) => ({
        kind: 'host-fault',
        step: cause instanceof Error ? cause.message : String(cause),
      }),
    };
    const strategies: string[] = [];
    const consumer: PiNativeEnhancedGoalConsumer = {
      normal: vi.fn(async (req) => {
        strategies.push(req.strategy);
        return {
          kind: 'candidate' as const,
          data: { title: '第一章', content: '无外部裁判自动降级直出正文。' },
        };
      }),
      executeTool: async () => {
        throw new Error('unused');
      },
      publish: async () => {
        published += 1;
        return { metadata: { applied: true } };
      },
      validatePublished: async () => published === 1,
    };

    try {
      const result = await runNativeEnhancedGoal(goal, consumer, host);
      expect(result.view.completed).toBe(true);
      expect(result.view.publication).toBe('confirmed');
      expect(strategies).toEqual(['tagged']);
      expect(decide).not.toHaveBeenCalled();
      expect(propose).not.toHaveBeenCalled();
      expect(solve).not.toHaveBeenCalled();
      expect(published).toBe(1);
    } finally {
      await adapter.close();
    }
  });

  it('safetyRefusalFallback switches to direct uncensored model when normal returns { kind: failed, safetyRefusal: true } (never stalls in resource-paused)', async () => {
    const id = `safety-fallback-${++seq}`;
    const goal = makeGoalInput(id);
    const adapter = BetterSqliteAdapter.open(path.join(root, `${id}.sqlite`));
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);

    const capture = {
      version: 1 as const,
      generators: [],
      config: enhancedGenerationConfigSchema.parse({
        manualEnabled: false,
        executionMode: 'tvd',
        safetyRefusalFallback: true,
        directModel: { keyId: 'uncensored', modelId: 'direct-1' },
      }),
    };
    let published = 0;
    const strategies: Array<{ strategy: string; hasAttempt: boolean }> = [];
    const host: NativeEnhancedGoalHost = {
      capture,
      sources: [
        {
          id: 'original-native-input',
          revision: 'rev-1',
          kind: 'requirements',
          text: 'Write scene.',
        },
      ],
      scope: { operationId: 'op-2', requestId: id, signal: goal.abort },
      read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
      save: (state, expected) =>
        adapter.transactionSyncQueued((tx) =>
          writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
        ),
      assertCurrent: async () => {},
      decide: vi.fn(async () => {
        throw new Error('native-enhanced-evaluator-unconfigured');
      }),
      propose: vi.fn(async () => ({ content: '' })),
      solve: vi.fn(async () => {}),
      classify: async () => ({ effective: false, pending: false, references: [] }),
      isSafetyRefusal: (cause) =>
        typeof cause === 'object' &&
        cause !== null &&
        (cause as { safetyRefusal?: unknown }).safetyRefusal === true,
      directAdmission: async () => 'eligible',
      stopReason: (cause) => ({
        kind: 'host-fault',
        step: cause instanceof Error ? cause.message : String(cause),
      }),
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      normal: vi.fn(async (req) => {
        strategies.push({ strategy: req.strategy, hasAttempt: Boolean(req.attempt) });
        if (req.strategy === 'normal') return { kind: 'failed' as const, safetyRefusal: true };
        return {
          kind: 'candidate' as const,
          data: { title: '第一章', content: '备选直连模型输出' },
        };
      }),
      executeTool: async () => {
        throw new Error('unused');
      },
      publish: async () => {
        published += 1;
        return { metadata: { applied: true } };
      },
      validatePublished: async () => published === 1,
    };

    try {
      const result = await runNativeEnhancedGoal(goal, consumer, host);
      expect(result.view.completed).toBe(true);
      expect(result.view.stage).not.toBe('resource-paused');
      expect(strategies).toEqual([
        { strategy: 'normal', hasAttempt: false },
        { strategy: 'tagged', hasAttempt: true },
      ]);
      expect(published).toBe(1);
    } finally {
      await adapter.close();
    }
  });

  it('forceDirect routes directly to directModel without running normal trial first', async () => {
    const id = `force-direct-${++seq}`;
    const goal = makeGoalInput(id, { forceDirect: true });
    const adapter = BetterSqliteAdapter.open(path.join(root, `${id}.sqlite`));
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);

    const capture = {
      version: 1 as const,
      generators: [],
      config: enhancedGenerationConfigSchema.parse({
        manualEnabled: false,
        executionMode: 'tvd',
        r18TagDirectTrigger: true,
        directModel: { keyId: 'uncensored', modelId: 'direct-1' },
      }),
    };
    const strategies: string[] = [];
    let published = 0;
    const host: NativeEnhancedGoalHost = {
      capture,
      sources: [
        {
          id: 'original-native-input',
          revision: 'rev-1',
          kind: 'requirements',
          text: 'Write R18 chapter.',
        },
      ],
      scope: { operationId: 'op-3', requestId: id, signal: goal.abort },
      read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goal.ref)),
      save: (state, expected) =>
        adapter.transactionSyncQueued((tx) =>
          writeNativeEnhancedGoalState(tx, state, expected, Date.now()),
        ),
      assertCurrent: async () => {},
      decide: vi.fn(async () => {
        throw new Error('must not decide');
      }),
      propose: vi.fn(async () => ({ content: '' })),
      solve: vi.fn(async () => {}),
      classify: async () => ({ effective: true, pending: false, references: [] }),
      directAdmission: async () => 'eligible',
      stopReason: () => ({ kind: 'host-fault', step: 'unexpected' }),
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      normal: vi.fn(async (req) => {
        strategies.push(req.strategy);
        return { kind: 'candidate' as const, data: { title: 'R18章', content: '直连正文' } };
      }),
      executeTool: async () => {
        throw new Error('unused');
      },
      publish: async () => {
        published += 1;
        return { metadata: { applied: true } };
      },
      validatePublished: async () => published === 1,
    };

    try {
      const result = await runNativeEnhancedGoal(goal, consumer, host);
      expect(result.view.completed).toBe(true);
      expect(strategies).toEqual(['tagged']); // skipped 'normal' entirely!
      expect(published).toBe(1);
    } finally {
      await adapter.close();
    }
  });
});

describe('NativeResearchManifestCapture archive source detoxification', () => {
  it('chapter-bounded safe reads pass isUnqualifiedSourceCall, while whole-book-author-plan refuses', () => {
    const proj = path.join(root, 'manifest-proj');
    mkdirSync(proj, { recursive: true });
    writeFileSync(
      path.join(proj, 'project.yaml'),
      'meta:\n  id: p1\n  name: test\n  type: novel\n',
    );
    const boundedCtx = {
      projectPath: proj,
      episodeId: 'ep-1',
      h: { kind: 'chapter-bounded' },
      pov: 'author',
      binding: { projectPath: proj, contextSha256: 'abc', sessionId: 's1' },
    } as unknown as NativeReadContext;
    const bookend = {
      original: { projectPath: proj, sessionId: 's1', originalRequestId: 'r1' },
      revisions: {},
      assertCurrent: () => {},
    } as unknown as ConstructorParameters<typeof NativeResearchManifestCapture>[0];

    const bounded = new NativeResearchManifestCapture(bookend, boundedCtx, () => {});
    expect(bounded.isUnqualifiedSourceCall('chapter_read', { chapterId: 'c1' })).toBe(false);
    expect(
      bounded.isUnqualifiedSourceCall('scene_graph_read', {
        chapterTimeHorizon: true,
        timeQuery: 'ep-1',
      }),
    ).toBe(false);
    expect(bounded.isUnqualifiedSourceCall('query_world_state', { subjectId: 'hero' })).toBe(false);
    expect(bounded.isUnqualifiedSourceCall('emotion_curve_read', {})).toBe(false);
    expect(bounded.isUnqualifiedSourceCall('scene_graph_read', { authorPlans: true })).toBe(true);

    const wholeBookCtx = {
      ...boundedCtx,
      h: { kind: 'whole-book-author-plan' },
    } as unknown as NativeReadContext;
    const wholeBook = new NativeResearchManifestCapture(bookend, wholeBookCtx, () => {});
    expect(wholeBook.isUnqualifiedSourceCall('chapter_read', { chapterId: 'c1' })).toBe(true);
  });
});
