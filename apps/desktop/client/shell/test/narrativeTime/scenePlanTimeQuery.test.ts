import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import {
  nativeReadContextSchema,
  parseScenePlanTimeQuery,
  projectDocumentSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { registerBuiltinTools, registry, setExecuteToolFn } from '@closure/desktop-agent';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { sceneGraphReadHandler } from '../../main/ipc/toolHandlers/sceneGraphHandlers';
import { queryScenePlans, readScenePlans } from '../../main/narrativeTime/scenePlanService';
import { authorGraph } from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';
import { withinEnvelope } from '../../../../../../packages/shared-contracts/src/contracts/narrative-time/value';

const effects = vi.hoisted(() => ({
  assertNative: vi.fn(() => {
    throw new Error('A query must never prepare a write effect');
  }),
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.HOME, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/runtime/nativeChapterSourceReceipt')>();
  return { ...actual, assertNativeChapterSourceCurrent: effects.assertNative };
});
afterAll(() => {
  closeDb();
  expect(effects.assertNative).not.toHaveBeenCalled();
});

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'author-time-query-'));
  allowPath(root);
  const document = createEmptyProjectDocument('时间查询', 'novel');
  document.scene_graph = authorGraph(document.meta.id);
  saveProject(root, document);
  ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
  return { root, file: path.join(root, 'project.yaml'), workId: document.meta.id };
}
function scope(root: string, workId: string): NativeReadContext {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath: root,
    sessionId: 'session',
    workId,
    originalRequestId: 'query',
    target: { episodeId: 'episode', targetOrdinal: 0 },
    presentationOrder: { orderedEpisodeIds: ['episode'], witnessSha256: 'a'.repeat(64) },
    h: { kind: 'whole-book-author-plan' },
    t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    pov: { kind: 'author' },
    provenance: { source: 'manual-chapter', manualActionId: 'action' },
    contextSha256: 'a'.repeat(64),
  });
}
const current = async () => {};
const question = (workId: string) => ({
  workId,
  query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } },
});
async function basis(root: string) {
  const result = await readScenePlans(root);
  if (!result.ok) throw new Error(result.message);
  return result.source;
}
function read(
  root: string,
  params: Record<string, unknown>,
  readContext?: NativeReadContext,
  validateReadContext?: () => Promise<void>,
  abort = new AbortController().signal,
) {
  return sceneGraphReadHandler({
    projectDir: root,
    sessionId: 'session',
    params,
    abort,
    ...(readContext ? { readContext } : {}),
    ...(validateReadContext ? { validateReadContext } : {}),
  });
}

function persistPointExpression(root: string, text: string) {
  const document = loadProject(root)!;
  const plan = document.scene_graph!.narrativeTime!.plans.find((item) => item.planId === 'point');
  if (!plan) throw new Error('Expected stored point plan');
  plan.original.text = text;
  expect(projectDocumentSchema.safeParse(document).success).toBe(true);
  saveProject(root, document);
  const stored = loadProject(root);
  expect(projectDocumentSchema.safeParse(stored).success).toBe(true);
  expect(
    stored!.scene_graph!.narrativeTime!.plans.find((item) => item.planId === 'point')!.original
      .text,
  ).toBe(text);
}

async function capturedQueryPayload(root: string, workId: string) {
  const result = await queryScenePlans(
    root,
    { ...question(workId), expectedSource: await basis(root) },
    { source: 'agent', assertCurrent: current },
  );
  if (!result.ok) throw new Error(result.message);
  return {
    sourceBasis: result.source,
    interpretation: result.interpretation,
    answer: result.answer,
  };
}

describe('author time query shell wire', () => {
  it('computes relative scene resolution and endpoint elapsed through registered parameters and the real handler', async () => {
    const { root, file, workId } = fixture();
    const document = loadProject(root)!;
    const graph = document.scene_graph!;
    const relative = graph.narrativeTime!.plans.find((plan) => plan.planId === 'relative');
    if (relative?.kind !== 'relative') throw new Error('Expected relative plan');
    relative.relative.relativeTo = { anchorId: 'scene-a:time', revision: '1' };
    graph.nodes[1].timePlanRef = { planId: 'relative' };
    saveProject(root, document);
    const source = await basis(root);
    const before = readFileSync(file);
    const host = scope(root, workId);
    registerBuiltinTools();
    const tool = registry.get('scene_graph_read')!;
    setExecuteToolFn(async (_id, params, context) =>
      sceneGraphReadHandler({
        params: params as Record<string, unknown>,
        ...context,
        validateReadContext: current,
      }),
    );
    const context = {
      projectPath: root,
      sessionId: 'session',
      abort: new AbortController().signal,
      readContext: host,
    };
    try {
      const resolved = await tool.execute(
        tool.parameters!.parse({
          authorPlans: true,
          timeQuery: {
            workId,
            expectedSource: source,
            query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'scene' } },
          },
        }),
        context,
      );
      expect(JSON.parse(resolved.output)).toMatchObject({
        sourceBasis: source,
        interpretation: 'author-intent',
        answer: {
          status: 'resolved',
          scene: { sceneId: 'scene', storyTime: 9 },
          effective: {
            kind: 'point',
            at: {
              status: 'exact',
              derived: true,
              value: { tick: '3000' },
              basis: {
                plan: { planId: 'relative', revision: '1' },
                anchor: { anchorId: 'scene-a:time', revision: '1', value: { tick: '0' } },
                calendar: { calendarId: 'four-suns', revision: '1' },
              },
            },
          },
        },
      });
      const elapsed = await tool.execute(
        tool.parameters!.parse({
          authorPlans: true,
          timeQuery: {
            workId,
            expectedSource: source,
            query: {
              kind: 'endpoint-difference',
              from: { kind: 'plan', planId: 'point' },
              to: { kind: 'scene', sceneId: 'scene', endpoint: 'at' },
            },
          },
        }),
        context,
      );
      expect(JSON.parse(elapsed.output)).toMatchObject({
        sourceBasis: source,
        answer: {
          status: 'endpoint-difference',
          interpretation: 'author-intent',
          relation: 'before',
          elapsed: { kind: 'exact', tick: '3000' },
        },
      });
      expect(elapsed.effectEvidence).toBeUndefined();
      expect(readFileSync(file)).toEqual(before);
      expect(loadProject(root)!.scene_graph!.nodes[1].storyTime).toBe(9);
    } finally {
      setExecuteToolFn(undefined);
    }
  });
  it('refuses ambiguous interval endpoints at the real handler without changing source or old ordinals', async () => {
    const { root, file, workId } = fixture();
    const document = loadProject(root)!;
    document.scene_graph!.nodes[1].timePlanRef = { planId: 'interval' };
    saveProject(root, document);
    const before = readFileSync(file);
    const source = await basis(root);
    const response = await read(
      root,
      {
        authorPlans: true,
        timeQuery: {
          workId,
          expectedSource: source,
          query: {
            kind: 'endpoint-difference',
            from: { kind: 'scene', sceneId: 'scene' },
            to: { kind: 'anchor', anchor: { anchorId: 'end', revision: '1' } },
          },
        },
      },
      scope(root, workId),
      current,
    );
    expect(response.metadata).toMatchObject({ ok: false, code: 'ambiguous' });
    expect(response.output).not.toContain('sourceBasis');
    expect(response.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
    expect(await basis(root)).toEqual(source);
    expect(loadProject(root)!.scene_graph!.nodes[1].storyTime).toBe(9);
  });
  it('returns the exact captured source and versioned plan as author intent without writing', async () => {
    const { root, file, workId } = fixture();
    const source = await basis(root);
    const before = readFileSync(file);
    const response = await read(
      root,
      { authorPlans: true, timeQuery: { ...question(workId), expectedSource: source } },
      scope(root, workId),
      current,
    );
    expect(response.metadata).toEqual({
      type: 'author_time_plan_query',
      ok: true,
      status: 'resolved',
    });
    const payload = JSON.parse(response.output);
    expect(withinEnvelope(response.output)).toBe(true);
    expect(response.output).toBe(JSON.stringify(payload, null, 2));
    expect(payload.sourceBasis).toEqual(source);
    expect(payload).toMatchObject({
      interpretation: 'author-intent',
      answer: {
        status: 'resolved',
        carrierRevision: 'plans-1',
        material: {
          plan: { planId: 'point', revision: '1' },
          anchors: [{ domain: { workId, domainId: 'story', revision: '1' } }],
        },
      },
    });
    expect(payload.answer.effective.at.basis).toMatchObject({
      plan: { planId: 'point', revision: '1' },
      anchorReference: { anchorId: 'scene-a:time', revision: '1' },
      calendar: { calendarId: 'four-suns', revision: '1' },
    });
    expect(payload).not.toHaveProperty('narrativeTime');
    expect(payload).not.toHaveProperty('scenes');
    expect(response.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
  });
  it('refuses a complete query containing valid stored 16000-character plan material without partial data or effects', async () => {
    const { root, file, workId } = fixture();
    const marker = 'QOUT16K-MATERIAL-';
    persistPointExpression(root, marker + '时'.repeat(16000 - marker.length));
    const graph = structuredClone(loadProject(root)!.scene_graph!);
    const ordinals = graph.nodes.map((node) => ({ sceneId: node.id, storyTime: node.storyTime }));
    const before = readFileSync(file);
    const source = await basis(root);
    const starts = effects.assertNative.mock.calls.length;
    const payload = await capturedQueryPayload(root, workId);
    expect(payload.sourceBasis).toEqual(source);
    expect(withinEnvelope(payload)).toBe(true);
    expect(withinEnvelope(JSON.stringify(payload, null, 2))).toBe(false);
    registerBuiltinTools();
    const params = registry.get('scene_graph_read')!.parameters!.parse({
      authorPlans: true,
      timeQuery: { ...question(workId), expectedSource: source },
    });
    const response = await read(root, params, scope(root, workId), current);
    expect(response.metadata).toEqual({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'range',
    });
    expect(withinEnvelope(response.output)).toBe(true);
    expect(response.output).not.toContain(marker);
    expect(response.output).not.toContain('sourceBasis');
    expect(response.output).not.toContain('material');
    expect(response.output).not.toContain('answer');
    expect(response.effectEvidence).toBeUndefined();
    expect(effects.assertNative.mock.calls.length).toBe(starts);
    const compactParams = registry.get('scene_graph_read')!.parameters!.parse({
      authorPlans: true,
      timeQuery: {
        workId,
        expectedSource: source,
        query: { ...question(workId).query, projection: 'compact' },
      },
    });
    const compact = await read(root, compactParams, scope(root, workId), current);
    expect(compact.metadata).toEqual({
      type: 'author_time_plan_query',
      ok: true,
      status: 'resolved-compact',
    });
    const visible = JSON.parse(compact.output);
    expect(withinEnvelope(compact.output)).toBe(true);
    expect(compact.output).toBe(JSON.stringify(visible, null, 2));
    expect(compact.output).not.toContain(marker);
    expect(visible).toMatchObject({
      sourceBasis: source,
      interpretation: 'author-intent',
      answer: {
        status: 'resolved-compact',
        projection: 'compact',
        carrierRevision: 'plans-1',
        plan: { planId: 'point', revision: '1' },
        effective: {
          at: {
            status: 'exact',
            value: { kind: 'exact', tick: '0', quantum: '1' },
            sourceRefs: {
              carrierRevision: 'plans-1',
              plan: { planId: 'point', revision: '1' },
              anchor: { anchorId: 'scene-a:time', revision: '1' },
              calendar: { calendarId: 'four-suns', revision: '1' },
            },
          },
        },
        omittedFields: expect.arrayContaining([
          'originals',
          'calendarDefinitions',
          'provenance',
          'reasons',
          'sceneLabels',
        ]),
      },
    });
    expect(visible.answer).not.toHaveProperty('material');
    expect(visible.answer.scene).not.toHaveProperty('storyTimeLabel');
    expect(compact.effectEvidence).toBeUndefined();
    expect(effects.assertNative.mock.calls.length).toBe(starts);
    expect(readFileSync(file)).toEqual(before);
    expect(await basis(root)).toEqual(source);
    const after = loadProject(root)!.scene_graph!;
    expect(after).toEqual(graph);
    expect(after.nodes.map((node) => ({ sceneId: node.id, storyTime: node.storyTime }))).toEqual(
      ordinals,
    );
  });
  it('admits the raw query object but refuses JSON-escaping expansion without leaking material or changing source', async () => {
    const { root, file, workId } = fixture();
    const marker = 'QOUT-ESCAPE-MATERIAL-';
    persistPointExpression(root, marker);
    const baseline = await capturedQueryPayload(root, workId);
    const baselineText = JSON.stringify(baseline, null, 2);
    expect(withinEnvelope(baselineText)).toBe(true);
    // Resolve contains two copies of the plan. With this fixture size, plain characters
    // consume two thirds of the remaining text capacity; escaped quotes exceed it.
    const quoteCount = Math.floor((16000 - baselineText.length) / 3);
    expect(quoteCount).toBeGreaterThan(100);
    const escapedText = marker + '"'.repeat(quoteCount);
    expect(escapedText.length).toBeLessThan(16000);
    persistPointExpression(root, escapedText);
    const graph = structuredClone(loadProject(root)!.scene_graph!);
    const ordinals = graph.nodes.map((node) => ({ sceneId: node.id, storyTime: node.storyTime }));
    const before = readFileSync(file);
    const source = await basis(root);
    const starts = effects.assertNative.mock.calls.length;
    const payload = await capturedQueryPayload(root, workId);
    expect(payload.sourceBasis).toEqual(source);
    expect(withinEnvelope(payload)).toBe(true);
    expect(withinEnvelope(JSON.stringify(payload, null, 2))).toBe(false);
    // An equal-length non-escaping control fits the exact same complete output shape.
    const control = structuredClone(payload);
    if (
      control.answer.status !== 'resolved' ||
      control.answer.effective.kind !== 'point' ||
      !control.answer.effective.at.basis.plan
    ) {
      throw new Error('Expected a point answer with complete stored plan basis');
    }
    const plainText = marker + 'x'.repeat(quoteCount);
    control.answer.material.plan.original.text = plainText;
    control.answer.effective.at.basis.plan.original.text = plainText;
    expect(withinEnvelope(JSON.stringify(control, null, 2))).toBe(true);
    registerBuiltinTools();
    const params = registry.get('scene_graph_read')!.parameters!.parse({
      authorPlans: true,
      timeQuery: { ...question(workId), expectedSource: source },
    });
    const response = await read(root, params, scope(root, workId), current);
    expect(response.metadata).toEqual({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'range',
    });
    expect(withinEnvelope(response.output)).toBe(true);
    expect(response.output).not.toContain(marker);
    expect(response.output).not.toContain('sourceBasis');
    expect(response.output).not.toContain('material');
    expect(response.output).not.toContain('answer');
    expect(response.effectEvidence).toBeUndefined();
    expect(effects.assertNative.mock.calls.length).toBe(starts);
    expect(readFileSync(file)).toEqual(before);
    expect(await basis(root)).toEqual(source);
    const after = loadProject(root)!.scene_graph!;
    expect(after).toEqual(graph);
    expect(after.nodes.map((node) => ({ sceneId: node.id, storyTime: node.storyTime }))).toEqual(
      ordinals,
    );
  });
  it('requires literal authorPlans true and refuses query preview mixtures before structural reads', async () => {
    const { root, workId } = fixture();
    for (const authorPlans of [undefined, false, 'true', 1]) {
      const response = await read(
        root,
        { authorPlans, timeQuery: question(workId) },
        scope(root, workId),
        current,
      );
      expect(response.metadata).toMatchObject({ ok: false, code: 'invalid-input' });
      expect(response.output).not.toContain('sourceBasis');
      expect(response.output).not.toContain('narrativeTime');
    }
    const mixed = await read(
      root,
      { authorPlans: true, timeQuery: question(workId), planPreview: {} },
      scope(root, workId),
      current,
    );
    expect(mixed.metadata).toMatchObject({ ok: false, code: 'invalid-input' });
  });
  it('refuses missing narrow character and foreign host scopes without exposing query data', async () => {
    const { root, workId } = fixture();
    const params = { authorPlans: true, timeQuery: question(workId) };
    const missing = await read(root, params);
    expect(missing.metadata).toMatchObject({ code: 'read-context-required' });
    const whole = scope(root, workId);
    const narrow = {
      ...whole,
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
    } as NativeReadContext;
    const character = {
      ...whole,
      pov: { kind: 'character', characterId: 'hero' },
    } as unknown as NativeReadContext;
    for (const context of [narrow, character]) {
      const response = await read(root, params, context, current);
      expect(response.metadata).toMatchObject({ code: 'author-plan-scope-required' });
      expect(response.output).not.toContain('sourceBasis');
    }
    const foreign = await read(root, params, scope(root, 'other-work'), current);
    expect(foreign.metadata).toMatchObject({ code: 'read-context-work-mismatch' });
  });
  it('revalidates host scope inside the lock and again before returning query material', async () => {
    const { root, workId } = fixture();
    let validations = 0;
    const response = await read(
      root,
      { authorPlans: true, timeQuery: question(workId) },
      scope(root, workId),
      async () => {
        if (++validations === 3) throw new Error('Scope revoked after computation');
      },
    );
    expect(validations).toBe(3);
    expect(response.metadata).toMatchObject({ ok: false, code: 'read-context-unavailable' });
    expect(response.output).not.toContain('sourceBasis');
    expect(response.output).not.toContain('第三天夜晚');
  });
  it('reads after an earlier locked writer and returns that exact newer source basis', async () => {
    const { root, workId } = fixture();
    const old = await basis(root);
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writing = withProjectLock(root, async () => {
      started();
      await hold;
      const document = loadProject(root)!;
      document.meta.name = 'Earlier queued writer';
      saveProject(root, document);
    });
    await ready;
    const pending = queryScenePlans(root, question(workId), {
      source: 'agent',
      assertCurrent: current,
    });
    release();
    await writing;
    const result = await pending;
    expect(result).toMatchObject({ ok: true, answer: { status: 'resolved' } });
    if (!result.ok) throw new Error(result.message);
    expect(result.source).toEqual(await basis(root));
    expect(result.source.contentHash).not.toBe(old.contentHash);
  });
  it('rejects stale content foreign source bases and wrong-work queries without mutation', async () => {
    const { root, workId, file } = fixture();
    const foreign = fixture();
    const source = await basis(root);
    const before = readFileSync(file);
    const host = { source: 'agent' as const, assertCurrent: current };
    expect(
      await queryScenePlans(
        root,
        { ...question(workId), expectedSource: { ...source, contentHash: '0'.repeat(64) } },
        host,
      ),
    ).toMatchObject({ ok: false, code: 'conflict', effect: 'none' });
    expect(
      await queryScenePlans(
        root,
        { ...question(workId), expectedSource: await basis(foreign.root) },
        host,
      ),
    ).toMatchObject({ ok: false, code: 'conflict' });
    expect(await queryScenePlans(root, question(foreign.workId), host)).toMatchObject({
      ok: false,
      code: 'wrong-work',
    });
    expect(readFileSync(file)).toEqual(before);
  });
  it('checks cancellation before work while queued and after host revalidation', async () => {
    const { root, workId } = fixture();
    const abort = new AbortController();
    abort.abort();
    expect(
      await queryScenePlans(root, question(workId), {
        source: 'agent',
        assertCurrent: current,
        signal: abort.signal,
      }),
    ).toMatchObject({ ok: false, code: 'cancelled' });
    const during = new AbortController();
    let calls = 0;
    const response = await read(
      root,
      { authorPlans: true, timeQuery: question(workId) },
      scope(root, workId),
      async () => {
        if (++calls === 3) during.abort();
      },
      during.signal,
    );
    expect(response.metadata).toMatchObject({ ok: false, code: 'cancelled' });
    expect(response.output).not.toContain('sourceBasis');
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const locked = withProjectLock(root, async () => {
      started();
      await hold;
    });
    await ready;
    const queuedAbort = new AbortController();
    const queued = queryScenePlans(root, question(workId), {
      source: 'agent',
      assertCurrent: current,
      signal: queuedAbort.signal,
    });
    queuedAbort.abort();
    release();
    await locked;
    expect(await queued).toMatchObject({ ok: false, code: 'cancelled' });
  });
  it('reports actual-world and character knowledge unavailable even under author H and explicit T', async () => {
    const { root, workId } = fixture();
    const host = {
      ...scope(root, workId),
      t: { kind: 'ordinal-bound', ceiling: 9 },
    } as NativeReadContext;
    const actual = await read(
      root,
      {
        authorPlans: true,
        timeQuery: { workId, query: { kind: 'actual-world', subjectId: 'hero' } },
      },
      host,
      current,
    );
    expect(JSON.parse(actual.output)).toMatchObject({
      interpretation: 'author-intent',
      answer: { status: 'unavailable', requiredInterface: { tool: 'query_world_state' } },
    });
    const cognition = await read(
      root,
      {
        authorPlans: true,
        timeQuery: { workId, query: { kind: 'character-knowledge', characterSubjectId: 'hero' } },
      },
      host,
      current,
    );
    expect(JSON.parse(cognition.output)).toMatchObject({
      answer: { status: 'unavailable', requiredInterface: { tool: 'query_cognition' } },
    });
    expect(cognition.output).not.toContain('knows');
    expect(actual.output).not.toContain('material');
  });
  it('rejects malformed time queries at the handler boundary without falling back to all plans', async () => {
    const { root, workId } = fixture();
    const response = await read(
      root,
      { authorPlans: true, timeQuery: { ...question(workId), unexpected: true } },
      scope(root, workId),
      current,
    );
    expect(response.metadata).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(response.output).not.toContain('sourceBasis');
  });
  it('keeps ordinary structural reads free of plans and refuses an unqualified default read', async () => {
    const { root, workId } = fixture();
    const allowed = await read(root, {}, scope(root, workId), current);
    const graph = JSON.parse(allowed.output);
    expect(graph).not.toHaveProperty('narrativeTime');
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes.every((node: Record<string, unknown>) => !('timePlanRef' in node))).toBe(
      true,
    );
    const refused = await read(root, {});
    expect(refused.metadata).toMatchObject({ ok: false, reason: 'read-context-missing' });
    expect(refused.output).not.toContain('sourceBasis');
    expect(refused.output).not.toContain('第三天夜晚');
  });
  it('admits 64 solver variables before enforcing the separate complete-output bound and refuses variable overflow', async () => {
    const { root, file, workId } = fixture();
    const document = loadProject(root)!;
    const template = document.scene_graph!.narrativeTime!.anchors.find(
      (item) => item.anchorId === 'unknown',
    )!;
    const anchors = Array.from({ length: 64 }, (_, index) => ({
      ...structuredClone(template),
      anchorId: `query-${index}`,
    }));
    document.scene_graph!.narrativeTime!.anchors.push(...anchors);
    expect(projectDocumentSchema.safeParse(document).success).toBe(true);
    saveProject(root, document);
    const source = await basis(root);
    const before = readFileSync(file);
    const graph = structuredClone(loadProject(root)!.scene_graph!);
    const starts = effects.assertNative.mock.calls.length;
    const query = {
      workId,
      expectedSource: source,
      query: {
        kind: 'solve',
        variables: anchors.map((anchor, index) => ({
          variableId: `v${index}`,
          anchor: { anchorId: anchor.anchorId, revision: anchor.revision },
        })),
        constraints: [],
      },
    };
    expect(parseScenePlanTimeQuery(query)).toMatchObject({ ok: true });
    const solved = await queryScenePlans(root, query, { source: 'agent', assertCurrent: current });
    expect(solved).toMatchObject({
      ok: true,
      source,
      answer: { status: 'solved', solution: { status: 'unknown' } },
    });
    if (!solved.ok || solved.answer.status !== 'solved' || !('bounds' in solved.answer.solution))
      throw new Error('Expected admitted bounded solver result');
    expect(solved.answer.solution.bounds).toHaveLength(64);
    registerBuiltinTools();
    const admitted = registry
      .get('scene_graph_read')!
      .parameters!.parse({ authorPlans: true, timeQuery: query });
    const output = await read(root, admitted, scope(root, workId), current);
    expect(output.metadata).toMatchObject({ type: 'author_time_plan_refusal', code: 'range' });
    expect(output.output).toContain('无法完整返回');
    const overflow = {
      ...query,
      query: {
        ...query.query,
        variables: [
          ...query.query.variables,
          { variableId: 'overflow', anchor: { anchorId: 'unknown', revision: '1' } },
        ],
      },
    };
    expect(parseScenePlanTimeQuery(overflow)).toMatchObject({ ok: false, code: 'range' });
    expect(
      await queryScenePlans(root, overflow, { source: 'agent', assertCurrent: current }),
    ).toMatchObject({ ok: false, code: 'range', effect: 'none' });
    expect(
      (await read(root, { authorPlans: true, timeQuery: overflow }, scope(root, workId), current))
        .metadata,
    ).toMatchObject({ code: 'range' });
    expect(readFileSync(file)).toEqual(before);
    expect(await basis(root)).toEqual(source);
    expect(loadProject(root)!.scene_graph).toEqual(graph);
    expect(effects.assertNative.mock.calls.length).toBe(starts);
  });
  it('returns correlated relative elapsed with exact source while leaving stored uncertainty and graph unchanged', async () => {
    const { root, file, workId } = fixture();
    const document = loadProject(root)!;
    const relative = document.scene_graph!.narrativeTime!.plans.find(
      (item) => item.planId === 'relative',
    );
    if (relative?.kind !== 'relative') throw new Error('Expected relative plan');
    relative.relative.relativeTo = { anchorId: 'approximate', revision: '1' };
    document.scene_graph!.nodes[1].timePlanRef = { planId: 'relative' };
    saveProject(root, document);
    const source = await basis(root);
    const before = readFileSync(file);
    const graph = structuredClone(loadProject(root)!.scene_graph!);
    const starts = effects.assertNative.mock.calls.length;
    registerBuiltinTools();
    const params = registry.get('scene_graph_read')!.parameters!.parse({
      authorPlans: true,
      timeQuery: {
        workId,
        expectedSource: source,
        query: {
          kind: 'endpoint-difference',
          from: { kind: 'anchor', anchor: { anchorId: 'approximate', revision: '1' } },
          to: { kind: 'scene', sceneId: 'scene' },
        },
      },
    });
    const response = await read(root, params, scope(root, workId), current);
    expect(JSON.parse(response.output)).toMatchObject({
      sourceBasis: source,
      interpretation: 'author-intent',
      answer: {
        elapsed: { kind: 'exact', tick: '3000', quantum: '1000' },
        correlationBasis: { kind: 'shared-anchor-fixed-offset' },
        from: { value: { kind: 'approximate', lower: '0', upper: '2000' } },
        to: { status: 'approximate', value: { kind: 'approximate', lower: '3000', upper: '5000' } },
      },
    });
    expect(response.effectEvidence).toBeUndefined();
    expect(effects.assertNative.mock.calls.length).toBe(starts);
    expect(readFileSync(file)).toEqual(before);
    expect(await basis(root)).toEqual(source);
    expect(loadProject(root)!.scene_graph).toEqual(graph);
  });
  it('admits 256 caller constraints but separately refuses seed overflow output overflow and 257 constraints', async () => {
    const { root, file, workId } = fixture();
    const source = await basis(root);
    const before = readFileSync(file);
    const graph = structuredClone(loadProject(root)!.scene_graph!);
    const starts = effects.assertNative.mock.calls.length;
    const constraints = Array.from({ length: 256 }, (_, index) => ({
      constraintId: `c${index}`,
      from: null,
      to: 'u',
      min: '0',
      max: '0',
    }));
    const query = {
      workId,
      expectedSource: source,
      query: {
        kind: 'solve',
        variables: [{ variableId: 'u', anchor: { anchorId: 'unknown', revision: '1' } }],
        constraints,
      },
    };
    expect(parseScenePlanTimeQuery(query)).toMatchObject({ ok: true });
    expect(
      await queryScenePlans(root, query, { source: 'agent', assertCurrent: current }),
    ).toMatchObject({
      ok: true,
      source,
      answer: { status: 'solved', solution: { status: 'feasible' }, constraints },
    });
    registerBuiltinTools();
    const params = registry
      .get('scene_graph_read')!
      .parameters!.parse({ authorPlans: true, timeQuery: query });
    const output = await read(root, params, scope(root, workId), current);
    expect(output.metadata).toMatchObject({ code: 'range' });
    expect(output.output).toContain('无法完整返回');
    const seeded = {
      ...query,
      query: {
        ...query.query,
        variables: [{ variableId: 'u', anchor: { anchorId: 'scene-a:time', revision: '1' } }],
      },
    };
    expect(parseScenePlanTimeQuery(seeded)).toMatchObject({ ok: true });
    expect(
      await queryScenePlans(root, seeded, { source: 'agent', assertCurrent: current }),
    ).toMatchObject({
      ok: false,
      code: 'range',
      message: expect.stringContaining('plus anchor bounds'),
    });
    const seedRefusal = await read(
      root,
      { authorPlans: true, timeQuery: seeded },
      scope(root, workId),
      current,
    );
    expect(seedRefusal.metadata).toMatchObject({ code: 'range' });
    expect(seedRefusal.output).toContain('plus anchor bounds');
    const overflow = {
      ...query,
      query: {
        ...query.query,
        constraints: [...constraints, { ...constraints[0], constraintId: 'overflow' }],
      },
    };
    expect(parseScenePlanTimeQuery(overflow)).toMatchObject({ ok: false, code: 'range' });
    expect(
      await queryScenePlans(root, overflow, { source: 'agent', assertCurrent: current }),
    ).toMatchObject({ ok: false, code: 'range' });
    expect(
      (await read(root, { authorPlans: true, timeQuery: overflow }, scope(root, workId), current))
        .metadata,
    ).toMatchObject({ code: 'range' });
    expect(readFileSync(file)).toEqual(before);
    expect(await basis(root)).toEqual(source);
    expect(loadProject(root)!.scene_graph).toEqual(graph);
    expect(effects.assertNative.mock.calls.length).toBe(starts);
  });
  it('compares with 256 explicit mappings through the real shell and refuses mapping overflow without effects', async () => {
    const { root, file, workId } = fixture();
    const document = loadProject(root)!;
    const carrier = document.scene_graph!.narrativeTime!;
    const calendar = structuredClone(carrier.calendars[0]);
    calendar.calendarId = 'other';
    calendar.domain.domainId = 'other';
    carrier.calendars.push(calendar);
    const anchor = structuredClone(carrier.anchors[1]);
    anchor.anchorId = 'other';
    anchor.domain = calendar.domain;
    anchor.calendar = { calendarId: calendar.calendarId, revision: calendar.revision };
    anchor.value = { kind: 'exact', tick: '4010', quantum: '2' };
    carrier.anchors.push(anchor);
    expect(projectDocumentSchema.safeParse(document).success).toBe(true);
    saveProject(root, document);
    const mapping = {
      mappingId: 'm0',
      revision: '1',
      from: carrier.anchors[1].domain,
      to: calendar.domain,
      scale: { numerator: '2', denominator: '1' },
      offset: { numerator: '10', denominator: '1' },
    };
    const mappings = Array.from({ length: 256 }, (_, index) => ({
      ...mapping,
      mappingId: `m${index}`,
      to: index === 0 ? mapping.to : { ...mapping.to, domainId: `unused-${index}` },
    }));
    const source = await basis(root);
    const before = readFileSync(file);
    const graph = structuredClone(loadProject(root)!.scene_graph!);
    const starts = effects.assertNative.mock.calls.length;
    const query = {
      workId,
      expectedSource: source,
      query: {
        kind: 'difference',
        from: { anchorId: 'end', revision: '1' },
        to: { anchorId: 'other', revision: '1' },
        mappings,
      },
    };
    expect(parseScenePlanTimeQuery(query)).toMatchObject({ ok: true });
    expect(
      await queryScenePlans(root, query, { source: 'agent', assertCurrent: current }),
    ).toMatchObject({
      ok: true,
      source,
      answer: {
        status: 'difference',
        elapsed: { kind: 'exact', tick: '0' },
        mappingBasis: { mapping },
      },
    });
    registerBuiltinTools();
    const params = registry
      .get('scene_graph_read')!
      .parameters!.parse({ authorPlans: true, timeQuery: query });
    const output = await read(root, params, scope(root, workId), current);
    expect(JSON.parse(output.output)).toMatchObject({
      sourceBasis: source,
      interpretation: 'author-intent',
      answer: {
        status: 'difference',
        domain: calendar.domain,
        mappingBasis: { interpretation: 'author-hypothesis', mapping },
      },
    });
    expect(output.effectEvidence).toBeUndefined();
    const overflow = {
      ...query,
      query: { ...query.query, mappings: [...mappings, { ...mapping, mappingId: 'overflow' }] },
    };
    expect(parseScenePlanTimeQuery(overflow)).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(
      await queryScenePlans(root, overflow, { source: 'agent', assertCurrent: current }),
    ).toMatchObject({ ok: false, code: 'invalid-input', effect: 'none' });
    const refused = await read(
      root,
      { authorPlans: true, timeQuery: overflow },
      scope(root, workId),
      current,
    );
    expect(refused.metadata).toMatchObject({ code: 'invalid-input' });
    expect(refused.output).not.toContain('sourceBasis');
    expect(readFileSync(file)).toEqual(before);
    expect(await basis(root)).toEqual(source);
    expect(loadProject(root)!.scene_graph).toEqual(graph);
    expect(effects.assertNative.mock.calls.length).toBe(starts);
  });
  it('passes the registered agent schema and remote tool parameters into the real handler', async () => {
    const { root, workId } = fixture();
    const host = scope(root, workId);
    registerBuiltinTools();
    const tool = registry.get('scene_graph_read')!;
    const params = tool.parameters!.parse({ authorPlans: true, timeQuery: question(workId) });
    let calls = 0;
    setExecuteToolFn(async (id, received, context) => {
      calls++;
      expect(id).toBe('scene_graph_read');
      expect(received).toEqual(params);
      expect(context.readContext).toEqual(host);
      return sceneGraphReadHandler({
        params: received as Record<string, unknown>,
        ...context,
        validateReadContext: current,
      });
    });
    try {
      const response = await tool.execute(params, {
        projectPath: root,
        sessionId: 'session',
        abort: new AbortController().signal,
        readContext: host,
      });
      expect(calls).toBe(1);
      expect(JSON.parse(response.output)).toMatchObject({ answer: { status: 'resolved' } });
    } finally {
      setExecuteToolFn(undefined);
    }
  });
});
