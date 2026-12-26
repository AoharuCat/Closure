import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PromiseRegistry, SceneGraph } from '@closure/shared-contracts';
import { closeDb, listSessions } from '../src/agent/persistence';
import {
  createSession,
  evictSession,
  getSessionTrackScope,
  loadSession,
  registerNativeEphemeralSession,
} from '../src/agent/session';
import type { RunSnapshot } from '../src/contracts/run';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { runPostAcceptAtlasSyncReflow } from '../src/nodes/postWriteAtlasSyncHelper';
import type { CompactPostWriteResult } from '../src/nodes/postWriteCompactPipeline';
import {
  settleCompactPromises,
  settleCompactWorldAndRelations,
} from '../src/nodes/postWriteCompactSettleWorldAndLedger';
import { createStorySyncNode } from '../src/nodes/story-sync-agent';
import {
  prepareBlindSettingDocsForStorySync,
  verifyStorySyncSettingMdPatches,
} from '../src/nodes/story-sync-agent/settingMdBlindSync';
import {
  applyRelationalGraphDeltaAfterMerge,
  createWorldMergeNode,
} from '../src/nodes/world-extractor-node';
import { compileWorldSimulationGate } from '../src/nodes/world-sim-precheck';
import { createChildSession, forkSession } from '../src/runtime/sessionTree';
import { collectUncollectedPromisesForDirector } from '../src/runtime/storyContextCompiler';
import { resolveBatchScenePlan } from '../src/tool/batch-planning';
import {
  buildEpisodePlannerVars,
  buildStoryPlannerVars,
  resolvePlannerAllowAdult,
} from '../src/tool/dispatch-planners';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-w2b-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    closeDb(d);
    rmSync(d, { recursive: true, force: true });
  }
});

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function makeRun(projectPath: string, artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run-w2b',
    workflowId: 'chapter-chain',
    projectPath,
    status: 'running',
    cursor: 0,
    artifacts,
    checkpoints: [],
    startedAt: 1,
    updatedAt: 1,
  };
}

describe('Static Guard: Zero Fail-Open allowAdult !== false under agent/src', () => {
  it('bans allowAdult !== false across all agent TypeScript source files', () => {
    const srcRoot = path.resolve(__dirname, '../src');
    const offenders: string[] = [];
    for (const file of walkTsFiles(srcRoot)) {
      const content = readFileSync(file, 'utf8');
      if (/allowAdult\s*!==\s*false/.test(content)) {
        offenders.push(path.relative(srcRoot, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('1A + 1C: Immutable session trackScope persistence & child/fork inheritance', () => {
  it('persists trackScope + boundChapterId to SQLite & meta.json and forbids public->adult widening', async () => {
    const dir = makeTmpDir();
    const pub = createSession({
      agentName: 'writer',
      projectPath: dir,
      trackScope: 'public',
      boundChapterId: 'ch-01',
    });
    const adult = createSession({
      agentName: 'writer',
      projectPath: dir,
      trackScope: 'adult',
      boundChapterId: 'ch-12.5',
    });
    const pubChild = createChildSession({ parentId: pub.id, trackScope: 'adult' });
    expect(pubChild.trackScope).toBe('public');
    expect(getSessionTrackScope(pubChild.id)).toBe('public');

    const ephChild = registerNativeEphemeralSession({
      id: 'eph-pub-child',
      parentId: pub.id,
      agentName: 'researcher',
      trackScope: 'adult',
    });
    expect(ephChild.trackScope).toBe('public');

    const adultChild = createChildSession({ parentId: adult.id });
    expect(adultChild.trackScope).toBe('adult');
    expect(adultChild.boundChapterId).toBe('ch-12.5');

    pub.messages.push({ id: 'm1', role: 'user', content: 'hi', createdAt: 1, nativeEntryId: 'e1' });
    const pubFork = await forkSession({
      sourceSessionId: pub.id,
      nativeEntryId: 'e1',
      nativeDialogue: {
        forkNativeSession: async ({ targetSessionId, entryId }) => ({
          status: 'ok',
          sessionId: targetSessionId,
          entryId,
        }),
      },
    });
    expect(pubFork.trackScope).toBe('public');

    evictSession(adult.id);
    const reloaded = loadSession(adult.id, dir);
    expect(reloaded?.trackScope).toBe('adult');
    expect(reloaded?.boundChapterId).toBe('ch-12.5');

    const listed = listSessions(dir);
    expect(listed.find((s) => s.id === adult.id)).toMatchObject({
      trackScope: 'adult',
      boundChapterId: 'ch-12.5',
    });
    expect(listed.find((s) => s.id === pub.id)?.trackScope).toBe('public');
  });
});

describe('2A + 2B + 2C: Planner, director, brief-compiler & batch track isolation', () => {
  it('resolves planner track with sessionTrackScope/targetChapterId and strips all adult fields when !allowAdult', () => {
    const doc: Record<string, unknown> = {
      creative_brief: { bookDistributionProfile: 'dual_track_hybrid' },
      chapters: [{ id: 'ch-12.5', episodeId: 'ep-12.5', distributionMode: 'internal_unlocked' }],
      asset_cards: [
        { id: 'c-pub', type: 'character', name: '林昭' },
        { id: 'c-r18', type: 'character', name: '暗影情人', adultOnly: true },
      ],
      outline_v2: {
        acts: [
          { id: 'a1', title: '北境行军' },
          { id: 'a2', title: 'R18 禁室床戏描写', ratingScope: 'adult_only' },
        ],
      },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章', summary: '入城' },
        {
          id: 'ep-12.5',
          index: 1,
          title: '间章',
          distributionMode: 'internal_unlocked',
          summary: '密会',
        },
      ],
      scene_graph: {
        nodes: [
          {
            id: 's-pub',
            title: '城门',
            episodeId: 'ep-1',
            storyTime: 1,
            lineTags: ['main'],
            presentationOrder: { chapter: 1, pos: 1 },
          },
          {
            id: 's-r18',
            title: '禁室',
            episodeId: 'ep-12.5',
            storyTime: 2,
            lineTags: ['main'],
            presentationOrder: { chapter: 2, pos: 1 },
          },
        ],
        edges: [],
        lines: [{ id: 'main', name: '主线' }],
      },
      relationship_graph: {
        nodes: [
          { id: 'n1', assetCardId: 'c-pub', x: 0, y: 0 },
          { id: 'n2', assetCardId: 'c-r18', x: 1, y: 1 },
        ],
        edges: [{ id: 'e1', from: 'n1', to: 'n2', relationType: 'romance', label: '隐秘关系' }],
      },
      promise_registry: {
        promises: [
          { id: 'p-pub', title: '虎符失踪', status: 'open' },
          { id: 'p-r18', title: '成人密约', deadlineEpisodeId: 'ep-12.5', status: 'open' },
        ],
        beats: [],
      },
      world_setting: {
        publicLore: '北境城墙高耸',
        secretLore: '成人向淫靡床戏描写禁地',
      },
      atlas_overview: {
        objects: {
          o1: { title: '北门' },
          o2: { title: '秘室', ratingScope: 'adult_only' },
        },
      },
    };

    expect(resolvePlannerAllowAdult({ projectDoc: doc, sessionTrackScope: 'public' })).toBe(false);
    expect(resolvePlannerAllowAdult({ projectDoc: doc, sessionTrackScope: 'adult' })).toBe(true);
    expect(resolvePlannerAllowAdult({ projectDoc: doc, targetChapterId: 'ch-12.5' })).toBe(true);
    expect(
      resolvePlannerAllowAdult({
        projectDoc: { creative_brief: { bookDistributionProfile: 'public_serialized' } },
        sessionTrackScope: 'adult',
      }),
    ).toBe(false);

    const storyVars = buildStoryPlannerVars('推进主线', doc, '', [], undefined, {
      sessionTrackScope: 'public',
    });
    expect(storyVars.outline_v2).not.toContain('床戏描写');
    expect(storyVars.relationship_graph).not.toContain('c-r18');
    expect(storyVars.world_setting).not.toContain('淫靡');
    expect(storyVars.atlas).not.toContain('秘室');

    const epVars = buildEpisodePlannerVars('规划下一章', doc, '', undefined, {
      sessionTrackScope: 'public',
    });
    expect(epVars.episode_outlines).not.toContain('ep-12.5');
    expect(epVars.scene_graph).not.toContain('s-r18');
    expect(epVars.promise_registry).not.toContain('p-r18');

    const directorPromises = collectUncollectedPromisesForDirector(
      doc.promise_registry as PromiseRegistry,
      new Set(['s-pub']),
      'ep-1',
      { allowAdult: false, blockedEpisodeIds: new Set(['ep-12.5']) },
    );
    expect(directorPromises.map((p) => p.id)).toEqual(['p-pub']);
  });

  it('strips adult promises/decisions in brief-compiler and rejects mixed batches in resolveBatchScenePlan', async () => {
    const dir = makeTmpDir();
    const run = makeRun(dir, {
      chapter_brief_input: { episodeId: 'ep-1', brief: { goal: '推进主线' } },
      writing_rules: { bookDistributionProfile: 'dual_track_hybrid' },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '主线一', summary: '查案' },
        {
          id: 'ep-12.5',
          index: 1,
          title: '间章',
          distributionMode: 'internal_unlocked',
          summary: '密会',
        },
      ],
      promise_registry: {
        promises: [
          { id: 'p-pub', title: '账册去向', status: 'open' },
          { id: 'p-r18', title: 'R18 禁室密约', status: 'open', deadlineEpisodeId: 'ep-12.5' },
        ],
        beats: [],
      },
      story_decisions: [
        { id: 'd-pub', summary: '公开线索', status: 'open', risk: 'low' },
        { id: 'd-r18', summary: 'R18 床戏描写分支', status: 'open', risk: 'high' },
      ],
    });
    await createBriefCompilerNode().run({ run, requirement: '' });
    const planInputs = run.artifacts.chapter_plan_inputs as {
      openDecisions: Array<{ id: string }>;
    };
    expect(planInputs.openDecisions.map((d) => d.id)).not.toContain('d-r18');

    const sg: SceneGraph = {
      nodes: [
        {
          id: 's1',
          title: '公开1',
          storyTime: 1,
          role: 'normal',
          lineTags: ['L1'],
          presentationOrder: { chapter: 1, pos: 1 },
        },
        {
          id: 's2',
          title: '解限2',
          storyTime: 2,
          role: 'core-anchor',
          lineTags: ['L1'],
          presentationOrder: { chapter: 2, pos: 1 },
        },
      ],
      edges: [{ id: 'e1', from: 's1', to: 's2', type: 'CAUSAL' }],
      lines: [{ id: 'L1', name: '主线' }],
    };
    const trackMap = new Map<'s1' | 's2', 'public_platform' | 'internal_unlocked'>([
      ['s1', 'public_platform'],
      ['s2', 'internal_unlocked'],
    ]);
    expect(
      resolveBatchScenePlan({
        sceneGraph: sg,
        sceneIds: ['s1', 's2'],
        targetAnchorSceneId: 's2',
        allowAdult: true,
        sceneTrackBySceneId: trackMap,
      }),
    ).toMatchObject({ ok: false, reason: 'mixed-rating-tracks' });
    expect(
      resolveBatchScenePlan({
        sceneGraph: sg,
        lineTag: 'L1',
        targetAnchorSceneId: 's2',
        allowAdult: false,
        sceneTrackBySceneId: trackMap,
      }),
    ).toMatchObject({ ok: false, reason: 'mixed-rating-tracks' });
  });
});

describe('3A + 3B + 3C + 3D: Post-write reverse-pollution gates & Fail-Closed WorldSim', () => {
  it('enforces isolated_if_branch skip across story-sync, world-merge, compact settle, relations & Atlas', async () => {
    const dir = makeTmpDir();
    const isolatedArtifacts: Record<string, unknown> = {
      chapter_brief_input: { episodeId: 'ep-if' },
      'draft.initial': { chapterId: 'ch-if', text: '平行番外正文' },
      chapter_rule_overrides: {
        'ch-if': {
          distributionPolicy: {
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'isolated_if_branch',
          },
        },
      },
      'world_events.physical': {
        outcome: 'succeeded',
        patches: [
          { subjectId: 'c1', path: '/loc', op: 'replace', value: '密室', axis: 'physical' },
        ],
        subjects: [],
      },
    };
    const run = makeRun(dir, isolatedArtifacts);

    const syncRes = await createStorySyncNode({ projectPath: dir }).run({ run });
    expect((syncRes.artifact as { skippedDualTrackPolicy?: string }).skippedDualTrackPolicy).toBe(
      'isolated_if_branch',
    );

    const pubSpy = vi.fn();
    const simSpy = vi.fn();
    const mergeRes = await createWorldMergeNode({
      publishWorldGeneration: pubSpy,
      scheduleWorldSimTick: simSpy,
    }).run({ run });
    expect(pubSpy).not.toHaveBeenCalled();
    expect(simSpy).not.toHaveBeenCalled();
    expect((mergeRes.artifact as { skippedDualTrackPolicy?: string }).skippedDualTrackPolicy).toBe(
      'isolated_if_branch',
    );

    const relRes = await applyRelationalGraphDeltaAfterMerge({
      run,
      episodeId: 'ep-if',
      writes: [],
      applier: vi.fn(),
    });
    expect(relRes?.skippedReason).toBe('isolated_if_branch');

    const rawCompact: CompactPostWriteResult = {
      ok: true,
      effectiveStoryTime: 1,
      llmCallsUsed: 1,
      budgetDecision: { mode: 'full', allowedLlmCalls: 2, autoApplyAllowed: true, reason: 'ok' },
      entityChannelDegraded: false,
      primary: {
        title: 'IF',
        synopsis: 'IF',
        worldPatches: [],
        foreshadowDeltas: [{ action: 'plant', label: '钩子', detail: '细节' }],
        arcDeltas: [],
        timelineEvents: [],
        blockStatuses: {
          worldPatches: 'present',
          foreshadowDeltas: 'present',
          arcDeltas: 'present',
          timelineEvents: 'present',
          emotionDelta: 'present',
          synopsis: 'present',
        },
      },
      artifacts: { 'world_state.events': { storyTime: 1, patches: [] } },
    };
    await settleCompactWorldAndRelations({
      run,
      raw: rawCompact,
      deps: { publishWorldGeneration: pubSpy },
      episodeId: 'ep-if',
      chapterId: 'ch-if',
      effectiveTitle: 'IF',
      settlementSummary: {},
    });
    await settleCompactPromises({
      run,
      raw: rawCompact,
      episodeId: 'ep-if',
      settleToolCtx: null,
      knownPromises: [],
      settlementSummary: {},
    });
    expect(pubSpy).not.toHaveBeenCalled();
    expect((run.artifacts['promise_emergence'] as { skipped?: string }).skipped).toBe(
      'isolated_if_branch',
    );

    const atlasSpy = vi.fn();
    const atlasOut = await runPostAcceptAtlasSyncReflow({
      projectPath: dir,
      episodeId: 'ep-if',
      chapterId: 'ch-if',
      artifacts: isolatedArtifacts,
      storySyncArtifact: { summary: '移动' },
      autoReflowAtlasSync: atlasSpy,
    });
    expect(atlasSpy).not.toHaveBeenCalled();
    expect(atlasOut.skippedAtlasDualTrackPolicy).toBe('isolated_if_branch');
  });

  it('enforces facts_only_sanitized on public setting .md and Fail-Closed allowAdult in compileWorldSimulationGate', async () => {
    const dir = makeTmpDir();
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(dir, 'settings', 'char-lin.md'),
      '---\ntitle: 林昭\ntype: character\n---\n\n林昭出身北境。\n',
      'utf8',
    );
    const prepared = await prepareBlindSettingDocsForStorySync(dir, true);
    const verified = verifyStorySyncSettingMdPatches(
      prepared,
      [
        {
          settingId: 'char-lin',
          actions: [
            {
              op: 'insert_after',
              anchor: { quote: '林昭出身北境。' },
              insertion: '\n密室床戏描写与淫靡细节。',
            },
          ],
        },
      ],
      [],
      { sanitizeForFactsOnly: true },
    );
    expect(verified.settingMdPatches).toHaveLength(0);
    expect(verified.failedSettingMdPatches[0]?.code).toBe('dual_track_adult_write_denied');

    const sim = compileWorldSimulationGate({
      episodeId: 'ep-1',
      chapterScenes: [],
      brief: { goal: '推进主线' } as never,
      assetCards: [{ id: 'c-pub', type: 'character', name: '林昭' }] as never,
      customSystemTables: [
        {
          def: { id: 't-r18', name: 'R18 敏感度表', adultOnly: true, columns: [] },
          rows: [{ id: 'r1', values: { score: 99 } }],
        } as never,
      ],
    });
    expect(JSON.stringify(sim)).not.toContain('t-r18');
  });

  it('blocks scenes whose safe placement coexists with stale adult presentationSpans (fail-closed union)', () => {
    const doc = {
      writing_rules: { bookDistributionProfile: 'dual_track_hybrid' },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '主线一', summary: '公开' },
        { id: 'ep-12.5', index: 1, title: '间章', distributionMode: 'internal_unlocked' },
      ],
      scene_graph: {
        nodes: [
          {
            id: 's-safe',
            title: '城门',
            episodeId: 'ep-1',
            storyTime: 1,
            lineTags: ['main'],
            presentationOrder: { chapter: 0, pos: 0 },
          },
          {
            id: 's-mixed',
            title: '混存残影',
            placement: { status: 'scheduled', episodeIds: ['ep-1'], span: 'single' },
            presentationSpans: [{ episodeId: 'ep-12.5', pos: 0 }],
            storyTime: 2,
            lineTags: ['main'],
            presentationOrder: { chapter: 0, pos: 1 },
          },
        ],
        edges: [],
        lines: [{ id: 'main', name: '主线' }],
      },
    };
    const epVars = buildEpisodePlannerVars('规划下一章', doc, '', undefined, {
      sessionTrackScope: 'public',
    });
    expect(epVars.scene_graph).toContain('s-safe');
    expect(epVars.scene_graph).not.toContain('s-mixed');
  });
});
