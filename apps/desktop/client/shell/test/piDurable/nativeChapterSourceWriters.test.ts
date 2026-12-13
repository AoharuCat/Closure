import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ doc: {} as Record<string, unknown>, throwAfterWrite: false }));
vi.mock('../../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/runtime/nativeChapterSourceReceipt')>()),
  readNativeChapterProjectDocument: () => structuredClone(state.doc),
  readNativeChapterProjectDocumentWithSha: () => {
    const serialized = JSON.stringify(state.doc);
    const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
    return {
      doc: structuredClone(state.doc),
      sha256,
      source: {
        sha256,
        fingerprint: {
          dev: '1',
          ino: '1',
          size: String(Buffer.byteLength(serialized, 'utf8')),
          mtimeNs: '1',
          ctimeNs: '1',
        },
      },
    };
  },
}));
vi.mock('../../main/sync', () => ({
  loadProject: vi.fn(() => structuredClone(state.doc)),
  onFieldEdited: vi.fn((_project: string, field: string, data: unknown) => {
    state.doc[field === 'outline' ? 'outline_v2' : field] = structuredClone(data);
    const metadata = state.doc.field_metadata as Record<
      string,
      { version: number; locked: boolean }
    >;
    metadata[field] = { version: (metadata[field]?.version ?? 0) + 1, locked: false };
    if (state.throwAfterWrite) throw new Error('saved-then-receipt-failed');
    return {
      syncEvent: { fromVersion: metadata[field].version - 1, toVersion: metadata[field].version },
      staleFields: [],
      quarantined: false,
    };
  }),
}));
import { loadProject, onFieldEdited } from '../../main/sync';
import { storySyncApplyHandler } from '../../main/ipc/toolHandlers/storySyncHandlers';
import { promiseLedgerUpdateHandler } from '../../main/ipc/toolHandlers/promiseLedgerHandlers';
import { arcLedgerUpdateHandler } from '../../main/ipc/toolHandlers/arcLedgerHandlers';
import { infoReleaseMapUpdateHandler } from '../../main/ipc/toolHandlers/infoReleaseHandlers';
import { emotionCurveUpdateHandler } from '../../main/ipc/toolHandlers/emotionCurveHandlers';
import {
  observeNativeChapterCreativeSource,
  nativeChapterSourceMutationSchema,
} from '../../main/runtime/nativeChapterSourceReceipt';

const ctx = (params: Record<string, unknown>) => ({
  params,
  projectDir: '/private/project',
  sessionId: 'chain',
  abort: new AbortController().signal,
});
beforeEach(() => {
  vi.clearAllMocks();
  state.throwAfterWrite = false;
  state.doc = {
    meta: { version: 1 },
    world_setting: { premise: 'original' },
    asset_cards: [],
    field_metadata: {
      world_setting: { version: 3, locked: false },
      asset_cards: { version: 5, locked: false },
      promise_registry: { version: 0, locked: false },
      arc_registry: { version: 0, locked: false },
    },
  };
});

describe('writer-captured native chapter source transitions', () => {
  it('storySync captures canonical fresh before/post, including only successful fields in a locked partial batch', async () => {
    const metadata = state.doc.field_metadata as Record<
      string,
      { version: number; locked: boolean }
    >;
    metadata.asset_cards.locked = true;
    const before = observeNativeChapterCreativeSource(state.doc, 'world_setting');
    const result = await storySyncApplyHandler(
      ctx({
        runId: 'run',
        autoApply: true,
        patches: [
          {
            field: 'world_setting',
            action: 'merge',
            data: { premise: 'changed' },
            fieldVersion: 3,
            generatedBy: 'story-sync-agent',
          },
          {
            field: 'asset_cards',
            action: 'merge',
            data: { id: 'character-one', type: 'character', name: 'One', summary: 'One' },
            fieldVersion: 5,
            generatedBy: 'story-sync-agent',
          },
        ],
      }),
    );
    const mutation = nativeChapterSourceMutationSchema.parse(
      result.metadata?.nativeChapterSourceMutation,
    );
    expect(mutation.targets.filter((t) => t.kind === 'creative-field')).toEqual([
      {
        kind: 'creative-field',
        field: 'world_setting',
        before,
        after: observeNativeChapterCreativeSource(state.doc, 'world_setting'),
      },
    ]);
    expect(mutation.targets).toContainEqual(expect.objectContaining({ kind: 'project-document' }));
    expect(result.metadata?.appliedFields).toEqual(['world_setting']);
    expect(result.metadata?.nativeChapterSourceMutationUncertain).toBeUndefined();
    expect(onFieldEdited).toHaveBeenCalledOnce();
    expect(loadProject).toHaveBeenCalled();
    expect(state.doc.asset_cards as unknown[]).toHaveLength(0);
  });

  it('Promise and arc auto-apply capture distinct actual field observations while leaving other baselines unchanged', async () => {
    const untouched = observeNativeChapterCreativeSource(state.doc, 'world_setting');
    const promiseBefore = observeNativeChapterCreativeSource(state.doc, 'promise_registry');
    const promise = await promiseLedgerUpdateHandler(
      ctx({
        autoApply: true,
        actions: [
          {
            type: 'add_promise',
            promise: {
              id: 'promise-one',
              title: 'Promise',
              summary: 'Promise summary',
              category: 'setup_payoff',
            },
          },
        ],
      }),
    );
    const promiseMutation = nativeChapterSourceMutationSchema.parse(
      promise.metadata?.nativeChapterSourceMutation,
    );
    expect(promiseMutation.targets.filter((t) => t.kind === 'creative-field')).toEqual([
      {
        kind: 'creative-field',
        field: 'promise_registry',
        before: promiseBefore,
        after: observeNativeChapterCreativeSource(state.doc, 'promise_registry'),
      },
    ]);
    expect(promiseMutation.targets).toContainEqual(
      expect.objectContaining({ kind: 'project-document' }),
    );
    const arcBefore = observeNativeChapterCreativeSource(state.doc, 'arc_registry');
    const arc = await arcLedgerUpdateHandler(
      ctx({
        autoApply: true,
        actions: [
          {
            type: 'add_beat',
            beat: {
              episodeId: 'episode-one',
              episodeIndex: 1,
              arcRef: 'phase-one',
              arcKind: 'volume',
              action: 'advance',
            },
          },
        ],
      }),
    );
    const arcMutation = nativeChapterSourceMutationSchema.parse(
      arc.metadata?.nativeChapterSourceMutation,
    );
    expect(arcMutation.targets.filter((t) => t.kind === 'creative-field')).toEqual([
      {
        kind: 'creative-field',
        field: 'arc_registry',
        before: arcBefore,
        after: observeNativeChapterCreativeSource(state.doc, 'arc_registry'),
      },
    ]);
    expect(arcMutation.targets).toContainEqual(
      expect.objectContaining({ kind: 'project-document' }),
    );
    expect(observeNativeChapterCreativeSource(state.doc, 'world_setting')).toEqual(untouched);
  });

  it('keeps a save-then-error uncertain and supplies no grant-bearing mutation receipt', async () => {
    state.throwAfterWrite = true;
    const result = await promiseLedgerUpdateHandler(
      ctx({
        autoApply: true,
        actions: [
          {
            type: 'add_promise',
            promise: {
              id: 'promise-one',
              title: 'Promise',
              summary: 'Promise summary',
              category: 'setup_payoff',
            },
          },
        ],
      }),
    );
    expect(state.doc.promise_registry).toBeDefined();
    expect(result.metadata).toMatchObject({
      ok: false,
      nativeChapterSourceMutationUncertain: true,
    });
    expect(result.metadata?.nativeChapterSourceMutation).toBeUndefined();
    expect(result.effectEvidence).toBeUndefined();
    expect(result.output).toContain('无法确认');
  });

  it('captures the actual Director information and emotion field writes before its successor', async () => {
    const info = await infoReleaseMapUpdateHandler(
      ctx({
        autoApply: true,
        actions: [
          {
            op: 'add_entry',
            entry: {
              id: 'release-one',
              sceneRef: 'scene-one',
              episodeId: 'episode-one',
              reveal: ['fact'],
              withhold: [],
            },
          },
        ],
      }),
    );
    expect(
      nativeChapterSourceMutationSchema.parse(info.metadata?.nativeChapterSourceMutation).targets,
    ).toContainEqual(
      expect.objectContaining({
        kind: 'creative-field',
        field: 'info_release_map',
        before: expect.objectContaining({ present: false }),
        after: expect.objectContaining({ fieldVersion: 1, present: true }),
      }),
    );
    const emotion = await emotionCurveUpdateHandler(
      ctx({
        autoApply: true,
        actions: [
          {
            op: 'add_point',
            point: {
              refId: 'scene-one',
              sceneMood: '紧张',
              characterEmotion: '担忧',
              readerEmotionTarget: '悬念',
            },
          },
        ],
      }),
    );
    expect(
      nativeChapterSourceMutationSchema.parse(emotion.metadata?.nativeChapterSourceMutation)
        .targets,
    ).toContainEqual(
      expect.objectContaining({
        kind: 'creative-field',
        field: 'emotion_curve',
        before: expect.objectContaining({ present: false }),
        after: expect.objectContaining({ fieldVersion: 1, present: true }),
      }),
    );
  });

  it('suggest-only effects produce no source advancement evidence', async () => {
    const before = structuredClone(state.doc);
    const result = await storySyncApplyHandler(
      ctx({
        runId: 'run',
        patches: [
          {
            field: 'world_setting',
            action: 'merge',
            data: { premise: 'proposed' },
            fieldVersion: 3,
            generatedBy: 'story-sync-agent',
          },
        ],
      }),
    );
    expect(result.metadata?.nativeChapterSourceMutation).toBeUndefined();
    expect(onFieldEdited).not.toHaveBeenCalled();
    expect(state.doc).toEqual(before);
  });
});
