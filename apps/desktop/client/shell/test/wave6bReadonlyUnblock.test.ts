import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP ?? '/tmp', isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));

import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  chapterArchiveReadHandler,
  materialLibraryReadHandler,
} from '../main/ipc/toolHandlers/fileHandlers';
import { projectStructuredReadHandler } from '../main/ipc/toolHandlers/projectHandlers';
import { worldSimReadHandler } from '../main/ipc/toolHandlers/worldStateHandlers';
import { upsertResearchCacheEntry } from '../main/research/researchCachePool';
import { closeProjectSqliteDatabase } from '../main/db/projectDatabase';
import { closeDb } from '../main/db/index';

function makeArchiveDirName(episodeId: string): string {
  const sanitized = episodeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const hash = createHash('sha256').update(episodeId).digest('hex').slice(0, 8);
  return `${sanitized}-${hash}`;
}

describe('Wave 6B: Shell readonly unblock — derived materials, cache pool merge, cold-start static read & archive pagination', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = path.join(
      os.tmpdir(),
      `closure-w6b-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(path.join(tmpDir, 'materials', '.derived'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'research'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'references'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'settings'), { recursive: true });
    allowPath(tmpDir);
  });

  afterEach(() => {
    closeProjectSqliteDatabase(tmpDir);
    closeDb();
    revokePath(tmpDir);
    rmBestEffort(tmpDir);
  });

  it('materialLibraryReadHandler prioritizes materials/.derived/*.md for binary PDFs, supports offset/limit pagination, and merges Scheme C research cache pool with source labels', async () => {
    // Seed binary PDF + clean derived Markdown
    writeFileSync(
      path.join(tmpDir, 'materials', 'imperial-navy.pdf'),
      Buffer.from('%PDF-1.7\x00\xFFBINARY_GARBAGE'),
    );
    const derivedText = '# 帝国海军编成考据\n\n' + '舰队编制与吨位详表。'.repeat(200);
    writeFileSync(
      path.join(tmpDir, 'materials', '.derived', 'imperial-navy.md'),
      derivedText,
      'utf8',
    );
    writeFileSync(
      path.join(tmpDir, 'research', 'treaty-notes.md'),
      '华盛顿海军条约限制条款笔记',
      'utf8',
    );

    // Seed Scheme C research cache pool entry
    upsertResearchCacheEntry({
      projectPath: tmpDir,
      cacheKey: 'wiki:zh.wikipedia.org:伦敦海军条约',
      sourceKind: 'wiki',
      siteId: 'zh.wikipedia.org',
      url: 'https://zh.wikipedia.org/wiki/伦敦海军条约',
      title: '伦敦海军条约',
      contentMarkdown: '1930年签署的伦敦海军条约对巡洋舰和驱逐舰总吨位作出细化规定。',
    });

    const baseCtx = { projectDir: tmpDir, sessionId: 's-w6b', abort: new AbortController().signal };

    // 1. Reading binary PDF via material_library_read reads derived Markdown (no binary mojibake) + pagination
    const pdfRead = await materialLibraryReadHandler({
      ...baseCtx,
      params: {
        action: 'read',
        materialPath: 'materials/imperial-navy.pdf',
        offsetChar: 0,
        limitChar: 500,
      },
    });
    expect(pdfRead.metadata?.ok).toBe(true);
    expect(pdfRead.metadata?.sourceOrigin).toBe('project-material-derived');
    expect(pdfRead.output).toContain('帝国海军编成考据');
    expect(pdfRead.output).not.toContain('BINARY_GARBAGE');
    expect(pdfRead.metadata?.hasMore).toBe(true);

    // 2. Reading directly from Scheme C cache pool via cache key
    const cacheRead = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'read', materialPath: 'wiki:zh.wikipedia.org:伦敦海军条约' },
    });
    expect(cacheRead.metadata?.ok).toBe(true);
    expect(cacheRead.output).toContain('伦敦海军条约');
    expect(cacheRead.output).toContain('promote_research_cache');

    // 3. Searching merges project materials + research/ + Scheme C cache pool with clear source labels
    const searchRes = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'search', query: '海军条约' },
    });
    expect(searchRes.metadata?.ok).toBe(true);
    expect(searchRes.output).toContain('[项目材料]');
    expect(searchRes.output).toContain('research/treaty-notes.md');
    expect(searchRes.output).toContain('[考据缓存池 · 可调 promote_research_cache 转正]');
    expect(searchRes.output).toContain('伦敦海军条约');
  });

  it('chapterArchiveReadHandler removes the 24,000-char hard truncation and supports offsetChar/limitChar pagination', async () => {
    const dir = path.join(tmpDir, '.closure', 'chapter-archive', makeArchiveDirName('ep-1'));
    mkdirSync(dir, { recursive: true });
    const hugeBody = JSON.stringify({ episodeId: 'ep-1', notes: '考据详录'.repeat(12_000) }); // ~48,000+ chars
    writeFileSync(path.join(dir, 'research-brief.json'), hugeBody, 'utf8');

    const baseCtx = {
      projectDir: tmpDir,
      sessionId: 's-w6b',
      abort: new AbortController().signal,
      readContext: {
        version: 1 as const,
        projectPath: path.resolve(tmpDir),
        sessionId: 's-w6b',
        workId: 'w-w6b',
        originalRequestId: 'req-w6b',
        target: { episodeId: 'ep-1', targetOrdinal: 0 },
        presentationOrder: { orderedEpisodeIds: ['ep-1'], witnessSha256: 'a'.repeat(64) },
        h: { kind: 'whole-book-author-plan' as const },
        t: { kind: 'unknown' as const, reason: 'none' },
        pov: { kind: 'author' as const },
        provenance: { source: 'manual-chapter' as const, manualActionId: 'act-1' },
        contextSha256: 'b'.repeat(64),
      },
    };

    // Full default window (64,000) returns the entire >24,000-char archive without truncation
    const fullRes = await chapterArchiveReadHandler({ ...baseCtx, params: { episodeId: 'ep-1' } });
    expect(fullRes.metadata?.ok).toBe(true);
    expect(fullRes.output.length).toBeGreaterThan(30_000);
    expect(fullRes.metadata?.hasMore).toBe(false);

    // Explicit pagination window slices cleanly and reports nextOffset/hasMore
    const page1 = await chapterArchiveReadHandler({
      ...baseCtx,
      params: { episodeId: 'ep-1', offsetChar: 0, limitChar: 4000 },
    });
    expect(page1.metadata?.ok).toBe(true);
    expect(page1.metadata?.sliced).toBe(true);
    expect(page1.metadata?.hasMore).toBe(true);
    expect(page1.metadata?.nextOffset).toBe(4000);
  });

  it('cold-start 0-chapter projects allow projectStructuredReadHandler (all sections incl. episodes) and worldSimReadHandler without readContext while stripping ADULT_ONLY blocks', async () => {
    writeFileSync(
      path.join(tmpDir, 'project.yaml'),
      [
        'meta:',
        '  id: proj-cold',
        '  name: 零章新书',
        '  type: novel',
        '  version: 1',
        '  created_at: "2026-01-01T00:00:00Z"',
        '  updated_at: "2026-01-01T00:00:00Z"',
        '  book_distribution_profile: public_serialized',
        'storyboard:',
        '  shots: []',
        'creative_brief:',
        '  rawRequirement: "公开前提\\n<!-- ADULT_ONLY -->\\n秘密成人段\\n<!-- /ADULT_ONLY -->"',
        '  premise: "公开前提\\n<!-- ADULT_ONLY -->\\n秘密成人段\\n<!-- /ADULT_ONLY -->"',
        'episode_outlines:',
        '  - id: ep-1',
        '    index: 0',
        '    title: 序幕',
        '    core_event: 起航',
        'world_simulation:',
        '  story_time_days: 1',
        '  undercurrents: []',
      ].join('\n'),
      'utf8',
    );

    const baseCtx = {
      projectDir: tmpDir,
      sessionId: 's-cold',
      abort: new AbortController().signal,
    };

    for (const section of [
      'overview',
      'writing_rules',
      'relationship_graph',
      'decisions',
      'episodes',
    ] as const) {
      const res = await projectStructuredReadHandler({ ...baseCtx, params: { section } });
      expect(res.metadata?.ok, `section=${section} should pass on 0-chapter cold start`).toBe(true);
      expect(res.output).not.toContain('秘密成人段');
    }

    // 0-chapter cold-start project bypasses the read-context-missing gate on worldSimReadHandler
    const wsRes = await worldSimReadHandler({ ...baseCtx, params: {} });
    expect(wsRes.metadata?.reason).not.toBe('read-context-missing');

    // Once a project has written chapters in project.yaml, worldSimReadHandler without readContext STILL fails closed
    mkdirSync(path.join(tmpDir, 'chapters'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'chapters', 'ch-1.md'), '第一章正文', 'utf8');
    writeFileSync(
      path.join(tmpDir, 'project.yaml'),
      [
        'meta:',
        '  id: proj-cold',
        '  name: 零章新书',
        '  type: novel',
        '  version: 1',
        '  created_at: "2026-01-01T00:00:00Z"',
        '  updated_at: "2026-01-01T00:00:00Z"',
        '  book_distribution_profile: public_serialized',
        'storyboard:',
        '  shots: []',
        'novel:',
        '  chapters:',
        '    - id: ch-1',
        '      sort_order: 0',
      ].join('\n'),
      'utf8',
    );
    const wsWithChapter = await worldSimReadHandler({ ...baseCtx, params: {} });
    expect(wsWithChapter.metadata?.ok).toBe(false);
    expect(wsWithChapter.metadata?.reason).toBe('read-context-missing');
  });
});
