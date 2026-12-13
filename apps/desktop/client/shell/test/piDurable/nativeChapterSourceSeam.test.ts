import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(() => {
  const fixtureFs = process.getBuiltinModule('node:fs');
  const fixturePath = process.getBuiltinModule('node:path');
  const temp = process.env.TEMP ?? process.env.TMP;
  if (!temp || !fixturePath.isAbsolute(temp))
    throw new Error('private temp fixture parent unavailable');
  const root =
    process.env.CLOSURE_SOURCE_SEAM_FIXTURE_ROOT ??
    fixtureFs.mkdtempSync(fixturePath.join(temp, 'source-seam-'));
  if (!root || !/^(?:[A-Za-z]:[\\/]|\/)/.test(root))
    throw new Error('private source seam fixture root must be declared');
  return root;
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => TEST_HOME };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({ app: { getPath: () => TEST_HOME, isPackaged: false } }));

import { closeDb } from '../../main/db/index';
import {
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  nativeChapterCandidateMutation,
  nativeChapterCreativeMutations,
  nativeChapterSourceMutationReceiptSchema,
  observeNativeChapterCreativeSource,
  type NativeChapterSourceMutation,
} from '../../main/runtime/nativeChapterSourceReceipt';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
beforeAll(() => mkdirSync(TEST_HOME, { recursive: true }));
afterAll(closeDb);

const baseDoc = (): Record<string, unknown> => ({ meta: { version: 1, theme: 'theme' } });

describe('task3 direct-write seam: extended source tool ids and frozen builders', () => {
  it('extends NATIVE_CHAPTER_SOURCE_TOOL_IDS with the existing direct-write ids and current formal adapters', () => {
    expect(NATIVE_CHAPTER_SOURCE_TOOL_IDS).toEqual([
      'write_world_events',
      'amend_world_state',
      'chapter_write',
      'story_sync_apply',
      'promise_ledger_update',
      'arc_ledger_update',
      'info_release_map_update',
      'emotion_curve_update',
      'accept_chapter_candidate',
      'rewrite_passage',
      'outline_update',
      'scene_graph_update',
      'genre_contract_update',
      'asset_cards_update',
      'creative_brief_update',
      'creative_preferences_update',
      'growth_curve_update',
      'pacing_curve_update',
      'episode_outlines_update',
      'overview_update',
      'story_decisions_update',
      'setting_md_update',
      'relationship_graph_update',
      'relationship_graph_apply',
      'relationship_graph_undo',
      'relationship_graph_layout',
    ]);
    // author_profile_update remains on its dedicated append/exclusive lane and is deliberately excluded.
    expect(NATIVE_CHAPTER_SOURCE_TOOL_IDS).not.toContain('author_profile_update');
  });

  it('observes outline and scene_graph through their document keys for direct-write adapters', () => {
    const doc = {
      ...baseDoc(),
      outline_v2: { beats: ['a'] },
      scene_graph: { nodes: [] },
      field_metadata: {
        outline: { version: 2, locked: false },
        scene_graph: { version: 5, locked: true },
      },
    };
    expect(observeNativeChapterCreativeSource(doc, 'outline')).toEqual({
      fieldVersion: 2,
      valueSha256: observeNativeChapterCreativeSource(doc, 'outline').valueSha256,
      locked: false,
      present: true,
    });
    expect(observeNativeChapterCreativeSource(doc, 'outline').present).toBe(true);
    expect(observeNativeChapterCreativeSource(doc, 'scene_graph')).toMatchObject({
      fieldVersion: 5,
      locked: true,
      present: true,
    });
    expect(observeNativeChapterCreativeSource(doc, 'creative_brief')).toMatchObject({
      fieldVersion: 0,
      locked: false,
      present: false,
    });
  });

  it('proves an existing-chapter passage rewrite as chapter-source with non-null before fileSha256', () => {
    const project = baseDoc();
    const beforeBytes = Buffer.from('old passage body');
    const afterBytes = Buffer.from('rewritten passage body');
    const mutation = nativeChapterCandidateMutation({
      chapterId: 'chapter-one',
      relativePath: 'chapters/chapter-one.md',
      before: { project, fileBytes: beforeBytes },
      after: { project, fileBytes: afterBytes },
    });
    expect(mutation.targets).toHaveLength(1);
    const target = mutation.targets[0];
    expect(target.kind).toBe('chapter-source');
    if (target.kind !== 'chapter-source') return;
    expect(target.before.fileSha256).toBe(hash(beforeBytes));
    expect(target.before.fileSha256).not.toBeNull();
    expect(target.after.fileSha256).toBe(hash(afterBytes));
    expect(target.after.fileSha256).not.toBe(target.before.fileSha256);
    expect(target.before.chaptersSha256).toBe(target.after.chaptersSha256);
    // New-file variant keeps the null before hash (accept/first-write shape).
    const created = nativeChapterCandidateMutation({
      chapterId: 'chapter-two',
      relativePath: 'chapters/chapter-two.md',
      before: { project, fileBytes: null },
      after: { project, fileBytes: afterBytes },
    });
    const createdTarget = created.targets[0];
    expect(createdTarget.kind).toBe('chapter-source');
    if (createdTarget.kind === 'chapter-source') expect(createdTarget.before.fileSha256).toBeNull();
  });

  it('builds a single-target outline_update mutation and omits unchanged sibling fields', () => {
    const beforeDoc = {
      ...baseDoc(),
      outline_v2: { beats: ['old'] },
      field_metadata: { outline: { version: 3, locked: false } },
    };
    const afterDoc = structuredClone(beforeDoc);
    afterDoc.outline_v2 = { beats: ['new'] };
    (
      afterDoc.field_metadata as Record<string, { version: number; locked: boolean }>
    ).outline.version = 4;
    const mutation = nativeChapterCreativeMutations('outline', beforeDoc, afterDoc);
    expect(mutation.version).toBe(1);
    expect(mutation.targets).toHaveLength(1);
    const target = mutation.targets[0];
    expect(target.kind).toBe('creative-field');
    if (target.kind !== 'creative-field') return;
    expect(target.field).toBe('outline');
    expect(target.before.fieldVersion).toBe(3);
    expect(target.after.fieldVersion).toBe(4);
    expect(target.before.valueSha256).not.toBe(target.after.valueSha256);
    expect(target.after.locked).toBe(false);
  });

  it('builds the dual-field genre_contract_update shape across creative_brief and world_setting', () => {
    const beforeDoc = {
      ...baseDoc(),
      creative_brief: { pitch: 'old' },
      world_setting: { premise: 'old' },
      field_metadata: {
        creative_brief: { version: 1, locked: false },
        world_setting: { version: 1, locked: false },
      },
    };
    const afterDoc = structuredClone(beforeDoc);
    afterDoc.creative_brief = { pitch: 'new' };
    afterDoc.world_setting = { premise: 'new' };
    const meta = afterDoc.field_metadata as Record<string, { version: number; locked: boolean }>;
    meta.creative_brief.version = 2;
    meta.world_setting.version = 2;
    const mutation = nativeChapterCreativeMutations('creative_brief', beforeDoc, afterDoc);
    expect(mutation.targets).toHaveLength(2);
    const fields = mutation.targets
      .filter((target) => target.kind === 'creative-field')
      .map((target) => (target as { field: string }).field)
      .sort();
    expect(fields).toEqual(['creative_brief', 'world_setting']);
    for (const target of mutation.targets) {
      if (target.kind !== 'creative-field') continue;
      expect(target.after.fieldVersion).toBe(2);
      expect(target.before.fieldVersion).toBe(1);
    }
  });

  it('refuses a claimed direct write whose primary field version did not advance', () => {
    const beforeDoc = {
      ...baseDoc(),
      outline_v2: { beats: ['old'] },
      field_metadata: { outline: { version: 3, locked: false } },
    };
    const afterDoc = structuredClone(beforeDoc);
    afterDoc.outline_v2 = { beats: ['changed without version bump'] };
    expect(() => nativeChapterCreativeMutations('outline', beforeDoc, afterDoc)).toThrow(
      'native-chapter-source-field-write-unproved',
    );
  });

  it('exports the receipt schema so adapters parse their own mutation receipts against the host read face', () => {
    const mutation: NativeChapterSourceMutation = {
      version: 1,
      targets: [
        {
          kind: 'chapter-source',
          chapterId: 'chapter-one',
          relativePath: 'chapters/chapter-one.md',
          before: {
            fileSha256: hash(Buffer.from('old')),
            chaptersSha256: hash(Buffer.from('chapters')),
            decisionsSha256: hash(Buffer.from('decisions')),
          },
          after: {
            fileSha256: hash(Buffer.from('new')),
            chaptersSha256: hash(Buffer.from('chapters')),
            decisionsSha256: hash(Buffer.from('decisions')),
          },
        },
      ],
    };
    const receipt = {
      kind: 'native-chapter-source-mutation' as const,
      version: 1 as const,
      operation: {
        projectPath: 'C:/works/novel',
        sessionId: 'session-one',
        originalRequestId: 'session-one#1',
      },
      occurrenceKey: 'occurrence-one',
      paramsHash: 'a'.repeat(64),
      manifestRevision: 'frozen',
      mutation,
    };
    for (const toolId of [
      'rewrite_passage',
      'outline_update',
      'scene_graph_update',
      'genre_contract_update',
      'chapter_write',
    ]) {
      expect(
        nativeChapterSourceMutationReceiptSchema.safeParse({ ...receipt, toolId }).success,
      ).toBe(true);
    }
    expect(
      nativeChapterSourceMutationReceiptSchema.safeParse({
        ...receipt,
        toolId: 'author_profile_update',
      }).success,
    ).toBe(false);
    for (const toolId of [
      'asset_cards_update',
      'creative_brief_update',
      'creative_preferences_update',
      'growth_curve_update',
      'pacing_curve_update',
      'episode_outlines_update',
    ]) {
      expect(
        nativeChapterSourceMutationReceiptSchema.safeParse({ ...receipt, toolId }).success,
      ).toBe(true);
    }
  });
});
