import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type NativeDialoguePorts,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { evaluatePreWriteReadinessValve } from '@closure/shared-contracts/agent-tools';
import { serializeAtlasDocument, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { closeAllDbs } from '../src/agent/persistence';
import { evictSession } from '../src/agent/session';
import { createChildSession, createPrimarySession } from '../src/runtime/sessionTree';
import { createRunChildAgentWithExplicitSystem } from '../src/runtime/workflow/childExplicitSystemRunner';
import type { WorkflowRuntimeContext } from '../src/runtime/workflow/types/runtimeOptionsAndLeaderTypes';
import { registerBuiltinTools } from '../src/tool/builtin';
import { collectAgentPreWriteValveInput } from '../src/tool/writeChapter/preWriteValveInput';

registerBuiltinTools();

const tempDirs: string[] = [];
const sessionIds: string[] = [];

function makeTempProject(subPath?: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-atlas-perm-'));
  tempDirs.push(root);
  const dir = subPath ? path.join(root, subPath) : root;
  mkdirSync(path.join(dir, 'maps'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ ...createDefaultWritingRulesConfig(), styleConfirmed: true }),
    'utf8',
  );
  return dir;
}

function makeAdoptedAtlas(projectId: string, locationId: string): AtlasWorkspace {
  const cap = { read: true, write: true, compute: [], generate: [], render: [] };
  return {
    schemaVersion: 1,
    projectId,
    revision: 1,
    history: [],
    receipts: {},
    domains: {
      d1: {
        version: 1,
        domainId: 'd1',
        title: '主世界',
        geometryKind: 'topology',
        dimension: 2,
        capabilities: cap,
        ruleRefs: [],
      },
    },
    frames: {},
    floors: {},
    objects: {
      objBrickyard: {
        version: 1,
        objectId: 'objBrickyard',
        kind: 'landmark',
        title: '七号砖厂',
        locationId,
        domainId: 'd1',
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
    connections: {},
    maps: {},
    layers: {},
    features: {},
    bindings: {},
    assets: {},
  };
}

function makeBaseProjectDoc(meta: { id: string; project_id?: string }) {
  return {
    meta: {
      id: meta.id,
      ...(meta.project_id !== undefined ? { project_id: meta.project_id } : {}),
      name: 'Test Book',
      type: 'novel',
    },
    creative_brief: {
      rawRequirement: '七号砖厂悬疑追凶',
      genre: '悬疑',
      genre_tags: ['悬疑'],
    },
    world_setting: {
      premise: '七号砖厂是全案起点。',
      atlas_enabled: true,
    },
    outline_v2: {
      main_goal: '揭开七号砖厂真相',
      central_conflict: '调查者与幕后黑手',
      phases: [{ id: 'p1', title: '第一卷', goal: '查清砖厂命案' }],
    },
    asset_cards: [
      { id: 'char-hero', type: 'character', name: '林夜', characterTier: 'S' },
      { id: 'loc-brickyard-7', type: 'location', name: '七号砖厂' },
    ],
    episode_outlines: [
      {
        id: 'ep-1',
        index: 0,
        title: '第 1 集',
        core_event: '林夜潜入七号砖厂勘查现场',
        purpose: '建立案件悬念',
        locationIds: ['loc-brickyard-7'],
      },
    ],
    scene_graph: {
      nodes: [
        {
          id: 'sc-1',
          episodeId: 'ep-1',
          title: '夜探砖厂',
          summary: '林夜潜入七号砖厂勘查现场',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
          placement: {
            status: 'scheduled',
            episodeIds: ['ep-1'],
            orderInChapter: 0,
            span: 'single',
          },
          role: 'core-anchor',
          lineTags: ['line-main'],
          assetRefs: ['char-hero', 'loc-brickyard-7'],
        },
      ],
      edges: [],
      lines: [
        {
          id: 'line-main',
          name: '主线',
          topology_role: 'converging',
          displacement: 'none',
          visibility: { status: 'open' },
        },
      ],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    },
  };
}

const dummyReadContext = {
  version: 1,
  workId: '6609888a-1234-4567-89ab-cdef01234567',
  h: { kind: 'chapter-bounded', targetEpisodeId: 'ep-1', targetOrdinal: 0 },
  t: { kind: 'unknown' },
  pov: { kind: 'author' },
  presentationOrder: { orderedEpisodeIds: ['ep-1'] },
  contextSha256: 'a'.repeat(64),
} as unknown as NativeReadContext;

afterEach(() => {
  while (sessionIds.length > 0) evictSession(sessionIds.pop()!);
  closeAllDbs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('preWriteValveInput atlas projectId ownership alignment', () => {
  const workUuid = '6609888a-1234-4567-89ab-cdef01234567';

  it('loads adopted atlas keyed by registry project_id "00001" when meta.id is a UUID', async () => {
    const projectPath = makeTempProject();
    writeFileSync(
      path.join(projectPath, 'maps', 'atlas.json'),
      serializeAtlasDocument(makeAdoptedAtlas('00001', 'loc-brickyard-7')),
      'utf8',
    );
    const input = await collectAgentPreWriteValveInput({
      projectPath,
      targetEpisodeId: 'ep-1',
      rawProjectDoc: makeBaseProjectDoc({ id: workUuid, project_id: '00001' }),
      hasConfiguredTextModel: true,
      ctx: {
        sessionId: 'sess-atlas-ok',
        projectPath,
        abort: new AbortController().signal,
        readContext: dummyReadContext,
      },
    });
    expect(input.atlasWorkspace?.projectId).toBe('00001');
    const result = evaluatePreWriteReadinessValve(input);
    const atlasCheck = result.checks.find((c) => c.checkId === 'entity.atlas_spatial_anchors');
    expect(atlasCheck?.passed).toBe(true);
  });

  it('fails closed when atlas belongs to another project "99999"', async () => {
    const projectPath = makeTempProject();
    writeFileSync(
      path.join(projectPath, 'maps', 'atlas.json'),
      serializeAtlasDocument(makeAdoptedAtlas('99999', 'loc-brickyard-7')),
      'utf8',
    );
    const input = await collectAgentPreWriteValveInput({
      projectPath,
      targetEpisodeId: 'ep-1',
      rawProjectDoc: makeBaseProjectDoc({ id: workUuid, project_id: '00001' }),
      hasConfiguredTextModel: true,
      ctx: {
        sessionId: 'sess-atlas-mismatch',
        projectPath,
        abort: new AbortController().signal,
        readContext: dummyReadContext,
      },
    });
    expect(input.atlasWorkspace).toBeUndefined();
    const result = evaluatePreWriteReadinessValve(input);
    const atlasCheck = result.checks.find((c) => c.checkId === 'entity.atlas_spatial_anchors');
    expect(atlasCheck?.passed).toBe(false);
  });

  it('remains compatible with legacy atlas keyed by this project UUID meta.id', async () => {
    const projectPath = makeTempProject();
    writeFileSync(
      path.join(projectPath, 'maps', 'atlas.json'),
      serializeAtlasDocument(makeAdoptedAtlas(workUuid, 'loc-brickyard-7')),
      'utf8',
    );
    const input = await collectAgentPreWriteValveInput({
      projectPath,
      targetEpisodeId: 'ep-1',
      rawProjectDoc: makeBaseProjectDoc({ id: workUuid, project_id: '00001' }),
      hasConfiguredTextModel: true,
      ctx: {
        sessionId: 'sess-atlas-legacy-uuid',
        projectPath,
        abort: new AbortController().signal,
        readContext: dummyReadContext,
      },
    });
    expect(input.atlasWorkspace?.projectId).toBe(workUuid);
  });
});

describe('childExplicitSystemRunner live workbench permission resolution', () => {
  function setupRunner(readPolicy?: NativeDialoguePorts['readNativeWorkbenchPolicy']) {
    let capturedSystemPrompt = '';
    const runNativeDialogueTurn = vi.fn(async (args: { systemPrompt?: string }) => {
      capturedSystemPrompt = args.systemPrompt ?? '';
      return [{ id: 'm-1', role: 'assistant' as const, content: 'ok', createdAt: Date.now() }];
    });
    const ctx = {
      externalSkillRoots: [],
      nativeDialogue: readPolicy
        ? ({ readNativeWorkbenchPolicy: readPolicy } as NativeDialoguePorts)
        : undefined,
    } as unknown as WorkflowRuntimeContext;
    const runner = createRunChildAgentWithExplicitSystem(ctx, {
      solverScopeFor: () => undefined,
      solverOriginFor: () => undefined,
      runNativeDialogueTurn,
    });
    return { runner, runNativeDialogueTurn, getSystemPrompt: () => capturedSystemPrompt };
  }

  it('does not inject discussion readonly notice when live policy is execution despite stale parent discussion mode', async () => {
    const projectPath = makeTempProject();
    const parent = createPrimarySession({
      agentName: 'leader',
      projectPath,
      permissionMode: 'discussion',
    });
    const child = createChildSession({ parentId: parent.id, agentName: 'story-planner-agent' });
    sessionIds.push(parent.id, child.id);
    expect(child.permissionMode).toBe('discussion');

    const readPolicy = vi.fn(async () => 'execution' as const);
    const { runner, getSystemPrompt } = setupRunner(readPolicy);
    await runner(
      child,
      'story-planner-agent',
      { requirement: '搭建大纲' },
      {
        abort: new AbortController().signal,
        spawnDepth: 1,
        source: 'subagent',
        allowedTools: ['outline_update', 'scene_graph_update', 'recall_story'],
      },
    );

    expect(readPolicy).toHaveBeenCalledWith({ projectPath, sessionId: parent.id });
    expect(child.permissionMode).toBe('execution');
    expect(getSystemPrompt()).not.toContain('暂未挂载');
    expect(getSystemPrompt()).toContain('outline_update');
  });

  it('keeps readonly write-tool prohibition notice when live policy is truly discussion', async () => {
    const projectPath = makeTempProject();
    const parent = createPrimarySession({
      agentName: 'leader',
      projectPath,
      permissionMode: 'discussion',
    });
    const child = createChildSession({ parentId: parent.id, agentName: 'story-planner-agent' });
    sessionIds.push(parent.id, child.id);

    const readPolicy = vi.fn(async () => 'discussion' as const);
    const { runner, getSystemPrompt } = setupRunner(readPolicy);
    await runner(
      child,
      'story-planner-agent',
      { requirement: '仅讨论大纲' },
      {
        abort: new AbortController().signal,
        spawnDepth: 1,
        source: 'subagent',
        allowedTools: ['outline_update', 'scene_graph_update', 'recall_story'],
      },
    );

    expect(child.permissionMode).toBe('discussion');
    expect(getSystemPrompt()).toContain('因当前处于「discussion」模式暂未挂载');
  });

  it('preserves monotonic readonly conservation even if live policy port returns execution', async () => {
    const projectPath = makeTempProject();
    const parent = createPrimarySession({
      agentName: 'leader',
      projectPath,
      permissionMode: 'readonly',
    });
    const child = createChildSession({ parentId: parent.id, agentName: 'story-planner-agent' });
    sessionIds.push(parent.id, child.id);

    const readPolicy = vi.fn(async () => 'execution' as const);
    const { runner, getSystemPrompt } = setupRunner(readPolicy);
    await runner(
      child,
      'story-planner-agent',
      { requirement: '只读审核' },
      {
        abort: new AbortController().signal,
        spawnDepth: 1,
        source: 'subagent',
        allowedTools: ['outline_update', 'scene_graph_update', 'recall_story'],
      },
    );

    expect(readPolicy).not.toHaveBeenCalled();
    expect(child.capabilityMode).toBe('readonly');
    expect(child.permissionMode).not.toBe('execution');
    expect(getSystemPrompt()).toContain('因当前处于「readonly」模式暂未挂载');
  });

  it('never widens showcase sandbox 00000 child session to execution', async () => {
    const projectPath = makeTempProject('00000');
    const parent = createPrimarySession({
      agentName: 'leader',
      projectPath,
      permissionMode: 'discussion',
    });
    const child = createChildSession({ parentId: parent.id, agentName: 'story-planner-agent' });
    sessionIds.push(parent.id, child.id);

    const readPolicy = vi.fn(async () => 'execution' as const);
    const { runner, getSystemPrompt } = setupRunner(readPolicy);
    await runner(
      child,
      'story-planner-agent',
      { requirement: '沙盒草案' },
      {
        abort: new AbortController().signal,
        spawnDepth: 1,
        source: 'subagent',
        allowedTools: ['outline_update', 'scene_graph_update', 'recall_story'],
      },
    );

    expect(readPolicy).not.toHaveBeenCalled();
    expect(child.permissionMode).toBe('discussion');
    expect(getSystemPrompt()).toContain('因当前处于「discussion」模式暂未挂载');
  });
});
