// Real registry SQLite, source files, recording lock and source guards. Only
// home/Electron platform surfaces are redirected. No model or authority mock.
import path from 'node:path';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import type { ArcAuditResult } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => {
  const root =
    process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT ||
    require('node:fs').mkdtempSync(
      require('node:path').join(require('node:os').tmpdir(), 'closure-arc-audit-'),
    );
  return {
    root,
    home: root + (process.platform === 'win32' ? '\\' : '/') + 'arc-audit-history-bootstrap',
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => fixture.home };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { archiveProject, ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  listLatestArcSummaries,
  readArcSummary,
  upsertArcSummary,
} from '../main/db/arcSummaryRepository';
import { arcSummaryHistoryProjection } from '@closure/storage-engine/db/arcSummaryQualification';
import {
  queryArcSummaryHandler,
  recordArcAuditHandler,
} from '../main/ipc/toolHandlers/arcLedgerHandlers';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { rmBestEffort } from './rmBestEffort';

let projectDir: string;
let projectId: string;
let doc: ReturnType<typeof createEmptyProjectDocument>;
const result = (arcRef = 'phase-one'): ArcAuditResult => ({
  arcRef,
  arcKind: 'volume',
  span: { fromEpisodeIndex: 0, toEpisodeIndex: 1 },
  findings: [],
  degraded: false,
  arcSummary: {
    synopsis: 'Retained audit prose',
    lineSections: [],
    characterArcs: [],
    openThreads: [],
  },
});
const context = (params: Record<string, unknown>, abort = new AbortController().signal) => ({
  params,
  projectDir,
  sessionId: 'caller-result-only',
  abort,
});
const row = () => readArcSummary(projectId, 'phase-one', 'closure');
function legacy(arcRef = 'phase-one') {
  upsertArcSummary(projectId, {
    arcRef,
    arcKind: 'volume',
    auditKind: 'closure',
    fromEpisodeIndex: 0,
    toEpisodeIndex: 1,
    result: result(arcRef),
  });
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(fixture.root, 'arc-audit-history-'));
  mkdirSync(path.join(fixture.home, '.closure', 'data'), { recursive: true });
  projectDir = path.join(fixture.home, 'project');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  allowPath(projectDir);
  doc = createEmptyProjectDocument('Arc history', 'novel');
  Object.assign(doc, {
    episode_outlines: [
      { id: 'ep-one', index: 0, title: 'First', chapterId: 'one' },
      { id: 'ep-two', index: 1, title: 'Second', chapterId: 'two' },
    ],
    novel: {
      chapters: ['one', 'two'].map((id, index) => ({
        id,
        title: id,
        sort_order: index,
        sections: [{ id: `${id}-section`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
    },
    arc_registry: {
      beats: [
        {
          id: 'author-arc',
          episodeId: 'ep-one',
          episodeIndex: 0,
          arcRef: 'phase-one',
          arcKind: 'volume',
          action: 'advance',
          note: 'Curated author plan',
        },
      ],
      version: 1,
    },
    promise_registry: {
      promises: [
        { id: 'author-promise', title: 'Curated promise', summary: 'Curated author promise' },
      ],
      beats: [],
      version: 1,
    },
  });
  saveProject(projectDir, doc);
  writeFileSync(path.join(projectDir, 'chapters', 'one.md'), 'First original source');
  writeFileSync(path.join(projectDir, 'chapters', 'two.md'), 'Second original source');
  projectId = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: path.resolve(projectDir),
  }).projectId;
});
afterEach(() => {
  closeDb();
  revokePath(projectDir);
  rmBestEffort(fixture.home);
});

describe('arc audit unverified history boundary', () => {
  it('original record ingress writes real SQLite history without claiming a completed native input', async () => {
    const before = readFileSync(path.join(projectDir, 'project.yaml'));
    const recorded = await recordArcAuditHandler(
      context({ auditKind: 'closure', result: result() }),
    );
    expect(recorded.metadata).toMatchObject({
      ok: true,
      recorded: true,
      qualified: false,
      qualification: { status: 'unverified', reason: 'native-completed-input-unrecorded' },
    });
    expect(recorded.output).toContain('不能据此宣称通读完成');
    expect(row()).toMatchObject({
      arcRef: 'phase-one',
      arcKind: 'volume',
      auditKind: 'closure',
      fromEpisodeIndex: 0,
      toEpisodeIndex: 1,
      tokenEstimate: Math.ceil(JSON.stringify(result()).length / 4),
    });
    expect(row()?.result).toStrictEqual(result());
    expect(readFileSync(path.join(projectDir, 'project.yaml'))).toEqual(before);
    closeDb();
    const history = arcSummaryHistoryProjection(listLatestArcSummaries(projectId));
    expect(history).toMatchObject({ count: 0, summaries: [], historyCount: 1, qualified: false });
    expect(history.auditHistory[0]?.qualification.status).toBe('unverified');
  });

  it('caller success and supplied source basis cannot promote the recorded result', async () => {
    const forged = {
      success: true,
      status: 'current',
      sourceRefs: [{ work: { workId: 'foreign' } }],
      recipe: 'caller',
    };
    await recordArcAuditHandler(
      context({
        auditKind: 'closure',
        basis: forged,
        completed: true,
        result: { ...result(), basis: forged, qualification: { status: 'current' } },
      }),
    );
    expect(row()?.qualification).toMatchObject({
      status: 'unverified',
      reason: 'native-completed-input-unrecorded',
    });
    const stored = getDb()
      .prepare('SELECT result FROM closure_arc_summary WHERE project_id=?')
      .get(projectId) as { result: string };
    expect(stored.result).not.toMatch(/sourceRefs|caller|current|basis/);
    expect(arcSummaryHistoryProjection([row()!]).summaries).toEqual([]);
  });

  it.each(['change', 'delete', 'same-version', 'ABA'] as const)(
    'legacy history remains unverified after actual source %s and cold reopen',
    async (change) => {
      legacy();
      const projectFile = path.join(projectDir, 'project.yaml');
      const chapterFile = path.join(projectDir, 'chapters', 'one.md');
      const originalProject = readFileSync(projectFile);
      const originalChapter = readFileSync(chapterFile);
      if (change === 'delete') unlinkSync(chapterFile);
      else if (change === 'same-version')
        writeFileSync(
          projectFile,
          originalProject.toString('utf8').replace('Curated author plan', 'Changed author plan'),
        );
      else {
        writeFileSync(chapterFile, 'Changed original source');
        if (change === 'ABA') writeFileSync(chapterFile, originalChapter);
      }
      closeDb();
      expect(row()?.result?.arcSummary?.synopsis).toBe('Retained audit prose');
      expect(row()?.qualification).toMatchObject({
        status: 'unverified',
        regeneration: 'native-completed-input-required',
      });
      expect(arcSummaryHistoryProjection(listLatestArcSummaries(projectId)).summaries).toEqual([]);
      const guarded = await queryArcSummaryHandler(context({}));
      expect(guarded.metadata).toMatchObject({
        ok: false,
        reason: 'read-source-qualification-unavailable',
      });
      expect(JSON.stringify(guarded)).not.toContain('Retained audit prose');
    },
  );

  it('foreign work history stays isolated under the actual registry composite key', () => {
    legacy();
    const other = path.join(fixture.home, 'other-project');
    mkdirSync(other);
    allowPath(other);
    try {
      saveProject(other, createEmptyProjectDocument('Other arc history', 'novel'));
      const foreignId = ensureProject({
        name: 'Other',
        type: 'novel',
        localFingerprint: other,
        path: other,
      }).projectId;
      upsertArcSummary(foreignId, {
        arcRef: 'phase-one',
        arcKind: 'volume',
        auditKind: 'closure',
        fromEpisodeIndex: 0,
        toEpisodeIndex: 1,
        result: {
          ...result(),
          arcSummary: { synopsis: 'FOREIGN', lineSections: [], characterArcs: [], openThreads: [] },
        },
      });
      expect(row()?.result?.arcSummary?.synopsis).toBe('Retained audit prose');
      expect(
        JSON.stringify(arcSummaryHistoryProjection(listLatestArcSummaries(projectId))),
      ).not.toContain('FOREIGN');
      expect(listLatestArcSummaries(foreignId)[0]?.qualification.status).toBe('unverified');
    } finally {
      revokePath(other);
    }
  });

  it.each(['same-version', 'delete', 'ABA', 'foreign-work'] as const)(
    'queued record refuses actual project %s before its SQLite write',
    async (change) => {
      legacy();
      const entered = deferred(),
        release = deferred();
      const held = withProjectLock(projectDir, async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      let pending: ReturnType<typeof recordArcAuditHandler> | undefined;
      try {
        pending = recordArcAuditHandler(
          context({ auditKind: 'closure', result: { ...result(), degraded: true } }),
        );
        // The real ingress captures its document before its first await. No
        // scheduler sleep or mocked source/current callback is needed here.
        const file = path.join(projectDir, 'project.yaml');
        const original = readFileSync(file);
        if (change === 'delete') unlinkSync(file);
        else if (change === 'foreign-work')
          ensureProject({
            name: 'Replacement',
            type: 'novel',
            localFingerprint: path.resolve(projectDir),
            path: path.resolve(projectDir),
          });
        else {
          writeFileSync(
            file,
            original.toString('utf8').replace('Curated author plan', 'Changed author plan'),
          );
          if (change === 'ABA') {
            // Retain the previous inode/file identity so this is a real path
            // replacement; the old identity cannot be immediately reused.
            renameSync(file, path.join(projectDir, 'before-aba.yaml'));
            writeFileSync(file, original);
          }
        }
      } finally {
        release.resolve();
        await held;
      }
      const refused = await pending!;
      expect(refused.metadata).toMatchObject({ ok: false, reason: 'upsert_failed' });
      expect(row()?.result?.degraded).toBe(false);
    },
  );

  it('queued cancellation propagates and leaves prior audit history intact', async () => {
    legacy();
    const entered = deferred(),
      release = deferred(),
      cancelled = new AbortController();
    const held = withProjectLock(projectDir, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const pending = recordArcAuditHandler(
      context({ auditKind: 'closure', result: { ...result(), degraded: true } }, cancelled.signal),
    );
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    cancelled.abort();
    release.resolve();
    await held;
    await rejected;
    expect(row()?.result?.degraded).toBe(false);
  });

  it('soft archived registration cannot receive a new audit history row', async () => {
    archiveProject(path.resolve(projectDir));
    expect(
      (await recordArcAuditHandler(context({ auditKind: 'closure', result: result() }))).metadata
        ?.ok,
    ).toBe(false);
    expect(row()).toBeUndefined();
  });

  it('already cancelled original ingress cannot create an audit history row', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      recordArcAuditHandler(context({ auditKind: 'closure', result: result() }, cancelled.signal)),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(row()).toBeUndefined();
  });

  it('growth stagnation output is retained only as unverified history in the real repository', async () => {
    const recorded = await recordArcAuditHandler(
      context({
        auditKind: 'stagnation',
        result: {
          ...result('growth:character-one'),
          arcKind: 'growth',
          arcSummary: undefined,
        },
      }),
    );
    expect(recorded.metadata).toMatchObject({ ok: true, recorded: true, qualified: false });
    const stored = readArcSummary(projectId, 'growth:character-one', 'stagnation');
    expect(stored).toMatchObject({
      arcRef: 'growth:character-one',
      arcKind: 'growth',
      auditKind: 'stagnation',
      fromEpisodeIndex: 0,
      toEpisodeIndex: 1,
      result: { arcRef: 'growth:character-one', arcKind: 'growth', findings: [], degraded: false },
      qualification: { status: 'unverified' },
    });
    expect(arcSummaryHistoryProjection(listLatestArcSummaries(projectId)).summaries).toEqual([]);
  });

  it('actual SQLite insertion failure returns refusal without changing the source document', async () => {
    const before = readFileSync(path.join(projectDir, 'project.yaml'));
    getDb().exec(
      "CREATE TEMP TRIGGER reject_arc_history BEFORE INSERT ON closure_arc_summary BEGIN SELECT RAISE(ABORT, 'arc test insertion refused'); END",
    );
    try {
      const refused = await recordArcAuditHandler(
        context({ auditKind: 'closure', result: result() }),
      );
      expect(refused.metadata).toMatchObject({
        ok: false,
        reason: 'upsert_failed',
        error: 'arc test insertion refused',
      });
      expect(row()).toBeUndefined();
      expect(readFileSync(path.join(projectDir, 'project.yaml'))).toEqual(before);
    } finally {
      getDb().exec('DROP TRIGGER reject_arc_history');
    }
  });

  it('degraded partial audit history never becomes a successful zero finding audit', async () => {
    await recordArcAuditHandler(
      context({
        auditKind: 'closure',
        result: { ...result(), degraded: true, degradationNote: 'Only the first chapter was read' },
      }),
    );
    const history = arcSummaryHistoryProjection(listLatestArcSummaries(projectId));
    expect(history).toMatchObject({ qualified: false, summaries: [], historyCount: 1 });
    expect(history.auditHistory[0]?.qualification).toMatchObject({
      status: 'unverified',
      reason: 'degraded-audit',
    });
  });

  it('malformed stored result is corrupt history instead of an invented empty finding set', () => {
    legacy();
    getDb()
      .prepare('UPDATE closure_arc_summary SET result=? WHERE project_id=?')
      .run('{"findings":[]}', projectId);
    expect(row()).toMatchObject({
      corruptPayload: true,
      qualification: { status: 'unverified', reason: 'corrupt-result' },
    });
    expect(row()?.result).toBeUndefined();
    expect(arcSummaryHistoryProjection(listLatestArcSummaries(projectId)).summaries).toEqual([]);
  });

  it('reversed span is refused before recording', async () => {
    const refused = await recordArcAuditHandler(
      context({
        auditKind: 'closure',
        result: {
          ...result(),
          span: { fromEpisodeIndex: 2, toEpisodeIndex: 1 },
        },
      }),
    );
    expect(refused.metadata).toMatchObject({ ok: false, reason: 'invalid_span' });
    expect(row()).toBeUndefined();
  });
});
