import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as realSync from '../main/sync';

const mockState = vi.hoisted(() => ({
  native: null as null | {
    occurrenceKey: string;
    assertCurrent: ReturnType<typeof vi.fn>;
    markEffectStarted: ReturnType<typeof vi.fn>;
    recordSourceMutation: ReturnType<typeof vi.fn>;
  },
  projectId: '00099' as string | null,
  admissibilityError: null as Error | null,
  insertWorldSlice: vi.fn(),
  publishWorldGeneration: vi.fn(),
  chapterText: '# 第1章\n测试正文',
  chapterId: 'ch-001',
}));

vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...actual,
    assertNativeChapterSourceCurrent: vi.fn(async () => mockState.native),
  };
});

vi.mock('@closure/storage-engine/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/storage-engine/db')>()),
  getDb: vi.fn(),
  isDbOpen: () => true,
}));

vi.mock('@closure/storage-engine/db/projectRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/storage-engine/db/projectRepository')>()),
  getProject: vi.fn(() => (mockState.projectId ? { projectId: mockState.projectId } : null)),
}));

vi.mock('../main/db/worldStateRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/worldStateRepository')>()),
  resolveWorldSubjectIdentity: vi.fn((_pid: string, subjects: unknown[], patches: unknown[]) => ({
    subjects,
    patches,
    remaps: [],
    reusedCount: 0,
  })),
  assertWorldSliceAdmissibleForEpisode: vi.fn(() => {
    if (mockState.admissibilityError) throw mockState.admissibilityError;
  }),
  insertWorldSlice: (...args: unknown[]) => mockState.insertWorldSlice(...args),
  publishWorldGeneration: (...args: unknown[]) => mockState.publishWorldGeneration(...args),
  listChapterSummaries: () => [],
}));

vi.mock('../main/fs/sourceObserver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/fs/sourceObserver')>()),
  observeDependencyRefs: vi.fn(() => [
    {
      work: { namespace: 'project', workId: 'w-preflight', registryId: '00099' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'file-sha',
      revision: 'a'.repeat(64),
      locator: { kind: 'project-document', key: 'project.yaml' },
    },
  ]),
  validateExpectedSources: vi.fn(async () => []),
}));

vi.mock('../main/db/chapterChunkIndexer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/chapterChunkIndexer')>()),
  resolveChapterIdForEpisodeInProject: vi.fn(() => mockState.chapterId),
  readChapterSource: vi.fn((_dir: string, _chId: string, observeRaw?: (b: Buffer) => void) => {
    observeRaw?.(Buffer.from(mockState.chapterText, 'utf8'));
    return mockState.chapterText;
  }),
}));

import {
  commitPreparedMultiFieldEdits,
  preflightAndApplyFieldPatches,
} from '../main/ipc/toolHandlers/nativeCreativeFieldApply';
import { arcLedgerUpdateHandler } from '../main/ipc/toolHandlers/arcLedgerHandlers';
import { genreContractUpdateHandler } from '../main/ipc/toolHandlers/genreContractHandlers';
import { storySyncApplyHandler } from '../main/ipc/toolHandlers/storySyncHandlers';
import { writeWorldEventsHandler } from '../main/ipc/toolHandlers/worldStateHandlers';
import { evaluateProjectPreWriteReadiness } from '../main/ipc/closureChainIpc';
import * as worldTablesRepo from '@closure/storage-engine/db/worldCustomTablesRepository';

const TEST_DIR = path.resolve(__dirname, '.tmp-prewrite-preflight-guards');
function makeNativeStub() {
  const stub = {
    occurrenceKey: 'occ-preflight-1',
    assertCurrent: vi.fn(async () => undefined),
    markEffectStarted: vi.fn(),
    recordSourceMutation: vi.fn(async () => undefined),
  };
  mockState.native = stub;
  return stub;
}

function seedProject(
  mutator?: (doc: ReturnType<typeof realSync.createEmptyProjectDocument>) => void,
) {
  mkdirSync(TEST_DIR, { recursive: true });
  const doc = realSync.createEmptyProjectDocument('Preflight Guard Test');
  mutator?.(doc);
  realSync.saveProject(TEST_DIR, doc);
  return path.join(TEST_DIR, 'project.yaml');
}

describe('pre-write preflight guards (prevent false unknown write-effect lockouts)', () => {
  afterEach(() => {
    mockState.native = null;
    mockState.admissibilityError = null;
    mockState.insertWorldSlice.mockReset();
    mockState.publishWorldGeneration.mockReset();
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('worldStateHandlers rejects inadmissible derived slice BEFORE markEffectStarted() and settles failed-no-effect', async () => {
    const native = makeNativeStub();
    mockState.admissibilityError = new Error('slice-episode-inadmissible:ep-1');

    const res = await writeWorldEventsHandler({
      projectDir: TEST_DIR,
      sessionId: 's1',
      abort: new AbortController().signal,
      params: {
        slice: { id: 'slice-ep1-1', episodeId: 'ep-1', storyTime: 10, title: 'T' },
        subjects: [],
        patches: [],
      },
    });

    expect(native.markEffectStarted).not.toHaveBeenCalled();
    expect(mockState.insertWorldSlice).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'write_failed',
      error: 'slice-episode-inadmissible:ep-1',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
  });

  it('publishWorldGenerationHandler rejects inadmissible slice BEFORE markEffectStarted() and settles failed-no-effect', async () => {
    const native = makeNativeStub();
    mockState.admissibilityError = new Error('foreign-episode-slice:slice-ep2');
    const draftSha256 = createHash('sha256').update(mockState.chapterText, 'utf8').digest('hex');

    const res = await writeWorldEventsHandler({
      projectDir: TEST_DIR,
      sessionId: 's1',
      abort: new AbortController().signal,
      params: {
        generation: {
          episodeId: 'ep-1',
          axisOutcomes: Object.fromEntries(
            (['physical', 'cognitive', 'emotional', 'relational', 'factional'] as const).map(
              (axis) => [axis, { outcome: 'succeeded', patchCount: 0, subjectCount: 0 }],
            ),
          ),
          basis: { draftSha256, sourceRefs: [] },
        },
        writes: [
          {
            slice: { id: 'slice-ep2', episodeId: 'ep-1', storyTime: 10, title: 'T' },
            subjects: [],
            patches: [],
          },
        ],
      },
    });

    expect(native.markEffectStarted).not.toHaveBeenCalled();
    expect(mockState.publishWorldGeneration).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'write_failed',
      error: 'foreign-episode-slice:slice-ep2',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
  });

  it('onFieldEdited handler (arcLedgerUpdateHandler autoApply) rejects locked field BEFORE markEffectStarted()', async () => {
    const yamlPath = seedProject((doc) => {
      doc.field_metadata = {
        ...doc.field_metadata,
        arc_registry: {
          version: 1,
          source: 'user',
          locked: true,
          dependsOn: [],
          stale: false,
        },
      };
    });
    const beforeBytes = readFileSync(yamlPath, 'utf8');
    const native = makeNativeStub();

    const res = await arcLedgerUpdateHandler({
      projectDir: TEST_DIR,
      sessionId: 's1',
      abort: new AbortController().signal,
      params: {
        autoApply: true,
        actions: [
          {
            type: 'add_beat',
            beat: {
              episodeId: 'ep-10',
              episodeIndex: 10,
              arcRef: 'phase-1',
              arcKind: 'volume',
              action: 'advance',
              note: '主角发现异常线索',
            },
          },
        ],
      },
    });

    expect(native.markEffectStarted).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      ok: false,
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);
  });

  it('storySyncApplyHandler settles failed-no-effect when every envelope is rejected during preflight (0 landed)', async () => {
    const yamlPath = seedProject((doc) => {
      doc.asset_cards = [
        {
          id: 'c1',
          type: 'character',
          name: '测试角色',
          summary: '原始摘要',
          locked: true,
          lockScope: 'full_card',
          tags: [],
          relationships: [],
          sourceRefs: [],
          status: 'active',
        },
      ];
      doc.field_metadata = {
        ...doc.field_metadata,
        world_setting: {
          version: 1,
          source: 'user',
          locked: true,
          dependsOn: [],
          stale: false,
        },
      };
    });
    const beforeBytes = readFileSync(yamlPath, 'utf8');
    const native = makeNativeStub();

    const res = await storySyncApplyHandler({
      projectDir: TEST_DIR,
      sessionId: 's1',
      abort: new AbortController().signal,
      params: {
        runId: 'run-preflight-reject',
        autoApply: true,
        patches: [
          {
            field: 'world_setting',
            action: 'merge',
            data: { premise: '新设定' },
            fieldVersion: 2,
            generatedBy: 'story-sync-agent',
          },
        ],
      },
    });

    expect(native.markEffectStarted).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      applied: false,
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);
  });

  it('genreContractUpdateHandler settles failed-no-effect on locked field and preserves uncertain without applied:false on post-start failure', async () => {
    const yamlPath = seedProject((doc) => {
      doc.field_metadata = {
        ...doc.field_metadata,
        world_setting: {
          version: 1,
          source: 'user',
          locked: true,
          dependsOn: [],
          stale: false,
        },
      };
    });
    const beforeBytes = readFileSync(yamlPath, 'utf8');
    const native = makeNativeStub();

    const lockedRes = await genreContractUpdateHandler({
      projectDir: TEST_DIR,
      sessionId: 's1',
      abort: new AbortController().signal,
      params: { autoApply: true, world_constitution: ['规则1'] },
    });
    expect(native.markEffectStarted).not.toHaveBeenCalled();
    expect(lockedRes.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'field-locked:world_setting',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);

    // Post-start failure (recordSourceMutation throws after commit) keeps uncertain without applied:false
    seedProject();
    const postStartNative = makeNativeStub();
    postStartNative.recordSourceMutation.mockRejectedValueOnce(new Error('receipt-write-failed'));
    const postRes = await genreContractUpdateHandler({
      projectDir: TEST_DIR,
      sessionId: 's1',
      abort: new AbortController().signal,
      params: { autoApply: true, genre_tags: ['悬疑'] },
    });
    expect(postStartNative.markEffectStarted).toHaveBeenCalledTimes(1);
    expect(postRes.metadata).toMatchObject({
      ok: false,
      reason: 'receipt-write-failed',
      nativeChapterSourceMutationUncertain: true,
    });
    expect(postRes.metadata).not.toHaveProperty('applied', false);
  });

  it('commitPreparedMultiFieldEdits rejects before markEffectStarted() when second field fails preflight (zero write to first field)', () => {
    const yamlPath = seedProject((doc) => {
      doc.field_metadata = {
        ...doc.field_metadata,
        world_setting: {
          version: 1,
          source: 'user',
          locked: true,
          dependsOn: [],
          stale: false,
        },
      };
    });
    const beforeBytes = readFileSync(yamlPath, 'utf8');
    const markStarted = vi.fn();

    expect(() =>
      commitPreparedMultiFieldEdits(
        realSync,
        TEST_DIR,
        [
          {
            field: 'creative_brief',
            data: { rawRequirement: 'updated', genre_tags: ['悬疑'] },
            options: { source: 'agent', reason: 'test-1' },
          },
          {
            field: 'world_setting',
            data: { world_constitution: ['禁止时间旅行'] },
            options: { source: 'agent', reason: 'test-2' },
          },
        ],
        markStarted,
      ),
    ).toThrow(/locked/i);

    expect(markStarted).not.toHaveBeenCalled();
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);
  });

  it('preflightAndApplyFieldPatches rejects domain violation, locked skip, and scene-plan mutation BEFORE markEffectStarted(), while ignoring non-FIELD_TO_KEY fields', () => {
    const yamlPath = seedProject((doc) => {
      doc.asset_cards = [
        {
          id: 'c1',
          type: 'character',
          name: '测试角色',
          summary: '原始摘要',
          legacyFields: [{ path: '/immutable', value: 'keep' }],
          tags: [],
          relationships: [],
          sourceRefs: [],
          status: 'active',
        },
      ];
      doc.scene_graph = {
        narrativeTime: {
          workId: doc.meta.id,
          revision: 'rev-1',
          calendars: [],
          anchors: [],
          plans: [],
        },
        nodes: [
          {
            id: 'sc-1',
            title: '第一场',
            episodeId: 'ep-1',
            storyTime: 10,
            presentationOrder: { chapter: 1, pos: 0 },
            role: 'normal',
            lineTags: [],
          } as any,
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      };
      doc.field_metadata = {
        ...doc.field_metadata,
        emotion_curve: {
          version: 1,
          source: 'user',
          locked: true,
          dependsOn: [],
          stale: false,
        },
      };
    });
    const beforeBytes = readFileSync(yamlPath, 'utf8');
    const markStarted = vi.fn();

    // 1) Domain readonly violation (`legacyFields` tampered)
    expect(() =>
      preflightAndApplyFieldPatches(
        realSync,
        TEST_DIR,
        {
          runId: 'test-domain',
          createdAt: new Date().toISOString(),
          patches: [
            {
              field: 'asset_cards',
              action: 'set',
              data: [
                {
                  id: 'c1',
                  type: 'character',
                  name: '测试角色',
                  summary: '篡改',
                  legacyFields: [{ path: '/immutable', value: 'tampered' }],
                  tags: [],
                  relationships: [],
                  sourceRefs: [],
                  status: 'active',
                },
              ],
              fieldVersion: 2,
              generatedBy: 'test',
            },
          ],
        },
        markStarted,
      ),
    ).toThrow(/project-edit\/card-legacyFields-readonly/);
    expect(markStarted).not.toHaveBeenCalled();

    // 2) Locked field with failOnSkipped
    expect(() =>
      preflightAndApplyFieldPatches(
        realSync,
        TEST_DIR,
        {
          runId: 'test-locked',
          createdAt: new Date().toISOString(),
          patches: [
            {
              field: 'emotion_curve',
              action: 'set',
              data: { points: [], version: 1, updatedBy: 'agent' },
              fieldVersion: 2,
              generatedBy: 'test',
            },
          ],
        },
        markStarted,
        {
          failOnSkipped: (skipped) => new Error(`skipped:${skipped.map((s) => s.field).join(',')}`),
        },
      ),
    ).toThrow('skipped:emotion_curve');
    expect(markStarted).not.toHaveBeenCalled();

    // 3) Scene-graph plan state mutation violates assertScenePlanStateUnchanged
    const workId = realSync.loadProject(TEST_DIR)!.meta.id;
    expect(() =>
      preflightAndApplyFieldPatches(
        realSync,
        TEST_DIR,
        {
          runId: 'test-scene-plan',
          createdAt: new Date().toISOString(),
          patches: [
            {
              field: 'scene_graph',
              action: 'set',
              data: {
                narrativeTime: {
                  workId,
                  revision: 'rev-2',
                  calendars: [],
                  anchors: [],
                  plans: [],
                },
                nodes: [
                  {
                    id: 'sc-1',
                    title: '第一场',
                    episodeId: 'ep-1',
                    storyTime: 10,
                    presentationOrder: { chapter: 1, pos: 0 },
                    role: 'normal',
                    lineTags: [],
                  },
                ],
                edges: [],
                lines: [],
                version: 2,
                updatedBy: 'agent',
              },
              fieldVersion: 2,
              generatedBy: 'test',
            },
          ],
        },
        markStarted,
      ),
    ).toThrow(/scene-graph-protected-state/);
    expect(markStarted).not.toHaveBeenCalled();
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);

    // 4) Non-FIELD_TO_KEY field is skipped cleanly (no false rejection)
    const okResult = preflightAndApplyFieldPatches(
      realSync,
      TEST_DIR,
      {
        runId: 'test-unknown-key',
        createdAt: new Date().toISOString(),
        patches: [
          {
            field: 'unmapped_non_field_key' as any,
            action: 'set',
            data: { anything: true },
            fieldVersion: 1,
            generatedBy: 'test',
          },
        ],
      },
      markStarted,
    );
    expect(markStarted).toHaveBeenCalledTimes(1);
    expect(okResult.skipped).toEqual([]);
  });
  it('evaluateProjectPreWriteReadiness scopes custom world tables by chapter track', async () => {
    const cfg = `${TEST_DIR}/settings`;
    const body =
      '{"asset_cards":[{"id":"gf-1","type":"golden_finger","name":"面板","status":"active"}],"episode_outlines":[{"id":"ep-pub","index":0,"title":"p","core_event":"e","status":"planned"},{"id":"ep-adult","index":1,"title":"a","core_event":"e","status":"planned"}],"novel":{"chapters":[{"id":"ch-pub","title":"p","sort_order":0,"episodeRefs":["ep-pub"]},{"id":"ch-adult","title":"a","sort_order":1,"episodeRefs":["ep-adult"]}]}}';
    seedProject((doc) => Object.assign(doc, JSON.parse(body)));
    mkdirSync(cfg, { recursive: true });
    writeFileSync(`${cfg}/writing-rules.json`, '{"bookDistributionProfile":"dual_track_hybrid"}');
    writeFileSync(
      `${cfg}/chapter-rule-overrides.json`,
      '{"ch-adult":{"distributionMode":"internal_unlocked"},"ch-pub":{"distributionMode":"public_safe"}}',
    );
    const t = JSON.parse(
      '{"tableId":"t1","def":{"tableId":"t1","name":"P","mode":"singleton_kv","columns":[{"id":"c","label":"C","type":"number"}]},"rowCount":1,"deltaCount":0,"updatedAt":"","latestStoryTime":null}',
    );
    const spy = vi
      .spyOn(worldTablesRepo, 'listCustomWorldTables')
      .mockImplementation((_, o) => (o?.allowAdult ? [t] : []));
    const run = (episodeId: string, chapterId: string) =>
      evaluateProjectPreWriteReadiness(TEST_DIR, {
        episodeId,
        chapterId,
        usesSystemPanel: true,
      }).then((r) => r.checks.find((c) => c.checkId === 'world.system_panel_ready')?.passed);
    expect([
      await run('ep-adult', 'ch-adult'),
      await run('ep-pub', 'ch-pub'),
      spy.mock.calls.map((c) => c[1]?.allowAdult),
    ]).toEqual([true, false, [true, false]]);
    spy.mockRestore();
  });
});
