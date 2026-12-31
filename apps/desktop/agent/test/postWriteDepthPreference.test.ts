import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import {
  POST_WRITE_DEPTH_AXES,
  creativePreferencesSchema,
  extractProjectPostWriteDepth,
  postWriteDepthAxisSchema,
  type CreativePreferences,
} from '@closure/shared-contracts';
import { computePipelineStage } from '@closure/shared-contracts/agent-tools';
import { closeDb } from '../src/agent/persistence';
import type { GenerateFn } from '../src/nodes/llm-node';
import {
  resolveChapterChainPostWriteMode,
  setDefaultChapterChainPostWriteMode,
} from '../src/nodes/chapter-chain';
import { RunStateStore } from '../src/runtime/runState';
import { currentChainNodeScope } from '../src/runtime/chainNodeScope';
import { resolveWorkingStylePreset } from '../src/runtime/workflow/coldStartRouting';
import { POST_WRITE_DEPTH_LABEL } from '../src/runtime/workflow/creativePreferenceGuidance';
import { buildSessionStateSnapshot } from '../src/runtime/workflow/sessionStateNote';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { writeChapterTool } from '../src/tool/write-chapter';
import { prepareChapterChainSession } from '../src/tool/writeChapter/prepareChainSession';
import type { SessionState } from '../src/types';
import {
  createFiniteChapterWorkflowFixture,
  finiteWriterPrelude,
} from './finiteChapterWorkflowFixture';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function makeTempProject(yamlBody: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-post-write-depth-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(path.join(dir, 'project.yaml'), yamlBody, 'utf8');
  return dir;
}

function makeSession(projectPath: string): SessionState {
  return {
    id: 'sess-post-write-depth',
    agentName: 'creative-director',
    projectPath,
    permissionMode: 'execution',
    status: 'idle',
    messages: [],
    children: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeChainYaml(postWriteDepth?: 'full' | 'adaptive'): string {
  return [
    'version: "1"',
    'title: "写后深度测试书"',
    ...(postWriteDepth ? ['creative_preferences:', `  post_write_depth: "${postWriteDepth}"`] : []),
    'novel:',
    '  chapters: []',
    'episode_outlines:',
    '  - id: "ep-pwd"',
    '    index: 0',
    '    title: "第一章 桥畔过渡"',
    '    summary: "测试写后同步深度策略"',
    'scene_graph:',
    '  nodes:',
    '    - id: "sc-pwd"',
    '      episodeId: "ep-pwd"',
    '      storyTime: 10',
    '      title: "日常对话"',
  ].join('\n');
}

const okJson = (v: unknown) => ({ content: JSON.stringify(v), finishReason: 'stop' as const });

function makeChainGenerateMock(options?: { failFirstCompactWithRefusal?: boolean }): GenerateFn {
  let compactPrimaryCalls = 0;
  return vi.fn<GenerateFn>(async (msgs, sys) => {
    const s = sys ?? '';
    const prelude = finiteWriterPrelude(msgs, s);
    if (prelude) return prelude;
    const nodeId = currentChainNodeScope()?.chainNodeId ?? '';
    if (nodeId === 'post-write-extract') {
      if (s.includes('必成通道 #1')) {
        compactPrimaryCalls += 1;
        if (options?.failFirstCompactWithRefusal && compactPrimaryCalls === 1) {
          throw new Error('Request blocked by content policy safety filter');
        }
        return okJson({
          storyTime: 10,
          title: '第一章 桥畔过渡',
          synopsis: '过渡日常摘要',
          worldPatches: [],
          foreshadowDeltas: [],
          arcDeltas: [],
          timelineEvents: [],
          emotionDelta: null,
          end: true,
        });
      }
      return okJson({ entityCandidates: [], relationshipChanges: [], end: true });
    }
    if (nodeId === 'route-agent') return okJson({ decision: 'accept_as_truth', reason: 'ok' });
    if (
      nodeId === 'brief-reviewer-node' ||
      nodeId === 'multi-review-agent' ||
      nodeId === 'completeness-verify-node' ||
      nodeId === 'revision-guard-agent'
    ) {
      return okJson({ verdict: 'pass', summary: 'ok', dimensions: [], reasons: [] });
    }
    if (nodeId.startsWith('world-extractor-')) {
      return okJson({ storyTime: 10, title: '第一章 桥畔过渡', subjects: [], patches: [] });
    }
    if (nodeId === 'promise-emergence-node' || nodeId === 'arc-emergence-node') {
      return okJson({ actions: [] });
    }
    if (nodeId === 'story-sync-agent') return okJson({ summary: '同步完成', patches: [] });
    return okJson({
      title: '第一章 桥畔过渡',
      text: '清晨薄雾散去，两人在石桥边喝完热茶便各自散去。',
      wordCount: 23,
      chapterId: 'ep-pwd',
    });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  setDefaultChapterChainPostWriteMode(null);
  delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeDb(dir);
    rmBestEffort(dir);
  }
});

const REMOTE_WORLD_TOOLS = new Set([
  'write_world_events',
  'relationship_graph_apply',
  'promise_ledger_update',
  'arc_ledger_update',
  'materialize_chapter_summary',
  'record_episode_mentions',
  'feedback_ledger_write',
  'query_world_slice',
  'query_promises',
  'query_arc',
  'query_mentions',
  'feedback_ledger_read',
]);

function stubNoRemoteWorldTools(): void {
  const realGet = registry.get.bind(registry);
  vi.spyOn(registry, 'get').mockImplementation((id: string) =>
    REMOTE_WORLD_TOOLS.has(id) ? undefined : realGet(id),
  );
}

function makeBaseChainArtifacts(postWriteDepth: 'full' | 'adaptive'): Record<string, unknown> {
  return {
    scene_graph: { nodes: [{ id: 'sc-pwd', episodeId: 'ep-pwd', storyTime: 10 }] },
    episode_outlines: [{ id: 'ep-pwd', index: 0, title: '第一章 桥畔过渡' }],
    chapter_brief_input: { episodeId: 'ep-pwd', brief: { goal: '日常过渡', tone: '平和' } },
    settings_context: 'PREFIX_SETTINGS_TEXT',
    promise_registry: { promises: [], beats: [], version: 0 },
    creative_preferences: { post_write_depth: postWriteDepth },
  };
}

describe('creative_preferences.post_write_depth contract (full | adaptive only)', () => {
  it('accepts only full | adaptive in shared schema and creative_preferences_update tool, rejecting compact and review_only', () => {
    expect(POST_WRITE_DEPTH_AXES).toEqual(['full', 'adaptive']);
    expect(postWriteDepthAxisSchema.safeParse('full').success).toBe(true);
    expect(postWriteDepthAxisSchema.safeParse('adaptive').success).toBe(true);
    for (const invalid of ['compact', 'review_only', 'full_5axis', 'compact_budgeted', '']) {
      expect(postWriteDepthAxisSchema.safeParse(invalid).success).toBe(false);
      expect(creativePreferencesSchema.safeParse({ post_write_depth: invalid }).success).toBe(
        false,
      );
    }

    expect(extractProjectPostWriteDepth({ post_write_depth: 'full' })).toBe('full');
    expect(extractProjectPostWriteDepth({ post_write_depth: 'adaptive' })).toBe('adaptive');
    expect(extractProjectPostWriteDepth({ post_write_depth: 'compact' })).toBeUndefined();

    registerBuiltinTools();
    const prefTool = registry.get('creative_preferences_update')!;
    const parse = prefTool.parameters as z.ZodType<Record<string, unknown>>;
    expect(parse.parse({ updates: { post_write_depth: 'full' } }).updates).toEqual({
      post_write_depth: 'full',
    });
    expect(parse.parse({ updates: { post_write_depth: 'adaptive' } }).updates).toEqual({
      post_write_depth: 'adaptive',
    });
    expect(() => parse.parse({ updates: { post_write_depth: 'compact' } })).toThrow();
    expect(() => parse.parse({ updates: { post_write_depth: 'review_only' } })).toThrow();

    const writeSchema = writeChapterTool.parameters as z.ZodObject<{
      postWriteMode: z.ZodOptional<z.ZodTypeAny>;
    }>;
    const postWriteDesc = writeSchema.shape.postWriteMode.description ?? '';
    expect(postWriteDesc).toContain('adaptive');
    expect(postWriteDesc).toContain('full');
    expect(postWriteDesc).toContain('compact_budgeted');
  });

  it('resolveChapterChainPostWriteMode hard-locks full_5axis for full, allows adaptive opt-in compact_budgeted, and preserves legacy undefined behavior', () => {
    process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = '1';
    setDefaultChapterChainPostWriteMode('compact_budgeted');

    expect(
      resolveChapterChainPostWriteMode({
        projectPostWriteDepth: 'full',
        postWriteMode: 'compact_budgeted',
        compactMode: true,
      }),
    ).toBe('full_5axis');
    expect(resolveChapterChainPostWriteMode({ projectPostWriteDepth: 'full' })).toBe('full_5axis');

    setDefaultChapterChainPostWriteMode(null);
    delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;

    expect(resolveChapterChainPostWriteMode({ projectPostWriteDepth: 'adaptive' })).toBe(
      'full_5axis',
    );
    expect(
      resolveChapterChainPostWriteMode({
        projectPostWriteDepth: 'adaptive',
        postWriteMode: 'compact_budgeted',
      }),
    ).toBe('compact_budgeted');

    process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = '1';
    expect(resolveChapterChainPostWriteMode()).toBe('compact_budgeted');
    expect(resolveChapterChainPostWriteMode({ postWriteMode: 'full_5axis' })).toBe('full_5axis');
  });

  it('sessionStateNote renders POST_WRITE_DEPTH_LABEL and full vs adaptive policy guidance without breaking preferencesSet for post_write_depth-only projects', () => {
    const buildStage = (preferences?: CreativePreferences) => {
      const facts = computePipelineStage({
        metaName: '测试书',
        rawRequirement: '长安夜雨悬案',
        assetCards: undefined,
        worldSetting: undefined,
        outlinePhases: undefined,
        sceneNodes: undefined,
        growthCurveRaw: undefined,
        episodeOutlines: undefined,
        creativePreferences: preferences,
        settingsPresent: false,
      });
      return {
        facts,
        rawRequirement: '长安夜雨悬案',
        genreTags: [],
        commitments: [],
        preferences,
        preferencesParseFailed: false,
        briefParseFailed: false,
      };
    };

    const fullSnapshot = buildSessionStateSnapshot({
      session: makeSession('/tmp/pwd-full'),
      pipelineStage: buildStage({
        outline_depth: 'chapter',
        arc_timing: 'upfront',
        world_depth: 'upfront',
        character_depth: 'full',
        post_write_depth: 'full',
      }),
    });
    expect(fullSnapshot).toContain(POST_WRITE_DEPTH_LABEL.full);
    expect(fullSnapshot).toContain('写后同步策略');
    expect(fullSnapshot).toContain('硬锁定全量五轴');
    expect(fullSnapshot).toContain('不要降级传 compact_budgeted');

    const adaptiveSnapshot = buildSessionStateSnapshot({
      session: makeSession('/tmp/pwd-adaptive'),
      pipelineStage: buildStage({
        outline_depth: 'volume',
        post_write_depth: 'adaptive',
      }),
    });
    expect(adaptiveSnapshot).toContain(POST_WRITE_DEPTH_LABEL.adaptive);
    expect(adaptiveSnapshot).toContain('写后同步策略');
    expect(adaptiveSnapshot).toContain('默认仍走全量五轴');
    expect(adaptiveSnapshot).toContain('postWriteMode="compact_budgeted"');

    // Decide-later preset seeds only post_write_depth without marking 4 planning axes as set
    const onlyPostWriteStage = buildStage({ post_write_depth: 'full' });
    expect(onlyPostWriteStage.facts.preferencesSet).toBe(false);
    expect(resolveWorkingStylePreset({ post_write_depth: 'full' })).toBe('unset');
    const onlyPostWriteSnapshot = buildSessionStateSnapshot({
      session: makeSession('/tmp/pwd-only'),
      pipelineStage: onlyPostWriteStage,
    });
    expect(onlyPostWriteSnapshot).toContain('作者工作方式：还没问过');
    expect(onlyPostWriteSnapshot).toContain(POST_WRITE_DEPTH_LABEL.full);
    expect(onlyPostWriteSnapshot).toContain('硬锁定全量五轴');
  });

  it('prepareChapterChainSession and chapterChainRuntime enforce full lock (even under compact request + env) and honor live full switch on resume', async () => {
    stubNoRemoteWorldTools();
    process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = '1';
    const fullDir = makeTempProject(makeChainYaml('full'));
    const preparedFull = await prepareChapterChainSession({
      projectPath: fullDir,
      sessionId: 'sess-prep-full',
      episodeId: 'ep-pwd',
      postWriteMode: 'compact_budgeted',
      runDirector: false,
    });
    expect(preparedFull?.initialArtifacts['post_write_mode']).toBe('full_5axis');

    const runStateFull = new RunStateStore();
    const fixtureFull = createFiniteChapterWorkflowFixture({
      projectPath: fullDir,
      generate: makeChainGenerateMock(),
      runState: runStateFull,
    });
    try {
      const baseArtifacts = makeBaseChainArtifacts('full');
      const sess = fixtureFull.runtime.createSession({
        agentName: 'creative-director',
        projectPath: fullDir,
        mode: 'execution',
      });
      await fixtureFull.admit(sess.id, baseArtifacts);
      const doneNodes: string[] = [];
      const summary = await fixtureFull.runtime.runChapterChain(sess.id, baseArtifacts, {
        requirement: 'ep-pwd',
        postWriteMode: 'compact_budgeted',
        mode: { pauseStages: [], escalateMode: 'ask' },
        emitChainEvent: (ev) => {
          if (ev.type === 'chain-node-done' && ev.data.status === 'done') {
            doneNodes.push(ev.data.nodeId);
          }
        },
      });
      expect(summary.status).toBe('completed');
      expect(doneNodes).toContain('world-extractor-physical');
      expect(doneNodes).not.toContain('post-write-extract');
      expect(runStateFull.getChainSnapshot(sess.id)?.artifacts['post_write_mode']).toBe(
        'full_5axis',
      );
    } finally {
      fixtureFull.dispose();
    }

    // Adaptive project allows compact_budgeted at start, and switching project.yaml to full before resume locks full_5axis
    delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
    const adaptiveDir = makeTempProject(makeChainYaml('adaptive'));
    const preparedAdaptiveDefault = await prepareChapterChainSession({
      projectPath: adaptiveDir,
      sessionId: 'sess-prep-adapt-default',
      episodeId: 'ep-pwd',
      runDirector: false,
    });
    expect(preparedAdaptiveDefault?.initialArtifacts['post_write_mode']).toBeUndefined();

    const preparedAdaptiveCompact = await prepareChapterChainSession({
      projectPath: adaptiveDir,
      sessionId: 'sess-prep-adapt-compact',
      episodeId: 'ep-pwd',
      postWriteMode: 'compact_budgeted',
      runDirector: false,
    });
    expect(preparedAdaptiveCompact?.initialArtifacts['post_write_mode']).toBe('compact_budgeted');

    const runStateResume = new RunStateStore();
    const fixtureResume = createFiniteChapterWorkflowFixture({
      projectPath: adaptiveDir,
      generate: makeChainGenerateMock(),
      runState: runStateResume,
    });
    try {
      const baseArtifacts = makeBaseChainArtifacts('adaptive');
      const sess = fixtureResume.runtime.createSession({
        agentName: 'creative-director',
        projectPath: adaptiveDir,
        mode: 'execution',
      });
      await fixtureResume.admit(sess.id, baseArtifacts);
      const paused = await fixtureResume.runtime.runChapterChain(sess.id, baseArtifacts, {
        requirement: 'ep-pwd',
        postWriteMode: 'compact_budgeted',
        mode: { pauseStages: ['final'], escalateMode: 'ask' },
      });
      expect(paused.status).toBe('paused');
      expect(runStateResume.getChainSnapshot(sess.id)?.artifacts['post_write_mode']).toBe(
        'compact_budgeted',
      );

      // Author switches project preference to full on disk before resuming
      writeFileSync(path.join(adaptiveDir, 'project.yaml'), makeChainYaml('full'), 'utf8');
      await fixtureResume.runtime.claimChapterSnapshotForResume(
        sess.id,
        adaptiveDir,
        paused.runId!,
      );
      const resumedNodes: string[] = [];
      const resumed = await fixtureResume.runtime.runChapterChain(
        sess.id,
        {},
        {
          requirement: 'ep-pwd',
          resume: { fromSnapshot: true },
          mode: { pauseStages: [], escalateMode: 'ask' },
          emitChainEvent: (ev) => {
            if (ev.type === 'chain-node-done' && ev.data.status === 'done') {
              resumedNodes.push(ev.data.nodeId);
            }
          },
        },
      );
      expect(resumed.status).toBe('completed');
      expect(resumedNodes).toContain('world-extractor-physical');
      expect(resumedNodes).not.toContain('post-write-extract');
      expect(runStateResume.getChainSnapshot(sess.id)?.artifacts['post_write_mode']).toBe(
        'full_5axis',
      );
    } finally {
      fixtureResume.dispose();
    }
  });

  it('compact_budgeted runs post-write-extract R18 safety-refusal fallback and pre-settle durable checkpoint persistence', async () => {
    stubNoRemoteWorldTools();
    const dir = makeTempProject(makeChainYaml('adaptive'));
    const runState = new RunStateStore();
    const fixture = createFiniteChapterWorkflowFixture({
      projectPath: dir,
      generate: makeChainGenerateMock({ failFirstCompactWithRefusal: true }),
      runState,
    });
    const prepareNativeEnhancedChapter = vi.fn(async () => ({
      directTrigger: true,
      directModelRef: { keyId: 'finite-chapter-fixture', modelId: 'scripted-model' },
    }));
    fixture.ports.prepareNativeEnhancedChapter = prepareNativeEnhancedChapter as never;
    const persistSpy = vi.spyOn(fixture.ports, 'persistNativeChapterCheckpoint');
    try {
      const baseArtifacts = makeBaseChainArtifacts('adaptive');
      const sess = fixture.runtime.createSession({
        agentName: 'creative-director',
        projectPath: dir,
        mode: 'execution',
      });
      await fixture.admit(sess.id, baseArtifacts);
      const summary = await fixture.runtime.runChapterChain(sess.id, baseArtifacts, {
        requirement: 'ep-pwd',
        postWriteMode: 'compact_budgeted',
        mode: { pauseStages: [], escalateMode: 'ask' },
      });
      expect(summary.status).toBe('completed');
      const snap = runState.getChainSnapshot(sess.id);
      expect(snap?.completedNodes).toContain('post-write-extract');
      expect(snap?.completedNodes).toContain('post-write-settle');
      const fallbackAudit = snap?.artifacts['world_extractor_safety_fallback'] as
        | Record<string, { triggered?: boolean; recovered?: boolean }>
        | undefined;
      expect(fallbackAudit?.['post-write-extract']).toMatchObject({
        triggered: true,
        recovered: true,
      });
      // Pre-settle checkpoint runs before post-write-settle (in addition to final terminal checkpoint)
      expect(persistSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      fixture.dispose();
    }
  });
});
