import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipcHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
}));

import type { WorkflowRuntime } from '@closure/desktop-agent';
import type { SourceUpdateReadView } from '@closure/shared-contracts';
import { SOURCE_UPDATE_UI_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  listChapterSummaries,
  publishWorldGeneration,
  upsertChapterSummary,
} from '../../main/db/worldStateRepository';
import { setAgentRuntimeInternal } from '../../main/ipc/agentIpc/runLeaseRegistry';
import { executeSyncChapterStateForTool } from '../../main/ipc/closureChainIpc';
import {
  collectPriorDraftedChapters,
  isEpisodeWorldExtractionFresh,
} from '../../main/ipc/closurePrewriteMetaHelper';
import { registerSourceUpdatesIpc } from '../../main/ipc/sourceUpdatesIpc';
import { createSyncChapterStateHandler } from '../../main/ipc/syncChapterStateToolHandler';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import { sqliteUsable } from '../durableStoreTestHarness';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const SUCCEEDED_AXES = {
  physical: { outcome: 'succeeded' as const, patchCount: 0 },
  cognitive: { outcome: 'succeeded' as const, patchCount: 0 },
  emotional: { outcome: 'succeeded' as const, patchCount: 0 },
  relational: { outcome: 'succeeded' as const, patchCount: 0 },
  factional: { outcome: 'succeeded' as const, patchCount: 0 },
};

describe('Fix Wave #11 backend invariants', () => {
  let root: string;
  let homeDir: string;
  let projectDir: string;

  beforeEach(() => {
    ipcHandlers.clear();
    root = mkdtempSync(path.join(tmpdir(), 'closure-wave11-backend-'));
    homeDir = path.join(root, 'home');
    projectDir = path.join(root, 'book-wave11');
    mkdirSync(homeDir, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    allowPath(projectDir);
  });

  afterEach(() => {
    closeDb();
    resetSqliteVecState();
    vi.restoreAllMocks();
    revokePath(projectDir);
    rmSync(root, { recursive: true, force: true });
  });

  function seedChapterProject(ch1Raw: string) {
    const doc = createEmptyProjectDocument('Wave 11 Freshness Book');
    doc.meta = { ...doc.meta, version: 56 };
    doc.episode_outlines = [{ id: 'ep-1', index: 0, title: '第一章' } as never];
    doc.novel = {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 0,
          status: 'draft',
          sections: [{ id: 'sec-1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
        },
      ],
      story_decisions: [],
    };
    writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), ch1Raw, 'utf8');
    saveProject(projectDir, doc);
    ensureProject({
      name: 'Wave 11 Freshness Book',
      type: 'novel',
      path: path.resolve(projectDir),
      localFingerprint: path.resolve(projectDir),
    });
    const projectId = getProject(path.resolve(projectDir))!.projectId;
    return {
      doc,
      projectId,
      work: { namespace: 'project' as const, workId: doc.meta.id, registryId: projectId },
      rawChapters: [
        { id: 'ch-1', sort_order: 0, sections: [{ content_file: 'chapters/ch-1.md' }] },
      ],
      rawEpisodes: [{ id: 'ep-1', index: 0, title: '第一章' }],
    };
  }

  it.skipIf(!sqliteUsable)(
    'BUG-P0-15b keeps hasFreshWorldExtraction and hasFreshSummary true across global project.yaml version bumps and flips both false on chapter prose edit or newer world gen',
    async () => {
      const ch1Raw = '---\norder: 0\n---\n第一章原始正文。';
      const ch1RawSha = sha(ch1Raw);
      const ch1BodySha = sha('第一章原始正文。');
      const { projectId, work, rawChapters, rawEpisodes } = seedChapterProject(ch1Raw);

      const gen1 = publishWorldGeneration(projectId, 'ep-1', [], SUCCEEDED_AXES, {
        basis: {
          draftSha256: ch1BodySha,
          sourceRefs: [
            {
              work,
              domain: 'project-document',
              sourceId: 'project.yaml',
              clock: 'project-document-version',
              revision: '56',
              contentHash: sha('v56'),
              locator: { kind: 'project-document', key: 'project.yaml' },
            },
            {
              work,
              domain: 'chapter-file',
              sourceId: 'ch-1',
              clock: 'chapter-file-sha',
              revision: ch1RawSha,
              locator: { kind: 'chapter-file', key: 'chapters/ch-1.md' },
            },
          ],
        },
      });
      upsertChapterSummary(projectId, {
        episodeId: 'ep-1',
        episodeIndex: 0,
        storyTimeEnd: 10,
        summary: {
          episodeId: 'ep-1',
          episodeIndex: 0,
          storyTimeEnd: 10,
          synopsis: '第一章摘要',
          events: [],
          characterEndStates: [],
          openPromises: [],
          truncated: false,
        } as never,
        tokenEstimate: 30,
        truncated: false,
        patchRowidHigh: 0,
        basis: {
          sourceRefs: [
            {
              work,
              domain: 'project-document',
              sourceId: 'project.yaml',
              clock: 'project-document-version',
              revision: '56',
              contentHash: sha('v56'),
              locator: { kind: 'project-document', key: 'project.yaml' },
            },
            {
              work,
              domain: 'world-generation',
              sourceId: 'ep-1',
              clock: 'source-generation',
              revision: `${gen1.generation}:published`,
              locator: { kind: 'world-generation', key: `ep-1#${gen1.generation}` },
            },
          ],
        },
      });

      const summaryMap = () =>
        new Map(listChapterSummaries(projectId).map((row) => [row.episodeId, row]));

      // Bump global project.yaml meta.version 56 -> 58 (e.g. later promises/arcs/chapters).
      const updated = loadProject(projectDir)!;
      updated.meta = { ...updated.meta, version: 58 };
      saveProject(projectDir, updated);

      expect(
        await isEpisodeWorldExtractionFresh({
          projectPath: projectDir,
          projectId,
          episodeId: 'ep-1',
          sectionContentFiles: ['chapters/ch-1.md'],
        }),
      ).toBe(true);
      const afterVersionBump = await collectPriorDraftedChapters({
        projectPath: projectDir,
        projectId,
        rawChapters,
        rawEpisodes,
        summaryByEpisode: summaryMap(),
      });
      expect(afterVersionBump[0]).toMatchObject({
        hasProse: true,
        hasFreshWorldExtraction: true,
        hasFreshSummary: true,
      });

      // Publishing a newer world generation for THIS SAME episode marks the older summary stale.
      const gen2 = publishWorldGeneration(projectId, 'ep-1', [], SUCCEEDED_AXES, {
        basis: {
          draftSha256: ch1BodySha,
          sourceRefs: [
            {
              work,
              domain: 'chapter-file',
              sourceId: 'ch-1',
              clock: 'chapter-file-sha',
              revision: ch1RawSha,
              locator: { kind: 'chapter-file', key: 'chapters/ch-1.md' },
            },
          ],
        },
      });
      const afterNewerWorldGen = await collectPriorDraftedChapters({
        projectPath: projectDir,
        projectId,
        rawChapters,
        rawEpisodes,
        summaryByEpisode: summaryMap(),
      });
      expect(afterNewerWorldGen[0]).toMatchObject({
        hasFreshWorldExtraction: true,
        hasFreshSummary: false,
      });

      // Re-materializing summary to gen2 restores freshness, then editing ch-1.md flips BOTH false!
      upsertChapterSummary(projectId, {
        episodeId: 'ep-1',
        episodeIndex: 0,
        storyTimeEnd: 10,
        summary: {
          episodeId: 'ep-1',
          episodeIndex: 0,
          storyTimeEnd: 10,
          synopsis: '第一章摘要 v2',
          events: [],
          characterEndStates: [],
          openPromises: [],
          truncated: false,
        } as never,
        tokenEstimate: 32,
        truncated: false,
        patchRowidHigh: 0,
        basis: {
          sourceRefs: [
            {
              work,
              domain: 'world-generation',
              sourceId: 'ep-1',
              clock: 'source-generation',
              revision: `${gen2.generation}:published`,
              locator: { kind: 'world-generation', key: `ep-1#${gen2.generation}` },
            },
          ],
        },
      });
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-1.md'),
        '第一章被回溯修改后的正文。',
        'utf8',
      );
      const afterProseEdit = await collectPriorDraftedChapters({
        projectPath: projectDir,
        projectId,
        rawChapters,
        rawEpisodes,
        summaryByEpisode: summaryMap(),
      });
      expect(afterProseEdit[0]).toMatchObject({
        hasProse: true,
        hasFreshWorldExtraction: false,
        hasFreshSummary: false,
      });
    },
  );

  it.skipIf(!sqliteUsable)(
    'BUG-P0-15a passes skipWorldExtraction:true when world is already fresh and false when prose changed or forceWorldExtraction:true',
    async () => {
      const ch1Raw = '第一章未修改正文。';
      const { projectId, work } = seedChapterProject(ch1Raw);
      publishWorldGeneration(projectId, 'ep-1', [], SUCCEEDED_AXES, {
        basis: {
          draftSha256: sha(ch1Raw),
          sourceRefs: [
            {
              work,
              domain: 'project-document',
              sourceId: 'project.yaml',
              clock: 'project-document-version',
              revision: '56',
              contentHash: sha('v56'),
              locator: { kind: 'project-document', key: 'project.yaml' },
            },
            {
              work,
              domain: 'chapter-file',
              sourceId: 'ch-1',
              clock: 'chapter-file-sha',
              revision: sha(ch1Raw),
              locator: { kind: 'chapter-file', key: 'chapters/ch-1.md' },
            },
          ],
        },
      });
      const nextDoc = loadProject(projectDir)!;
      nextDoc.meta = { ...nextDoc.meta, version: 60 };
      saveProject(projectDir, nextDoc);

      const calls: Array<{ chapterId: string; skipWorldExtraction?: boolean }> = [];
      const stubRuntime = {
        createSession: () => ({ id: 'stub-sess-1' }),
        deleteSession: () => ({ deleted: ['stub-sess-1'] }),
        getSession: () => undefined,
        reExtractChapter: vi.fn(
          async (_sid: string, opts: { chapterId: string; skipWorldExtraction?: boolean }) => {
            calls.push({
              chapterId: opts.chapterId,
              skipWorldExtraction: opts.skipWorldExtraction,
            });
            return { ok: true, chapterId: opts.chapterId, episodeId: 'ep-1' };
          },
        ),
      } as unknown as WorkflowRuntime;
      setAgentRuntimeInternal(stubRuntime);

      // 1) Already fresh world extraction -> skipWorldExtraction: true
      const freshRes = await executeSyncChapterStateForTool({
        projectPath: projectDir,
        chapterId: 'ch-1',
      });
      expect(freshRes.ok).toBe(true);
      expect(calls[0]).toEqual({ chapterId: 'ch-1', skipWorldExtraction: true });

      // 2) Explicit forceWorldExtraction: true -> skipWorldExtraction omitted
      const forcedRes = await executeSyncChapterStateForTool({
        projectPath: projectDir,
        chapterId: 'ch-1',
        forceWorldExtraction: true,
      });
      expect(forcedRes.ok).toBe(true);
      expect(calls[1]).toEqual({ chapterId: 'ch-1', skipWorldExtraction: undefined });

      // 3) Prose edited on disk -> skipWorldExtraction omitted
      writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), '修改后的正文内容。', 'utf8');
      const editedRes = await executeSyncChapterStateForTool({
        projectPath: projectDir,
        chapterId: 'ch-1',
      });
      expect(editedRes.ok).toBe(true);
      expect(calls[2]).toEqual({ chapterId: 'ch-1', skipWorldExtraction: undefined });

      // 4) Tool handler forwards forceWorldExtraction cleanly
      const forwarded: Array<Record<string, unknown>> = [];
      const handler = createSyncChapterStateHandler({
        executeSync: async (input) => {
          forwarded.push(input as unknown as Record<string, unknown>);
          return { ok: true, chapterId: 'ch-1', episodeId: 'ep-1' };
        },
      });
      await handler({
        projectDir,
        sessionId: 'sess-tool',
        abort: new AbortController().signal,
        params: { chapterId: 'ch-1', forceWorldExtraction: true },
      });
      expect(forwarded[0]?.forceWorldExtraction).toBe(true);
    },
  );

  it('BUG-P0-14b isolates optional axisUsage decoration failure in source-update:read while keeping work/scope authority errors fail-closed', async () => {
    const hash = 'a'.repeat(64);
    const work = { namespace: 'project' as const, registryId: '00001', workId: 'work-11b' };
    const operation = {
      projectPath: projectDir,
      sessionId: 'source-update',
      originalRequestId: 'orig-11b',
    };
    const coreView: SourceUpdateReadView = {
      operation,
      conversationId: '1',
      submissionId: '1',
      inputEntryId: '1',
      packetHash: hash,
      state: 'completed',
      facts: [],
      packet: {
        version: 1,
        purpose: 'source-update',
        projectPath: projectDir,
        actionId: 'action-11b',
        work,
        selections: [
          {
            chapterId: 'ch-1',
            episodeId: 'ep-1',
            episodeIndex: 0,
            rawChapterSha256: hash,
            draftSha256: hash,
            sourceRefs: [
              {
                work,
                domain: 'chapter-file',
                sourceId: 'ch-1',
                clock: 'chapter-file-sha',
                revision: hash,
              },
            ],
          },
        ],
        stages: ['summary'],
        steps: [],
        models: [],
        budget: null,
        recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
        sourceBasisSha256: hash,
        capturedAtMs: 1,
        unavailableStages: [],
      },
    };
    let scopeCurrent = true;
    let axisBehavior: 'throw-diagnostic' | 'throw-work-mismatch' | 'corrupt-finalize' =
      'throw-diagnostic';
    registerSourceUpdatesIpc({
      captureProject: () => ({
        projectPath: projectDir,
        assertCurrent: () => {
          if (!scopeCurrent) throw new Error('source-update:scope-revoked');
        },
      }),
      resolveWork: () => work,
      ports: () => ({
        readNativeSourceUpdate: async () => structuredClone(coreView),
      }),
      readAxisUsage: async (_input, _ports, capture) => {
        if (axisBehavior === 'throw-diagnostic') {
          throw new Error('source-update:response-axis-row-mismatch');
        }
        if (axisBehavior === 'throw-work-mismatch') {
          throw new Error('axis-usage-work-mismatch');
        }
        capture?.(() => ({ invalid: true }) as never);
        return {} as never;
      },
    });
    const readHandler = ipcHandlers.get(SOURCE_UPDATE_UI_CHANNELS.read)!;
    const mainFrame = {};
    const event = { sender: { isDestroyed: () => false, mainFrame }, senderFrame: mainFrame };

    // 1) Diagnostic throw is isolated -> returns core view without axisUsage
    const res1 = (await readHandler(event, { operation })) as SourceUpdateReadView;
    expect(res1.packetHash).toBe(hash);
    expect(res1.axisUsage).toBeUndefined();

    // 2) Corrupt axisUsage finalizer parse error is isolated -> returns core view without axisUsage
    axisBehavior = 'corrupt-finalize';
    const res2 = (await readHandler(event, { operation })) as SourceUpdateReadView;
    expect(res2.packetHash).toBe(hash);
    expect(res2.axisUsage).toBeUndefined();

    // 3) Authority/work mismatch error STILL fails closed!
    axisBehavior = 'throw-work-mismatch';
    await expect(readHandler(event, { operation })).rejects.toThrow('axis-usage-work-mismatch');

    // 4) Revoked scope STILL fails closed!
    axisBehavior = 'throw-diagnostic';
    scopeCurrent = false;
    await expect(readHandler(event, { operation })).rejects.toThrow('source-update:scope-revoked');
  });
});
