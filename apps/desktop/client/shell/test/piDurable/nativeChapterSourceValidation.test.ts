// Consolidated M3b (nativeChapterSourceSeam, nativeChapterSourceValidator,
// nativeChapterSourceWorld): shared node:os + electron mocks.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  PiNativeChapterSourceMutationReceipt,
  PiNativeChapterSourceReceipt,
  WorldPatchInput,
} from '@closure/shared-contracts';
const TEST_HOME = vi.hoisted(() => {
  const fixtureFs = process.getBuiltinModule('node:fs');
  const fixturePath = process.getBuiltinModule('node:path');
  const temp = process.env.TEMP ?? process.env.TMP;
  if (!temp || !fixturePath.isAbsolute(temp))
    throw new Error('private temp fixture parent unavailable');
  const root =
    process.env.CLOSURE_CHAPTER_SOURCE_FIXTURE_ROOT ??
    process.env.CLOSURE_SOURCE_SEAM_FIXTURE_ROOT ??
    fixtureFs.mkdtempSync(fixturePath.join(temp, 'chapter-source-'));
  if (!root || !/^(?:[A-Za-z]:[\\/]|\/)/.test(root))
    throw new Error('private chapter source fixture root must be declared');
  return root;
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => TEST_HOME };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({ app: { getPath: () => TEST_HOME, isPackaged: false } }));

import {
  acceptChapterCandidate,
  createEmptyProjectDocument,
  loadChapterMarkdown,
  loadProject,
  saveProject,
} from '../../main/sync';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  insertWorldSlice,
  readWorldSourceProjection,
  WORLD_SOURCE_BYTE_LIMIT,
} from '../../main/db/worldStateRepository';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertNativeChapterSourceReceiptsCurrent,
  createNativeChapterSourceValidator,
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  nativeChapterCandidateMutation,
  nativeChapterCreativeMutation,
  nativeChapterCreativeMutations,
  nativeChapterSourceMutationReceiptSchema,
  nativeChapterWorldSource,
  observeNativeChapterCreativeSource,
  readNativeChapterProjectDocument,
  readNativeChapterWorldSource,
  type NativeChapterSourceBasis,
  type NativeChapterSourceMutation,
} from '../../main/runtime/nativeChapterSourceReceipt';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
beforeAll(() => mkdirSync(TEST_HOME, { recursive: true }));
afterAll(closeDb);
describe('nativeChapterSourceSeam', () => {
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
        'screenwriting_blueprint_commit',
        'dismiss_stale_fields',
        'deep_inquiry_apply',
        'sync_chapter_state',
      ]);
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
      const created = nativeChapterCandidateMutation({
        chapterId: 'chapter-two',
        relativePath: 'chapters/chapter-two.md',
        before: { project, fileBytes: null },
        after: { project, fileBytes: afterBytes },
      });
      const createdTarget = created.targets[0];
      expect(createdTarget.kind).toBe('chapter-source');
      if (createdTarget.kind === 'chapter-source')
        expect(createdTarget.before.fileSha256).toBeNull();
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
});

describe('nativeChapterSourceValidator', () => {
  function prepare(premise = 'original') {
    const projectPath = mkdtempSync(path.join(TEST_HOME, 'validator-'));
    const project = {
      meta: { version: 1, theme: 'theme' },
      world_setting: { premise },
      field_metadata: { world_setting: { version: 1, locked: false } },
    };
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(project));
    const basis: NativeChapterSourceBasis = {
      version: 1,
      project,
      style: { state: 'absent' },
      world: { state: 'absent' },
      priorChapters: [],
    };
    const operation = { projectPath, sessionId: 'exact-local', originalRequestId: 'exact-local#1' };
    const receipts: PiNativeChapterSourceReceipt[] = [];
    const readReceipts = vi.fn(
      async (input: { expectedSourceRevisions: Readonly<Record<string, string>> }) => {
        expect(input.expectedSourceRevisions.native_chapter_source_basis).toBeDefined();
        expect(input.expectedSourceRevisions.native_chapter_source_basis_sha256).toHaveLength(64);
        return receipts;
      },
    );
    const receipt = (
      mutation: NativeChapterSourceMutation,
      key: string,
    ): PiNativeChapterSourceMutationReceipt => ({
      kind: 'native-chapter-source-mutation',
      version: 1,
      operation,
      occurrenceKey: key,
      toolId: 'story_sync_apply',
      paramsHash: 'a'.repeat(64),
      manifestRevision: 'frozen',
      mutation,
    });
    return { projectPath, project, basis, operation, receipts, readReceipts, receipt };
  }

  describe('main original chapter source validator', () => {
    it('permits unconsumed meta bumps and cold reconstructs out-of-order confirmed own transitions from the original basis', async () => {
      const fixture = prepare();
      const first = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis: fixture.basis,
        readReceipts: fixture.readReceipts,
      });
      await first.validateSource();
      const before = observeNativeChapterCreativeSource(fixture.project, 'world_setting');
      const middle = structuredClone(fixture.project);
      middle.world_setting.premise = 'own-middle';
      middle.field_metadata.world_setting.version++;
      const one = {
        version: 1 as const,
        targets: [nativeChapterCreativeMutation('world_setting', before, middle)],
      };
      const after = structuredClone(middle);
      after.world_setting.premise = 'own-post';
      after.field_metadata.world_setting.version++;
      const two = {
        version: 1 as const,
        targets: [
          nativeChapterCreativeMutation(
            'world_setting',
            observeNativeChapterCreativeSource(middle, 'world_setting'),
            after,
          ),
        ],
      };
      after.meta.version = 99;
      writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(after));
      fixture.receipts.push(fixture.receipt(two, 'second'), fixture.receipt(one, 'first'));
      const cold = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis: fixture.basis,
        readReceipts: fixture.readReceipts,
      });
      expect(cold.sourceRevisions).toEqual(first.sourceRevisions);
      cold.bindOperation(fixture.operation);
      await cold.validateSource();
      expect(fixture.readReceipts).toHaveBeenCalledOnce();
    });

    it('refuses external changes, ambiguous before/post branches, and native original-basis mismatch before successor I/O', async () => {
      const fixture = prepare();
      const guard = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis: fixture.basis,
        readReceipts: fixture.readReceipts,
      });
      guard.bindOperation(fixture.operation);
      const before = observeNativeChapterCreativeSource(fixture.project, 'world_setting');
      const afterA = structuredClone(fixture.project);
      afterA.world_setting.premise = 'own-a';
      afterA.field_metadata.world_setting.version++;
      const afterB = structuredClone(afterA);
      afterB.world_setting.premise = 'own-b';
      fixture.receipts.push(
        fixture.receipt(
          { version: 1, targets: [nativeChapterCreativeMutation('world_setting', before, afterA)] },
          'a',
        ),
        fixture.receipt(
          { version: 1, targets: [nativeChapterCreativeMutation('world_setting', before, afterB)] },
          'b',
        ),
      );
      let successorCalls = 0;
      const successor = async () => {
        await guard.validateSource();
        successorCalls++;
      };
      await expect(successor()).rejects.toThrow('native-chapter-source-transition-ambiguous');
      expect(successorCalls).toBe(0);
      fixture.receipts.splice(0);
      writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(afterA));
      await expect(successor()).rejects.toThrow('native-chapter-source-project-drift');
      fixture.readReceipts.mockRejectedValueOnce(
        new Error('native-original-source-basis-mismatch'),
      );
      await expect(successor()).rejects.toThrow('native-original-source-basis-mismatch');
      expect(successorCalls).toBe(0);
    });

    it('guards style presence and actual consumed chapter bytes without recapturing either', async () => {
      const fixture = prepare();
      mkdirSync(path.join(fixture.projectPath, 'chapters'));
      const body = Buffer.from('original chapter');
      writeFileSync(path.join(fixture.projectPath, 'chapters/prior.md'), body);
      const basis = {
        ...fixture.basis,
        priorChapters: [
          { chapterId: 'prior', relativePath: 'chapters/prior.md', sha256: hash(body) },
        ],
      };
      const guard = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis,
        readReceipts: fixture.readReceipts,
      });
      await guard.validateSource();
      writeFileSync(path.join(fixture.projectPath, 'chapters/prior.md'), 'external change');
      await expect(guard.validateSource()).rejects.toThrow(
        'native-chapter-source-prior-chapter-drift',
      );
      writeFileSync(path.join(fixture.projectPath, 'chapters/prior.md'), body);
      mkdirSync(path.join(fixture.projectPath, 'settings'));
      writeFileSync(path.join(fixture.projectPath, 'settings/style.md'), 'new external style');
      await expect(guard.validateSource()).rejects.toThrow('native-chapter-source-style-drift');
    });

    it('rejects invalid UTF-8 even when replacement decoding would reproduce the original valid YAML value', async () => {
      const fixture = prepare('\uFFFD');
      const guard = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis: fixture.basis,
        readReceipts: fixture.readReceipts,
      });
      await guard.validateSource();
      const bytes = readFileSync(path.join(fixture.projectPath, 'project.yaml'));
      const index = bytes.indexOf(Buffer.from('\uFFFD'));
      expect(index).toBeGreaterThan(0);
      writeFileSync(
        path.join(fixture.projectPath, 'project.yaml'),
        Buffer.concat([bytes.subarray(0, index), Buffer.from([0xff]), bytes.subarray(index + 3)]),
      );
      let successorCalls = 0;
      await expect(
        (async () => {
          await guard.validateSource();
          successorCalls++;
        })(),
      ).rejects.toThrow('native-chapter-source-project-unreadable');
      expect(successorCalls).toBe(0);
    });

    it('captures the real accepted body/novel metadata write inside the existing lock and lawfully advances only its exact receipt', async () => {
      const fixture = prepare();
      const empty = createEmptyProjectDocument('Native candidate');
      saveProject(fixture.projectPath, {
        ...empty,
        novel: {
          chapters: [
            {
              id: 'chapter-one',
              title: 'Old',
              sort_order: 0,
              sections: [
                { id: 'section-one', sort_order: 0, content_file: 'chapters/chapter-one.md' },
              ],
              status: 'generating',
            },
          ],
        },
      });
      const basis = {
        ...fixture.basis,
        project: readNativeChapterProjectDocument(fixture.projectPath),
      };
      const guard = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis,
        readReceipts: fixture.readReceipts,
      });
      await guard.validateSource();
      guard.bindOperation(fixture.operation);
      const transition = await withProjectLock(fixture.projectPath, () =>
        acceptChapterCandidate(
          fixture.projectPath,
          'chapter-one',
          'run-one',
          { content: 'New accepted body.', title: 'Accepted' },
          undefined,
          true,
        ),
      );
      expect(transition).toBeDefined();
      expect(transition!.before.fileBytes).toBeNull();
      const mutation = nativeChapterCandidateMutation(transition!);
      fixture.receipts.push({
        ...fixture.receipt(mutation, 'accept'),
        toolId: 'accept_chapter_candidate',
      });
      await guard.validateSource();
      const body = readFileSync(path.join(fixture.projectPath, 'chapters/chapter-one.md'));
      expect(body.toString('utf8')).toBe('New accepted body.');
      writeFileSync(
        path.join(fixture.projectPath, 'chapters/chapter-one.md'),
        'external late edit',
      );
      await expect(guard.validateSource()).rejects.toThrow(
        'native-chapter-source-prior-chapter-drift',
      );
    });

    it('rechecks source after waiting for the actual writer lock and does not recursively acquire an already-held lock', async () => {
      const fixture = prepare();
      const guard = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis: fixture.basis,
        readReceipts: fixture.readReceipts,
      });
      await withProjectLock(fixture.projectPath, async () => {
        expect(isProjectLockHeld(fixture.projectPath)).toBe(true);
        await guard.validateSource();
      });
      let release: () => void = () => {};
      let entered: () => void = () => {};
      const holding = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocker = withProjectLock(fixture.projectPath, async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      await holding;
      let writes = 0;
      const writer = withProjectLock(fixture.projectPath, async () => {
        await guard.validateSource();
        writes++;
      });
      const changed = structuredClone(fixture.project);
      changed.world_setting.premise = 'external during wait';
      writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(changed));
      release();
      await blocker;
      await expect(writer).rejects.toThrow('native-chapter-source-project-drift');
      expect(writes).toBe(0);
      expect(isProjectLockHeld(fixture.projectPath)).toBe(false);
    });

    it('expires inherited ownership after the awaited lock operation settles', async () => {
      const fixture = prepare();
      let release: () => void = () => {};
      let detached: Promise<boolean> = Promise.resolve(true);
      await withProjectLock(fixture.projectPath, () => {
        expect(isProjectLockHeld(fixture.projectPath)).toBe(true);
        detached = (async () => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return isProjectLockHeld(fixture.projectPath);
        })();
      });
      release();
      expect(await detached).toBe(false);
    });

    it('freezes only a qualified actual dynamic read and refuses changed bytes or unbridged repeated reads', async () => {
      const fixture = prepare();
      mkdirSync(path.join(fixture.projectPath, 'chapters'));
      const bytes = Buffer.from('delivered chapter');
      writeFileSync(path.join(fixture.projectPath, 'chapters/dynamic.md'), bytes);
      const output = 'delivered chapter';
      const observed: PiNativeChapterSourceReceipt = {
        kind: 'native-chapter-source-read',
        version: 1,
        operation: fixture.operation,
        occurrenceKey: 'read',
        toolId: 'chapter_read',
        paramsHash: 'a'.repeat(64),
        manifestRevision: 'frozen',
        read: {
          version: 1,
          chapterId: 'dynamic',
          relativePath: 'chapters/dynamic.md',
          sha256: hash(bytes),
        },
        delivered: { sha256: hash(Buffer.from(output)), bytes: Buffer.byteLength(output) },
      };
      fixture.receipts.push(observed);
      const guard = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis: fixture.basis,
        readReceipts: fixture.readReceipts,
      });
      guard.bindOperation(fixture.operation);
      await guard.validateSource();
      writeFileSync(path.join(fixture.projectPath, 'chapters/dynamic.md'), 'external later');
      await expect(guard.validateSource()).rejects.toThrow(
        'native-chapter-source-prior-chapter-drift',
      );
      fixture.receipts.push({
        ...observed,
        occurrenceKey: 'read-two',
        read: { ...observed.read, sha256: hash(Buffer.from('external later')) },
      });
      await expect(guard.validateSource()).rejects.toThrow(
        'native-chapter-source-read-baseline-ambiguous',
      );
    });

    it('observes the actual raw loader document before normalization and propagates observer failure', () => {
      const fixture = prepare();
      const empty = createEmptyProjectDocument('raw read');
      saveProject(fixture.projectPath, empty);
      const raw = JSON.parse(JSON.stringify(readNativeChapterProjectDocument(fixture.projectPath)));
      const observed = vi.fn();
      expect(loadProject(fixture.projectPath, observed)).not.toBeNull();
      expect(observed).toHaveBeenCalledOnce();
      expect(observed.mock.calls[0][0]).toEqual(raw);
      expect(() =>
        loadProject(fixture.projectPath, () => {
          throw new Error('observer-refused');
        }),
      ).toThrow('observer-refused');
      const absent = vi.fn();
      expect(loadProject(path.join(fixture.projectPath, 'absent'), absent)).toBeNull();
      expect(absent).not.toHaveBeenCalled();
      mkdirSync(path.join(fixture.projectPath, 'chapters'));
      const bytes = Buffer.from('\uFEFFchapter\r\ntext');
      writeFileSync(path.join(fixture.projectPath, 'chapters/read.md'), bytes);
      const body = vi.fn();
      expect(loadChapterMarkdown(fixture.projectPath, 'chapters/read.md', body)).toBe(
        'chapter\ntext',
      );
      expect(body.mock.calls[0][0].bytes).toEqual(bytes);
    });

    it('awaits body progress before metadata I/O and preserves body-only facts on progress failure', async () => {
      const fixture = prepare();
      const empty = createEmptyProjectDocument('hooked candidate');
      saveProject(fixture.projectPath, {
        ...empty,
        novel: {
          chapters: [
            {
              id: 'hooked',
              title: 'Old title',
              sort_order: 0,
              sections: [{ id: 'one', sort_order: 0, content_file: 'chapters/hooked.md' }],
              status: 'generating',
            },
          ],
        },
      });
      const before = readFileSync(path.join(fixture.projectPath, 'project.yaml'));
      let starts = 0;
      const progress: unknown[] = [];
      await expect(
        withProjectLock(fixture.projectPath, () =>
          acceptChapterCandidate(
            fixture.projectPath,
            'hooked',
            'run',
            { content: 'body committed', title: 'New title' },
            undefined,
            true,
            {
              beforeWrite: async () => {
                starts++;
              },
              afterWrite: async (transition) => {
                progress.push(nativeChapterCandidateMutation(transition));
                throw new Error('progress-save-unknown');
              },
            },
          ),
        ),
      ).rejects.toThrow('progress-save-unknown');
      expect(starts).toBe(1);
      expect(progress).toHaveLength(1);
      expect(readFileSync(path.join(fixture.projectPath, 'chapters/hooked.md'), 'utf8')).toBe(
        'body committed',
      );
      expect(readFileSync(path.join(fixture.projectPath, 'project.yaml'))).toEqual(before);
    });

    it('restores original expectations before a chain checkpoint solely from the qualified native projection and refuses source drift', async () => {
      const fixture = prepare();
      const first = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        basis: fixture.basis,
        readReceipts: fixture.readReceipts,
      });
      const originalRevisions = first.sourceRevisions;
      const after = structuredClone(fixture.project);
      after.world_setting.premise = 'Director own result';
      after.field_metadata.world_setting.version++;
      const mutation = {
        version: 1 as const,
        targets: [
          nativeChapterCreativeMutation(
            'world_setting',
            observeNativeChapterCreativeSource(fixture.project, 'world_setting'),
            after,
          ),
        ],
      };
      fixture.receipts.push(fixture.receipt(mutation, 'Director-write'));
      writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(after));
      const reader = vi.fn(async () => originalRevisions);
      const cold = await createNativeChapterSourceValidator({
        projectPath: fixture.projectPath,
        operation: fixture.operation,
        readOriginalSourceRevisions: reader,
        readReceipts: fixture.readReceipts,
      });
      expect(cold.sourceRevisions).toEqual(originalRevisions);
      await cold.validateSource();
      expect(reader).toHaveBeenCalledOnce();
      after.world_setting.premise = 'external after cold open';
      writeFileSync(path.join(fixture.projectPath, 'project.yaml'), JSON.stringify(after));
      let successorCalls = 0;
      await expect(
        (async () => {
          await cold.validateSource();
          successorCalls++;
        })(),
      ).rejects.toThrow('native-chapter-source-project-drift');
      expect(successorCalls).toBe(0);
      await expect(
        createNativeChapterSourceValidator({
          projectPath: fixture.projectPath,
          operation: fixture.operation,
          readOriginalSourceRevisions: async () => ({
            ...originalRevisions,
            native_chapter_source_basis: '{}',
          }),
          readReceipts: fixture.readReceipts,
        }),
      ).rejects.toThrow('native-chapter-source-original-map-damaged');
    });
  });

  it('CR152 final synchronous source replay detects physical drift after ordinary asynchronous qualification', async () => {
    const f = prepare();
    const validator = await createNativeChapterSourceValidator({
      projectPath: f.projectPath,
      basis: f.basis,
      readReceipts: f.readReceipts,
    });
    await validator.validateSource();
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(f.projectPath, validator.sourceRevisions, []),
    ).not.toThrow();
    const changed = structuredClone(f.project);
    changed.world_setting.premise = 'external replacement';
    writeFileSync(path.join(f.projectPath, 'project.yaml'), JSON.stringify(changed));
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(f.projectPath, validator.sourceRevisions, []),
    ).toThrow('native-chapter-source-project-drift');
  });
});

describe('nativeChapterSourceWorld', () => {
  const patch = (value: string): WorldPatchInput => ({
    subjectId: 'character:one',
    path: 'state.location',
    op: 'replace',
    value,
    axis: 'physical',
  });
  const slice = (id: string, storyTime = 1) => ({
    id,
    storyTime,
    title: id,
    episodeId: 'episode-one',
  });
  const subjects = [{ id: 'character:one', type: 'character', name: 'One', firstSeenStoryTime: 1 }];

  describe('native world mutation projections under actual writer transaction', () => {
    beforeAll(() => {
      ensureProject({
        projectId: '00091',
        name: 'native-source-one',
        type: 'novel',
        localFingerprint: path.join(TEST_HOME, 'one'),
      });
      ensureProject({
        projectId: '00092',
        name: 'native-source-two',
        type: 'novel',
        localFingerprint: path.join(TEST_HOME, 'two'),
      });
    });

    it('captures exact canonical remapped subjects and allows own same-slice replacement including zero-patch deletion', () => {
      const baseline = readNativeChapterWorldSource('00091');
      const first = insertWorldSlice(
        '00091',
        slice('source-one:1'),
        [patch('before')],
        subjects,
        'derived',
        true,
      )!;
      expect(nativeChapterWorldSource(first.before)).toEqual(baseline);
      expect(nativeChapterWorldSource(first.after)).toEqual(readNativeChapterWorldSource('00091'));
      expect(first.after.subjects).toContainEqual(
        expect.objectContaining({ id: 'character:one', name: 'One' }),
      );
      const replacement = insertWorldSlice(
        '00091',
        slice('source-one:1'),
        [],
        [{ ...subjects[0], name: 'Renamed' }],
        'derived',
        true,
      )!;
      expect(nativeChapterWorldSource(replacement.before)).toEqual(
        nativeChapterWorldSource(first.after),
      );
      expect(replacement.after.patches).toHaveLength(0);
      expect(replacement.after.subjects[0].name).toBe('Renamed');
      expect(nativeChapterWorldSource(replacement.after)).not.toEqual(
        nativeChapterWorldSource(first.after),
      );
    });

    it('detects external deletion even when the surviving MAX(rowid) does not change', () => {
      insertWorldSlice(
        '00091',
        slice('source-one:2', 2),
        [patch('remove-me'), patch('remain')],
        [],
        'derived',
      );
      const db = getDb();
      const high = () =>
        (
          db
            .prepare('SELECT MAX(rowid) AS high FROM closure_world_patch WHERE project_id = ?')
            .get('00091') as { high: number }
        ).high;
      const oldHigh = high();
      const ownPost = readNativeChapterWorldSource('00091');
      db.prepare('DELETE FROM closure_world_patch WHERE project_id = ? AND rowid < ?').run(
        '00091',
        oldHigh,
      );
      expect(high()).toBe(oldHigh);
      expect(readNativeChapterWorldSource('00091')).not.toEqual(ownPost);
    });

    it('rolls back an oversized post projection instead of committing an effect without a source receipt', () => {
      const before = readNativeChapterWorldSource('00091');
      expect(() =>
        insertWorldSlice(
          '00091',
          slice('source-one:overflow'),
          [{ ...patch('too-large'), summary: 'x'.repeat(WORLD_SOURCE_BYTE_LIMIT + 1) }],
          [],
          'derived',
          true,
        ),
      ).toThrow('native-chapter-source-world-byte-window-exhausted');
      expect(readNativeChapterWorldSource('00091')).toEqual(before);
    });

    it('isolates cross-project slice ids under composite key and refuses unreadable orphan projections', () => {
      const projectOneBefore = readNativeChapterWorldSource('00091');
      expect(() =>
        insertWorldSlice('00092', slice('source-one:1'), [], [], 'derived', true),
      ).not.toThrow();
      expect(readNativeChapterWorldSource('00091')).toEqual(projectOneBefore);
      const db = getDb();
      insertWorldSlice('00092', slice('source-two:1'), [], subjects, 'derived');
      db.pragma('foreign_keys = OFF');
      try {
        db.prepare('UPDATE closure_world_patch SET project_id = ? WHERE project_id = ?').run(
          '00092',
          '00091',
        );
      } finally {
        db.pragma('foreign_keys = ON');
      }
      expect(() => readWorldSourceProjection('00092')).toThrow(
        'native-chapter-source-world-projection-damaged',
      );
    });
  });
});
