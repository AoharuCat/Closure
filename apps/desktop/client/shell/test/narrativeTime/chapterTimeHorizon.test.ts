import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  nativeReadContextSchema,
  sceneGraphSchema,
  sceneNarrativeTimeSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { sceneGraphReadHandler } from '../../main/ipc/toolHandlers/sceneGraphHandlers';
import { authorCarrier } from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';

const effects = vi.hoisted(() => ({ assertNative: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.HOME, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/runtime/nativeChapterSourceReceipt')>();
  return { ...actual, assertNativeChapterSourceCurrent: effects.assertNative };
});

const tempRoots: string[] = [];
afterAll(() => {
  closeDb();
  for (const r of tempRoots) revokePath(r);
  expect(effects.assertNative).not.toHaveBeenCalled();
});

function buildMultiChapterFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'chapter-time-horizon-'));
  tempRoots.push(root);
  allowPath(root);
  const doc = createEmptyProjectDocument('章内安全时间视野', 'novel');
  const workId = doc.meta.id;
  const base = authorCarrier(workId);

  const anchorPast = structuredClone(base.anchors[0]!);
  anchorPast.anchorId = 'anchor-past';
  anchorPast.value = { kind: 'exact', tick: '1000', quantum: '1' };

  const anchorCurrent = structuredClone(base.anchors[0]!);
  anchorCurrent.anchorId = 'anchor-current';
  anchorCurrent.value = { kind: 'exact', tick: '2000', quantum: '1' };

  const anchorFuture = structuredClone(base.anchors[0]!);
  anchorFuture.anchorId = 'anchor-future-spoiler';
  anchorFuture.value = { kind: 'exact', tick: '99000', quantum: '1' };

  const narrativeTime = sceneNarrativeTimeSchema.parse({
    workId,
    revision: 'plans-horizon-1',
    calendars: base.calendars,
    anchors: [anchorPast, anchorCurrent, anchorFuture],
    plans: [
      {
        planId: 'plan-past',
        revision: '1',
        kind: 'point',
        at: { anchorId: 'anchor-past', revision: '1' },
        original: { text: '第一章黎明', unit: 'hour', precision: 'subday' },
        provenance: { kind: 'author-plan' },
      },
      {
        planId: 'plan-current',
        revision: '1',
        kind: 'point',
        at: { anchorId: 'anchor-current', revision: '1' },
        original: { text: '第二章正午', unit: 'hour', precision: 'subday' },
        provenance: { kind: 'author-plan' },
      },
      {
        planId: 'plan-future-climax',
        revision: '1',
        kind: 'point',
        at: { anchorId: 'anchor-future-spoiler', revision: '1' },
        original: { text: '第99章终局大决战日', unit: 'day', precision: 'day' },
        provenance: { kind: 'author-plan' },
      },
    ],
  });

  doc.scene_graph = sceneGraphSchema.parse({
    narrativeTime,
    lines: [{ id: 'main', name: '主线', is_main_thread: true }],
    nodes: [
      {
        id: 'scene-ch0',
        title: '过去场',
        role: 'normal',
        lineTags: ['main'],
        storyTime: 0,
        episodeId: 'ep-0',
        presentationOrder: { chapter: 0, pos: 0 },
        timePlanRef: { planId: 'plan-past' },
      },
      {
        id: 'scene-ch1',
        title: '当前场',
        role: 'normal',
        lineTags: ['main'],
        storyTime: 1,
        episodeId: 'ep-1',
        presentationOrder: { chapter: 1, pos: 0 },
        timePlanRef: { planId: 'plan-current' },
      },
      {
        id: 'scene-ch2-future',
        title: '未来剧透终局场',
        role: 'core-anchor',
        lineTags: ['main'],
        storyTime: 2,
        episodeId: 'ep-2',
        presentationOrder: { chapter: 2, pos: 0 },
        timePlanRef: { planId: 'plan-future-climax' },
      },
    ],
    edges: [
      { id: 'e-01', type: 'CAUSAL', from: 'scene-ch0', to: 'scene-ch1' },
      { id: 'e-12', type: 'CAUSAL', from: 'scene-ch1', to: 'scene-ch2-future' },
    ],
  });

  saveProject(root, doc);
  ensureProject({ name: doc.meta.name, type: 'novel', localFingerprint: root, path: root });
  return { root, workId };
}

function makeScope(
  root: string,
  workId: string,
  h: NativeReadContext['h'],
  pov: NativeReadContext['pov'] = { kind: 'author' },
): NativeReadContext {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath: root,
    sessionId: 'session',
    workId,
    originalRequestId: 'horizon-query',
    target: { episodeId: 'ep-1', targetOrdinal: 1 },
    presentationOrder: {
      orderedEpisodeIds: ['ep-0', 'ep-1', 'ep-2'],
      witnessSha256: 'a'.repeat(64),
    },
    h,
    t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    pov,
    provenance: { source: 'manual-chapter', manualActionId: 'action' },
    contextSha256: 'a'.repeat(64),
  });
}

const noopValidate = async () => {};

function callRead(
  root: string,
  params: Record<string, unknown>,
  readContext?: NativeReadContext,
  validateReadContext?: () => Promise<void>,
) {
  return sceneGraphReadHandler({
    projectDir: root,
    sessionId: 'session',
    params,
    abort: new AbortController().signal,
    ...(readContext ? { readContext } : {}),
    ...(validateReadContext ? { validateReadContext } : {}),
  });
}

describe('P1-2: SceneTimePlan 与日历章内安全视野 (chapterTimeHorizon)', () => {
  it('保留裸 authorPlans:true 在 chapter-bounded 下的严格拒绝不变', async () => {
    const { root, workId } = buildMultiChapterFixture();
    const bounded = makeScope(
      root,
      workId,
      { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: true },
      { kind: 'author' },
    );
    const res = await callRead(root, { authorPlans: true }, bounded, noopValidate);
    expect(res.metadata).toMatchObject({ ok: false, code: 'author-plan-scope-required' });
    expect(res.output).not.toContain('anchor-future-spoiler');
  });

  it('chapterTimeHorizon:true 在 chapter-bounded 返回日历与 ordinal <= targetOrdinal 场计划，严格剥离未来场景/计划/锚点', async () => {
    const { root, workId } = buildMultiChapterFixture();
    const bounded = makeScope(
      root,
      workId,
      { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: true },
      { kind: 'author' },
    );
    const res = await callRead(root, { chapterTimeHorizon: true }, bounded, noopValidate);
    expect(res.metadata).toMatchObject({
      type: 'chapter_time_horizon_read',
      ok: true,
      sceneCount: 2,
      hasNarrativeTime: true,
      targetOrdinal: 1,
    });
    const payload = JSON.parse(res.output);
    expect(payload.narrativeTime.calendars).toHaveLength(1);
    expect(payload.narrativeTime.plans.map((p: { planId: string }) => p.planId)).toEqual([
      'plan-past',
      'plan-current',
    ]);
    expect(payload.narrativeTime.anchors.map((a: { anchorId: string }) => a.anchorId)).toEqual([
      'anchor-past',
      'anchor-current',
    ]);
    expect(payload.scenes.map((s: { sceneId: string }) => s.sceneId)).toEqual([
      'scene-ch0',
      'scene-ch1',
    ]);
    expect(res.output).not.toContain('scene-ch2-future');
    expect(res.output).not.toContain('plan-future-climax');
    expect(res.output).not.toContain('anchor-future-spoiler');
    expect(res.output).not.toContain('第99章终局大决战日');
  });

  it('chapterTimeHorizon:true + timeQuery 允许查询已解锁场并拒绝泄露未来场或未来锚点', async () => {
    const { root, workId } = buildMultiChapterFixture();
    const bounded = makeScope(
      root,
      workId,
      { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: false },
      { kind: 'reader' },
    );

    const okRes = await callRead(
      root,
      {
        chapterTimeHorizon: true,
        timeQuery: {
          workId,
          query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene-ch1' } },
        },
      },
      bounded,
      noopValidate,
    );
    expect(okRes.metadata).toMatchObject({ type: 'chapter_time_horizon_query', ok: true });
    expect(okRes.output).toContain('anchor-current');
    expect(okRes.output).not.toContain('anchor-future-spoiler');

    const futureRes = await callRead(
      root,
      {
        chapterTimeHorizon: true,
        timeQuery: {
          workId,
          query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene-ch2-future' } },
        },
      },
      bounded,
      noopValidate,
    );
    expect(futureRes.output).not.toContain('99000');
    expect(futureRes.output).not.toContain('第99章终局大决战日');
    expect(futureRes.output).not.toContain('plan-future-climax');
    expect(futureRes.output).not.toContain('anchor-future-spoiler');
    expect(futureRes.metadata).toMatchObject({
      type: 'chapter_time_horizon_query',
      ok: true,
      status: 'unknown',
    });
  });

  it('chapterTimeHorizon:true 拒绝 character 视角、unavailable、缺失范围与混合 planPreview', async () => {
    const { root, workId } = buildMultiChapterFixture();
    const missing = await callRead(root, { chapterTimeHorizon: true });
    expect(missing.metadata).toMatchObject({ ok: false, code: 'read-context-required' });

    const charScope = {
      ...makeScope(root, workId, {
        kind: 'chapter-bounded',
        targetOrdinal: 1,
        includeTargetPreEdit: true,
      }),
      pov: { kind: 'character', characterId: 'hero' },
    } as unknown as NativeReadContext;
    const charRes = await callRead(root, { chapterTimeHorizon: true }, charScope, noopValidate);
    expect(charRes.metadata).toMatchObject({ ok: false, code: 'author-plan-scope-required' });

    const previewMix = await callRead(
      root,
      { chapterTimeHorizon: true, planPreview: {} },
      makeScope(root, workId, {
        kind: 'chapter-bounded',
        targetOrdinal: 1,
        includeTargetPreEdit: true,
      }),
      noopValidate,
    );
    expect(previewMix.metadata).toMatchObject({ ok: false, code: 'invalid-input' });
  });
});
