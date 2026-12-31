import { createHash } from 'node:crypto';
import path from 'node:path';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import type { RerankEvidence } from '@closure/shell-core/model/localReranker/types';
import {
  buildNativeReadContext,
  chapterStateSummarySchema,
  projectDocumentSchema,
} from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => `${process.cwd()}${process.platform === 'win32' ? '\\' : '/'}test-tmp-retrieval-mt-budget`,
);
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/db/vectorIntegration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/vectorIntegration')>();
  const { createSyntheticVectorIntegrationOverrides } = await import(
    './helpers/syntheticRetrievalVectorMock'
  );
  return { ...actual, ...createSyntheticVectorIntegrationOverrides() };
});

import { searchClosure as rawSearchClosure } from '../main/db/closureRetrieval';
import { wrapSearchClosureWithDeps } from './helpers/syntheticRetrievalVectorMock';
import {
  materialLibraryReadHandler,
  searchReferenceFilesLocally,
} from '../main/ipc/toolHandlers/fileHandlers';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { ensureClosureEntryRatingScopeColumn } from '../main/db/chapterChunkIndexer';
import { ensureClosureMaterialRatingScopeColumn } from '../main/db/materialIndexer';
import {
  buildChapterSummaryBodyText,
  chapterSummaryEntryId,
} from '../main/db/chapterSummaryIndexer';
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import {
  createEmptyProjectDocument,
  saveProject,
} from '@closure/storage-engine/sync/localProjectRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { resolveProjectWorkIdentity } from '../main/fs/sourceObserver';

const searchClosure = wrapSearchClosureWithDeps(rawSearchClosure);
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  new (require('better-sqlite3'))(':memory:').close();
} catch {
  sqliteUsable = false;
}
function cleanHome() {
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
  mkdirSync(TEST_HOME, { recursive: true });
}
function seedProject(projectId: string, projectDir: string) {
  const db = getDb();
  ensureClosureEntryRatingScopeColumn(db);
  ensureClosureMaterialRatingScopeColumn(db);
  return ensureProject({
    projectId,
    name: 'Budget Test',
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
}

describe('Issue #15 main-thread retrieval budget & integrity guardrails', () => {
  beforeEach(cleanHome);
  afterAll(cleanHome);

  describe.skipIf(!sqliteUsable)('Hotspot A, B & P0-2 / P1-6: searchClosure', () => {
    it('hydrates bounded shortlist, defers rerankEvidence, preserves dual-track & archive tamper checks', async () => {
      const projectId = 'p-budget-01';
      const projectDir = path.join(TEST_HOME, 'proj-budget-01');
      mkdirSync(projectDir, { recursive: true });
      seedProject(projectId, projectDir);
      const db = getDb();
      const ins = db.prepare(
        `INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,visibility,content_hash,rating_scope) VALUES (?,?,'character','asset_card',?,?,'known',?,?)`,
      );
      const filler = '背景铺陈内容'.repeat(400);
      db.transaction(() => {
        for (let i = 0; i < 150; i++) {
          const body =
            i < 5
              ? `线索锚点 needle_alpha 第${i}号 ${filler}`
              : i < 7
                ? `受限线索 needle_alpha 成人${i} ${filler}`
                : `普通条目正文 第${i}号 ${filler}`;
          ins.run(
            `entry-${String(i).padStart(3, '0')}`,
            projectId,
            `条目${i}`,
            body,
            `hash-${i}`,
            i >= 5 && i < 7 ? 'adult_only' : 'general',
          );
        }
      })();

      const sqlLog: string[] = [];
      let bodyTextRowsTransferred = 0;
      const origPrepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        sqlLog.push(sql);
        const stmt = origPrepare(sql);
        if (/closure_entry/i.test(sql)) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            const rows = origAll(...args) as Array<Record<string, unknown>>;
            if (rows.length > 0 && ('body_text' in rows[0]! || 'bodyText' in rows[0]!))
              bodyTextRowsTransferred += rows.length;
            return rows;
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof db.prepare);

      const resolveEvidenceSpy = vi.fn(
        (
          ids: readonly string[],
          cands?: ReadonlyArray<{ entryId: string; bodyText: string; name: string }>,
        ) => {
          const map = new Map<string, RerankEvidence>();
          for (const id of ids) {
            const c = cands?.find((x) => x.entryId === id);
            if (c)
              map.set(id, {
                candidateId: id,
                sourceRevision: `rev-${id}`,
                textKind: 'text',
                body: c.bodyText,
                metadata: c.name,
                sourceStart: 0,
                primarySpan: { start: 0, end: Math.min(32, c.bodyText.length) },
              });
          }
          return map;
        },
      );

      let archiveGuard: (() => void) | undefined;
      const hits = await searchClosure(
        projectId,
        'needle_alpha',
        {
          k: 5,
          topN: 10,
          effectiveRatingTrack: 'all_ages',
          resolveRerankEvidence: resolveEvidenceSpy,
          onArchiveSelection: (_b, guard) => void (archiveGuard = guard),
        },
        { resolveModel: () => null, resolveRerankModel: () => null },
      );
      prepareSpy.mockRestore();

      expect(hits).toHaveLength(5);
      expect(hits.every((h) => Number(h.entryId.slice(-3)) < 5)).toBe(true);
      expect(sqlLog.some((s) => /\bSELECT\s+(?:c\.)?\*\s+FROM\s+closure_entry/i.test(s))).toBe(
        false,
      );
      expect(bodyTextRowsTransferred).toBeLessThanOrEqual(25);
      expect(resolveEvidenceSpy).toHaveBeenCalledTimes(1);
      expect(resolveEvidenceSpy.mock.calls[0]?.[0]).toHaveLength(5);
      expect(() => archiveGuard!()).not.toThrow();

      // Same-length body_text tamper on a selected candidate fails archive guard.
      const mutatedBody = hits[0]!.bodyText.replace('背景铺陈内容', '背景改动内容');
      expect(mutatedBody.length).toBe(hits[0]!.bodyText.length);
      db.prepare('UPDATE closure_entry SET body_text=? WHERE entry_id=?').run(
        mutatedBody,
        hits[0]!.entryId,
      );
      expect(() => archiveGuard!()).toThrow('archive-story-candidate-changed');
    });

    it('detects rating_scope flips, >60-row archive selection drift, and never starves sdkNwm text verification', async () => {
      const projectId = 'p-budget-p02';
      const projectDir = path.join(TEST_HOME, 'proj-budget-p02');
      mkdirSync(projectDir, { recursive: true });
      seedProject(projectId, projectDir);
      const db = getDb();
      const ins = db.prepare(
        `INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,visibility,content_hash,rating_scope) VALUES (?,?,'character','asset_card',?,?,'known',?,?)`,
      );
      db.transaction(() => {
        for (let i = 0; i < 75; i++) {
          const boost = i === 70 ? ' broad_token'.repeat(5) : '';
          ins.run(
            `row-${String(i).padStart(3, '0')}`,
            projectId,
            `条目${i}`,
            `broad_token 内容 ${i}${boost}`,
            `h-${i}`,
            'general',
          );
        }
      })();

      let guard: (() => void) | undefined;
      const hits = await searchClosure(
        projectId,
        'broad_token',
        {
          k: 5,
          topN: 10,
          effectiveRatingTrack: 'adult_only',
          onArchiveSelection: (_b, g) => void (guard = g),
        },
        { resolveModel: () => null, resolveRerankModel: () => null },
      );
      expect(hits).toHaveLength(5);
      expect(() => guard!()).not.toThrow();

      // P0-2: Flip rating_scope on row-070 (>60th by entry_id) — must be caught by uncapped selectionSql.
      db.prepare(
        "UPDATE closure_entry SET rating_scope='adult_only' WHERE entry_id='row-070'",
      ).run();
      expect(() => guard!()).toThrow('archive-story-selection-changed');
      db.prepare("UPDATE closure_entry SET rating_scope='general' WHERE entry_id='row-070'").run();
      expect(() => guard!()).not.toThrow();

      // P0-2: sdkNwm chunks must never be starved even when lexical fills shortlist; tampered text must throw.
      await expect(
        searchClosure(
          projectId,
          'broad_token',
          {
            k: 5,
            topN: 65,
            effectiveRatingTrack: 'all_ages',
            sdkNwm: {
              binding: {
                projectId,
                viewId: 'v1',
                generationId: 'g1',
                sourceSetSha256: 'a'.repeat(64),
                extractionRecipeId: 'r1',
                embeddingRecipeId: 'e1',
              },
              channels: [
                {
                  kind: 'multipath',
                  chunks: [
                    {
                      id: 'row-074',
                      text: 'tampered-sdk-text',
                      source: {
                        work: { namespace: 'project', registryId: projectId, workId: 'w1' },
                        domain: 'project-document',
                        sourceId: 'row-074',
                        revision: 'r1',
                      },
                      span: { start: 0, end: 17 },
                    },
                  ],
                },
              ],
              assertCurrent: () => {},
            },
          },
          { resolveModel: () => null, resolveRerankModel: () => null },
        ),
      ).rejects.toThrow('sdk-nwm/current-entry-text-mismatch');
    });

    it('skips resolveRerankEvidence on 0 matches, honors abort, and throws retrieval-db-closed if DB closes mid-yield', async () => {
      const projectId = 'p-budget-02';
      const projectDir = path.join(TEST_HOME, 'proj-budget-02');
      mkdirSync(projectDir, { recursive: true });
      seedProject(projectId, projectDir);
      const db = getDb();
      const ins = db.prepare(
        `INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,visibility,content_hash,rating_scope) VALUES (?,?,'character','asset_card',?,?,'known',?,'general')`,
      );
      db.transaction(() => {
        for (let i = 0; i < 40; i++)
          ins.run(`y-${String(i).padStart(2, '0')}`, projectId, `N${i}`, `body ${i}`, `hy-${i}`);
      })();

      const spy = vi.fn(() => new Map<string, RerankEvidence>());
      expect(
        await searchClosure(
          projectId,
          'zzz_unmatched_token_999',
          { k: 5, resolveRerankEvidence: spy },
          { resolveModel: () => null, resolveRerankModel: () => null },
        ),
      ).toEqual([]);
      expect(spy).not.toHaveBeenCalled();

      const ac = new AbortController();
      ac.abort(new Error('budget-abort-test'));
      await expect(searchClosure(projectId, 'anything', { signal: ac.signal })).rejects.toThrow(
        'budget-abort-test',
      );

      // P1-6: Closing DB during async revalidate/yield must surface explicit retrieval-db-closed.
      await expect(
        searchClosure(
          projectId,
          'body',
          {
            revalidate: async () => {
              closeDb();
            },
          },
          { resolveModel: () => null, resolveRerankModel: () => null },
        ),
      ).rejects.toThrow('retrieval-db-closed');
    });
  });

  describe('Hotspot C & P1-3 / P1-5: local reference search & listing', () => {
    it('enforces budgets, blocks symlinks on roots & materials/.derived, and propagates listing truncation/abort', async () => {
      const projectDir = path.join(TEST_HOME, 'proj-ref-budget');
      const refDir = path.join(projectDir, 'references');
      const matDir = path.join(projectDir, 'materials');
      const derivedDir = path.join(matDir, '.derived');
      const outsideDir = path.join(TEST_HOME, 'outside-secret');
      mkdirSync(refDir, { recursive: true });
      mkdirSync(derivedDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      allowPath(projectDir);
      const payload = `obsidian_relic ${'历史考据记录'.repeat(160)}`;
      for (let i = 0; i < 20; i++)
        writeFileSync(path.join(refDir, `note-${String(i).padStart(2, '0')}.md`), payload, 'utf8');
      const secretFile = path.join(outsideDir, 'leak.md');
      writeFileSync(secretFile, 'SECRET_SYMLINK_LEAK obsidian_relic', 'utf8');
      writeFileSync(path.join(matDir, 'doc.pdf'), 'stub-pdf', 'utf8');

      let symlinkCreated = false;
      try {
        symlinkSync(secretFile, path.join(derivedDir, 'doc.md'), 'file');
        symlinkSync(outsideDir, path.join(projectDir, 'research'), 'junction');
        symlinkCreated = true;
      } catch {
        // Skip symlink creation if OS lacks privilege; containment still exercised below.
      }

      const run = (
        roots: readonly string[],
        limit: number,
        opts?: Parameters<typeof searchReferenceFilesLocally>[6],
      ) =>
        searchReferenceFilesLocally(
          projectDir,
          'obsidian_relic',
          () => ({ eligible: true }),
          (_p, r) => r,
          roots,
          limit,
          opts,
        );

      const byFiles = await run(['references'], 10, { maxFiles: 5 });
      expect(byFiles).toMatchObject({
        scannedFiles: 5,
        truncated: true,
        truncatedReason: 'max-files',
      });
      expect(byFiles.hits).toHaveLength(5);

      const byBytes = await run(['references'], 10, { maxFiles: 128, maxTotalBytes: 2500 });
      expect(byBytes.scannedBytes).toBeLessThanOrEqual(2500);
      expect(byBytes).toMatchObject({ truncated: true, truncatedReason: 'max-total-bytes' });

      const ac = new AbortController();
      ac.abort();
      expect(await run(['references'], 10, { signal: ac.signal })).toMatchObject({
        scannedFiles: 0,
        truncated: true,
        truncatedReason: 'aborted',
      });

      const full = await run(['materials', 'research', 'references'], 30);
      expect(full.truncated).toBe(false);
      if (symlinkCreated) {
        expect(full.hits.some((h) => h.snippet.includes('SECRET_SYMLINK_LEAK'))).toBe(false);
        expect(full.hits.some((h) => h.relPath.startsWith('research/'))).toBe(false);
      }

      // P1-5: Listing mode (!query) propagates truncation metadata + rejects aborted signal.
      const listed = await materialLibraryReadHandler({
        projectDir,
        sessionId: 'sess-list',
        params: { action: 'list', maxFiles: 3 },
        abort: new AbortController().signal,
      });
      expect(listed.metadata).toMatchObject({
        ok: true,
        truncated: true,
        truncatedReason: 'max-files',
      });
      expect(listed.output).toContain('已触达本地遍历预算上限');

      const abortedList = new AbortController();
      abortedList.abort(new Error('list-aborted'));
      await expect(
        materialLibraryReadHandler({
          projectDir,
          sessionId: 'sess-list',
          params: { action: 'list' },
          abort: abortedList.signal,
        }),
      ).rejects.toThrow('list-aborted');
    });
  });

  describe.skipIf(!sqliteUsable)(
    'Hotspot D & P0-1: NarrativeReadScope summary hoist & TOCTOU',
    () => {
      it('scans closure_chapter_summary once and rejects mid-loop summary/truncated tampering', async () => {
        const projectDir = path.join(TEST_HOME, 'proj-summary-hoist');
        mkdirSync(projectDir, { recursive: true });
        const episodes = ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5', 'ep-6'].map((id, i) => ({
          id,
          index: i + 1,
          title: `Ep ${i + 1}`,
        }));
        const doc = projectDocumentSchema.parse({
          ...createEmptyProjectDocument('Hoist Test', 'novel'),
          episode_outlines: episodes,
        });
        allowPath(projectDir);
        saveProject(projectDir, doc);
        const registered = seedProject('p-hoist-01', projectDir);
        doc.meta.project_id = registered.projectId;
        saveProject(projectDir, doc);
        const work = resolveProjectWorkIdentity(projectDir);
        expect(work.ok).toBe(true);
        const db = getDb();
        for (const ep of episodes) {
          const summaryObj = chapterStateSummarySchema.parse({
            episodeId: ep.id,
            episodeIndex: ep.index,
            storyTimeStart: ep.index,
            storyTimeEnd: ep.index,
            synopsis: `Synopsis for ${ep.title}`,
            truncated: false,
          });
          db.prepare(
            `INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,visibility,content_hash,rating_scope) VALUES (?,?,'summary','chapter_summary',?,?,'known',?,'general')`,
          ).run(
            chapterSummaryEntryId(registered.projectId, ep.id),
            registered.projectId,
            ep.title,
            buildChapterSummaryBodyText(summaryObj),
            `h-${ep.id}`,
          );
          db.prepare(
            `INSERT INTO closure_chapter_summary (project_id,episode_id,episode_index,story_time_end,summary,token_estimate,truncated,patch_rowid_high,updated_at) VALUES (?,?,?,?,?,10,0,1,datetime('now'))`,
          ).run(registered.projectId, ep.id, ep.index, ep.index, JSON.stringify(summaryObj));
        }
        const built = buildNativeReadContext({
          selection: {
            version: 1,
            hBoundary: 'whole-book-author-plan',
            pov: 'author',
            storyTime: 10,
          },
          projectPath: projectDir,
          workId: work.ok ? work.identity.workId : doc.meta.id,
          sessionId: 'sess-hoist',
          originalRequestId: 'req-hoist',
          targetEpisodeId: 'ep-6',
          episodeOutlines: episodes,
          novelChapters: [],
          characterCardIds: [],
          storyTimeEndByEpisode: [],
          provenance: { source: 'manual-chapter', manualActionId: 'fixture-hoist' },
          hash: sha,
        });
        if (!built.ok) throw new Error(built.reason);

        const openScope = () =>
          NarrativeReadScope.open(registered.projectId, {
            projectDir,
            sessionId: 'sess-hoist',
            params: {},
            abort: new AbortController().signal,
            readContext: built.context,
            validateReadContext: async () => {},
          });

        const scope = await openScope();
        let fullTableSummaryScans = 0;
        const origPrepare = db.prepare.bind(db);
        const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
          if (
            /FROM\s+closure_chapter_summary/i.test(sql) &&
            /SELECT\s+episode_id,\s*episode_index,\s*story_time_end/i.test(sql) &&
            !/episode_id\s+IN\s*\(/i.test(sql)
          )
            fullTableSummaryScans += 1;
          return origPrepare(sql);
        }) as typeof db.prepare);

        await scope.prepareEntries();
        prepareSpy.mockRestore();
        expect(fullTableSummaryScans).toBe(1);

        // P0-1: Mid-loop truncated=1 flip during qualifySummary must reject ep-1 while clean ep-2 passes.
        const toctouScope = await openScope();
        const qualifySpy = vi
          .spyOn(toctouScope, 'qualifySummary')
          .mockImplementation(async (epId) => {
            if (epId === 'ep-1')
              db.prepare(
                'UPDATE closure_chapter_summary SET truncated=1 WHERE project_id=? AND episode_id=?',
              ).run(registered.projectId, epId);
            return true;
          });
        await toctouScope.prepareEntries();
        qualifySpy.mockRestore();
        expect(toctouScope.proofs.has(chapterSummaryEntryId(registered.projectId, 'ep-1'))).toBe(
          false,
        );
        expect(toctouScope.proofs.has(chapterSummaryEntryId(registered.projectId, 'ep-2'))).toBe(
          true,
        );
        expect(
          toctouScope.diagnostics.exclusions['summary-anchor-mismatch'],
        ).toBeGreaterThanOrEqual(1);
      });
    },
  );
});
