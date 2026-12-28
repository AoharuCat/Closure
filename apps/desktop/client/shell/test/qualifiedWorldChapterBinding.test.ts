import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-qw-binding',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));

import {
  buildNativeReadContext,
  stripChapterFrontmatter,
  type WorldGenerationAxisOutcomes,
} from '@closure/shared-contracts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { readQualifiedWorld } from '../main/db/qualifiedWorldRead';
import { qualifyDerived } from '../main/fs/sourceObserver';
import {
  queryCognitionGraphHandler,
  writeWorldEventsHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

let sqliteUsable = true;
try {
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const SUCCEEDED_AXES: WorldGenerationAxisOutcomes = {
  physical: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
  cognitive: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
  emotional: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
  relational: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
  factional: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
};

describe.skipIf(!sqliteUsable)(
  'Qualified world read chapter-scoped project.yaml binding witness',
  () => {
    const projectDir = path.join(TEST_HOME, 'book');
    let projectId = '';
    let workId = '';

    beforeAll(() => {
      rmSync(TEST_HOME, { recursive: true, force: true });
      mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      allowPath(projectDir);
      const doc = createEmptyProjectDocument('Binding Book', 'novel');
      workId = doc.meta.id;
      saveProject(projectDir, doc);
      ensureProject({
        name: 'Binding Book',
        type: 'novel',
        localFingerprint: path.resolve(projectDir),
        path: path.resolve(projectDir),
      });
      projectId = getProject(path.resolve(projectDir))!.projectId;
      getDb();
    });

    afterAll(() => {
      closeDb();
      revokePath(projectDir);
      rmSync(TEST_HOME, { recursive: true, force: true });
    });

    beforeEach(() => {
      for (const table of [
        'closure_world_patch',
        'closure_world_slice',
        'closure_world_subject',
        'closure_world_checkpoint',
        'closure_world_generation',
        'closure_source_observation',
      ]) {
        getDb().exec(`DELETE FROM ${table}`);
      }
      rmSync(path.join(projectDir, 'chapters'), { recursive: true, force: true });
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    });

    function buildHost(
      doc: NonNullable<ReturnType<typeof loadProject>>,
      targetEpisodeId: string,
      pov: 'author' | 'reader' = 'author',
    ): ToolHandlerContext {
      const built = buildNativeReadContext({
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov,
          storyTime: 100,
        },
        projectPath: projectDir,
        sessionId: 'sess-ch02',
        workId: doc.meta.id,
        originalRequestId: 'req-ch02',
        targetEpisodeId,
        episodeOutlines: (doc.episode_outlines ?? []).map((e) => ({ id: e.id, index: e.index })),
        novelChapters: (doc.novel?.chapters ?? []).map((c) => ({
          id: c.id,
          sort_order: c.sort_order,
        })),
        characterCardIds: [],
        storyTimeEndByEpisode: [],
        provenance: { source: 'manual-chapter', manualActionId: 'act-ch02' },
        hash: (v) => sha(JSON.stringify(v)),
      });
      if (!built.ok) throw new Error(built.reason);
      return {
        params: {},
        projectDir,
        sessionId: 'sess-ch02',
        abort: new AbortController().signal,
        readContext: built.context,
        validateReadContext: vi.fn(async () => undefined),
      };
    }

    it('qualifies Ch01 after creating Ch02 (project.yaml revision bump) and stays fail-closed on Ch01 prose edit or chapter remap', async () => {
      const ch1Content = '---\ntitle: 第一章\norder: 0\n---\n\n林雾在雨夜里发现银钥匙不见了。\n';
      writeFileSync(path.join(projectDir, 'chapters', '第01章.md'), ch1Content, 'utf8');

      const doc1 = loadProject(projectDir)!;
      doc1.meta = { ...doc1.meta, version: 56 };
      doc1.episode_outlines = [{ id: 'ep-1', index: 0, title: '第一章' } as never];
      doc1.novel = {
        chapters: [{ id: '第01章', title: '第一章', sort_order: 0 } as never],
        story_decisions: [],
      };
      saveProject(projectDir, doc1);

      // Publish Ch01 world generation using body-only draftSha256 (sync_chapter_state path),
      // which stamps both project-document (rev 56) and raw-byte chapter-file ref into basis.sourceRefs.
      const pubRes = await writeWorldEventsHandler({
        params: {
          generation: {
            episodeId: 'ep-1',
            axisOutcomes: SUCCEEDED_AXES,
            basis: { draftSha256: sha(stripChapterFrontmatter(ch1Content)) },
          },
          writes: [
            {
              slice: { id: 'ep-1:10', episodeId: 'ep-1', storyTime: 10, title: '失钥' },
              subjects: [
                { id: 'character:lin-wu', type: 'character', name: '林雾', firstSeenStoryTime: 10 },
              ],
              patches: [
                {
                  subjectId: 'character:lin-wu',
                  path: '/knows/silver_key_missing',
                  op: 'replace',
                  value: true,
                  axis: 'cognitive',
                },
              ],
            },
          ],
        },
        projectDir,
        sessionId: 'sess-pub',
        abort: new AbortController().signal,
      });
      expect(pubRes.metadata).toMatchObject({ ok: true, published: true });

      // Create Chapter 2 and bump project.yaml meta.version 56 -> 57 (unrelated to Ch01).
      writeFileSync(path.join(projectDir, 'chapters', '第02章.md'), '# 第二章\n', 'utf8');
      const doc2 = loadProject(projectDir)!;
      doc2.meta = { ...doc2.meta, version: 57 };
      doc2.episode_outlines = [
        { id: 'ep-1', index: 0, title: '第一章' } as never,
        { id: 'ep-2', index: 1, title: '第二章' } as never,
      ];
      doc2.novel = {
        chapters: [
          { id: '第01章', title: '第一章', sort_order: 0 } as never,
          { id: '第02章', title: '第二章', sort_order: 1 } as never,
        ],
        story_decisions: [],
      };
      saveProject(projectDir, doc2);

      // Both author and reader POV qualify Ch01 cleanly with zero source-stale exclusions.
      for (const pov of ['author', 'reader'] as const) {
        const qualified = await readQualifiedWorld(projectId, buildHost(doc2, 'ep-2', pov), {
          at: 100,
          axis: 'cognitive',
        });
        expect(qualified.completeness).toBe('qualified-sources');
        expect(qualified.diagnostics).toMatchObject({ examined: 1, eligible: 1, exclusions: {} });
        expect(qualified.patches).toHaveLength(1);
      }

      const cogRes = await queryCognitionGraphHandler(buildHost(doc2, 'ep-2', 'author'));
      expect(cogRes.metadata).toMatchObject({
        ok: true,
        characterCount: 1,
        completeness: 'qualified-sources',
      });
      expect(JSON.stringify(cogRes.metadata?.cognition)).toContain('silver_key_missing');

      const derivedAfterCh2 = await qualifyDerived({
        projectPath: projectDir,
        product: {
          work: { namespace: 'project', workId, registryId: projectId },
          domain: 'world-generation',
          sourceId: 'ep-1',
        },
      });
      expect(derivedAfterCh2.status).toBe('current');

      // Fail-closed #1: Actually editing Ch01 prose on disk MUST immediately flag source-stale: 1!
      writeFileSync(
        path.join(projectDir, 'chapters', '第01章.md'),
        '---\ntitle: 第一章\norder: 0\n---\n\n林雾在雨夜里发现银钥匙还在口袋里。\n',
        'utf8',
      );
      await expect(
        readQualifiedWorld(projectId, buildHost(doc2, 'ep-2', 'author'), {
          at: 100,
          axis: 'cognitive',
        }),
      ).rejects.toThrow(/world-source-qualification-incomplete:.*"source-stale":1/);

      // Restore Ch01 prose, then fail-closed #2: remapping ep-1 to another chapter MUST flag source-stale!
      writeFileSync(path.join(projectDir, 'chapters', '第01章.md'), ch1Content, 'utf8');
      const doc3 = loadProject(projectDir)!;
      doc3.meta = { ...doc3.meta, version: 58 };
      doc3.novel = {
        chapters: [
          { id: '第02章', title: '第二章', sort_order: 0 } as never,
          { id: '第01章', title: '第一章', sort_order: 1 } as never,
        ],
        story_decisions: [],
      };
      saveProject(projectDir, doc3);
      await expect(
        readQualifiedWorld(projectId, buildHost(doc3, 'ep-2', 'author'), {
          at: 100,
          axis: 'cognitive',
        }),
      ).rejects.toThrow(/world-source-qualification-incomplete:.*"source-stale":1/);

      // Restore valid v57 mapping and capture a live qualified scope for synchronous assertArchiveSourcesCurrent() guards.
      saveProject(projectDir, doc2);
      const liveQualified = await readQualifiedWorld(projectId, buildHost(doc2, 'ep-2', 'author'), {
        at: 100,
        axis: 'cognitive',
      });
      expect(() => liveQualified.scope.assertArchiveSourcesCurrent()).not.toThrow();

      // Fail-closed #3: Same-version ABA edit (version stays 56, content changes) -> rejected by BOTH initial read AND sync assertArchiveSourcesCurrent!
      const abaDoc = loadProject(projectDir)!;
      abaDoc.meta = { ...abaDoc.meta, version: 56 };
      abaDoc.episode_outlines = [
        { id: 'ep-1', index: 0, title: '第一章（同版本ABA篡改）' } as never,
        { id: 'ep-2', index: 1, title: '第二章' } as never,
      ];
      saveProject(projectDir, abaDoc);
      expect(() => liveQualified.scope.assertArchiveSourcesCurrent()).toThrow(
        /read-source-changed:project-document:project\.yaml/,
      );
      await expect(
        readQualifiedWorld(projectId, buildHost(abaDoc, 'ep-2', 'author'), {
          at: 100,
          axis: 'cognitive',
        }),
      ).rejects.toThrow(/world-source-qualification-incomplete:.*"source-stale":1/);

      // Fail-closed #4: Backward meta.version rollback (56 -> 55) -> rejected by BOTH initial read AND sync assertArchiveSourcesCurrent!
      const rollbackDoc = loadProject(projectDir)!;
      rollbackDoc.meta = { ...rollbackDoc.meta, version: 55 };
      rollbackDoc.episode_outlines = doc2.episode_outlines;
      saveProject(projectDir, rollbackDoc);
      expect(() => liveQualified.scope.assertArchiveSourcesCurrent()).toThrow(
        /read-source-changed:project-document:project\.yaml/,
      );
      await expect(
        readQualifiedWorld(projectId, buildHost(rollbackDoc, 'ep-2', 'author'), {
          at: 100,
          axis: 'cognitive',
        }),
      ).rejects.toThrow(/world-source-qualification-incomplete:.*"source-stale":1/);

      // Fail-closed #5: Raw malformed episode_outlines entry on disk (forward version 59, valid ep-1/ep-2 + bad 3rd item) -> rejected!
      const validV59 = loadProject(projectDir)!;
      validV59.meta = { ...validV59.meta, version: 59 };
      validV59.episode_outlines = doc2.episode_outlines;
      saveProject(projectDir, validV59);
      const outlineYamlPath = path.join(projectDir, 'canon', 'outline.yaml');
      const rawOutlineYaml = readFileSync(outlineYamlPath, 'utf8');
      const malformedOutlineYaml = rawOutlineYaml.replace(
        /episode_outlines:\r?\n/,
        'episode_outlines:\n  - id: ""\n    index: -1\n    title: 坏条\n',
      );
      expect(malformedOutlineYaml).not.toBe(rawOutlineYaml);
      writeFileSync(outlineYamlPath, malformedOutlineYaml, 'utf8');
      expect(() => liveQualified.scope.assertArchiveSourcesCurrent()).toThrow(
        /read-source-changed:project-document:project\.yaml/,
      );
      const derivedCorrupt = await qualifyDerived({
        projectPath: projectDir,
        product: {
          work: { namespace: 'project', workId, registryId: projectId },
          domain: 'world-generation',
          sourceId: 'ep-1',
        },
      });
      expect(derivedCorrupt).toMatchObject({ status: 'stale', reason: 'dependency-not-current' });

      // Fail-closed #6: Cross-work project.yaml (meta.id replaced) -> rejected by BOTH live scope and derived qualification!
      const foreignDoc = loadProject(projectDir)!;
      foreignDoc.meta = { ...foreignDoc.meta, id: 'foreign-work-id-9999', version: 60 };
      foreignDoc.episode_outlines = doc2.episode_outlines;
      saveProject(projectDir, foreignDoc);
      expect(() => liveQualified.scope.assertArchiveSourcesCurrent()).toThrow(
        /read-source-changed:(chapter-file:第01章|project-document:project\.yaml)/,
      );
      const derivedForeign = await qualifyDerived({
        projectPath: projectDir,
        product: {
          work: { namespace: 'project', workId, registryId: projectId },
          domain: 'world-generation',
          sourceId: 'ep-1',
        },
      });
      expect(derivedForeign.status).toBe('unavailable');
    });
  },
);
