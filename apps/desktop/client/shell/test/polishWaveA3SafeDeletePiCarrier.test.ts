import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GOOGLE_SAFETY_CATEGORIES,
  WORKSPACE_DIRECTORY_NAME,
  type GoogleConnection,
  type ResolvedModel,
  type TextGenerationRequest,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const fixture = vi.hoisted(() => ({
  home: '',
  nextCheckpointResult: {
    committed: true,
    skipped: false,
    oid: 'abcdef1234567890abcdef1234567890abcdef12',
  } as Record<string, unknown>,
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.home,
    setPath: vi.fn(),
    getName: () => 'closure-test',
    setName: vi.fn(),
    isPackaged: false,
    getVersion: () => '0.5.0',
    requestSingleInstanceLock: () => false,
    whenReady: () => new Promise<never>(() => {}),
    on: vi.fn(),
    exit: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
  },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showErrorBox: vi.fn(),
  },
  protocol: { handle: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { trashItem: vi.fn(async () => undefined), openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock('electron-updater', () => ({ default: {} }));

vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/modelGatewayIpc')>()),
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

vi.mock('../main/ipc/milestoneCheckpointService', async (original) => {
  const actual = await original<typeof import('../main/ipc/milestoneCheckpointService')>();
  return {
    ...actual,
    createMilestoneCheckpoint: vi.fn(async () => ({ ...fixture.nextCheckpointResult })),
  };
});

vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  SHELL_EFFECT_EVIDENCE_ADAPTER: 'shell-effect-evidence-v1',
  classifyTool: () => 'read' as const,
  currentChainNodeScope: () => undefined,
  currentNativeChapterOperation: () => undefined,
  sanitizePersonaQuirksFromText: (text: string) => ({ text, strippedCount: 0, matchedLabels: [] }),
  disposeAllSessionTranscriptSinks: vi.fn(),
  setBundledSkillsRoots: vi.fn(),
  setPromptsBaseDir: vi.fn(),
}));

import { closeAllDbs, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { allowPath } from '../main/core/pathGuard';
import {
  executeChapterRollback,
  executeSafeDelete,
  listTrashEntries,
  restoreTrashEntry,
  type TrashManifest,
} from '../main/ipc/safeDeleteCoordinator';
import { generatePiTextAttempt } from '../main/runtime/piDurable/piTextCarrier';
import { googleEndpoint } from '../main/runtime/piDurable/googleNative';
import { rmBestEffort } from './rmBestEffort';

const safety = Object.fromEntries(
  GOOGLE_SAFETY_CATEGORIES.map((category) => [category, 'BLOCK_NONE']),
) as NonNullable<GoogleConnection['safety']>;

function makeGoogleModel(modelId: string): ResolvedModel {
  const connection: GoogleConnection = {
    channel: 'gemini-developer',
    identity: 'dev@example.invalid',
    safety,
  };
  return {
    keyId: 'owned-google',
    modelId,
    protocol: 'google-generative-ai',
    capability: 'text',
    vision: true,
    limits: { contextWindow: 1048576, maxOutputTokens: 65536 },
    thinkingKind: 'gemini',
    google: connection,
    apiKey: 'synthetic-key',
    baseUrl: googleEndpoint(connection),
  };
}

function makeGoogleOkSse(): Response {
  const payload = {
    candidates: [
      { index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
  };
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function createTwoChapterProject(
  baseDir: string,
  name: string,
): { projectPath: string; projectId: string } {
  const projectPath = path.join(baseDir, name);
  mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectPath, 'maps'), { recursive: true });
  allowPath(projectPath);
  const doc = createEmptyProjectDocument('测试作品', 'novel') as any;
  doc.episode_outlines = [
    { id: 'ep-1', index: 0, title: '第一集', summary: '开篇', status: 'drafted' },
    { id: 'ep-2', index: 1, title: '第二集', summary: '推进', status: 'drafted' },
  ];
  doc.novel = {
    ...(doc.novel ?? {}),
    volumes: [],
    chapters: [
      {
        id: 'ch-001',
        title: '第一章',
        sort_order: 1,
        status: 'draft',
        word_count: 100,
        sections: [
          { id: 'sec-1', title: '正文', sort_order: 1, content_file: 'chapters/ch-001.md' },
        ],
        episodeRefs: ['ep-1'],
      },
      {
        id: 'ch-002',
        title: '第二章',
        sort_order: 2,
        status: 'draft',
        word_count: 120,
        sections: [
          { id: 'sec-2', title: '正文', sort_order: 1, content_file: 'chapters/ch-002.md' },
        ],
        episodeRefs: ['ep-2'],
      },
    ],
  };
  saveProject(projectPath, doc);
  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-001.md'),
    '---\norder: 1\n---\n第一章正文。',
    'utf8',
  );
  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-002.md'),
    '---\norder: 2\n---\n第二章正文。',
    'utf8',
  );
  writeFileSync(
    path.join(projectPath, 'maps', 'atlas.json'),
    JSON.stringify({ version: 1, maps: {}, objects: {}, domains: {}, bindings: {} }),
    'utf8',
  );
  const projectId = ensureProject({
    path: projectPath,
    localFingerprint: projectPath,
    name: '测试作品',
    type: 'novel',
  }).projectId;
  return { projectPath, projectId };
}

describe('Wave A3 · 8A piTextCarrier Gemini forward-compat & 9A/10A safeDeleteCoordinator', () => {
  const tempRoots: string[] = [];
  let workDir = '';

  beforeEach(() => {
    const root = mkdtempSync(path.join(tmpdir(), 'closure-w3-shell-'));
    tempRoots.push(root);
    fixture.home = path.join(root, 'home');
    workDir = path.join(root, 'work');
    mkdirSync(fixture.home, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    fixture.nextCheckpointResult = {
      committed: true,
      skipped: false,
      oid: 'abcdef1234567890abcdef1234567890abcdef12',
    };
  });

  afterEach(() => {
    closeAllDbs();
  });

  afterAll(() => {
    closeAllDbs();
    for (const r of tempRoots) rmBestEffort(r);
  });

  it('8A piTextCarrier: clamps gemini-2.5-pro off to 128, keeps 2.5-flash at 0, and supports future Gemini 4/5/latest/exp without unverified errors', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const scriptedFetch: typeof globalThis.fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return makeGoogleOkSse();
    };
    const baseReq = (
      modelId: string,
      thinking: TextGenerationRequest['thinking'],
    ): TextGenerationRequest => ({
      model: modelId,
      messages: [{ role: 'user', content: '测试' }],
      maxTokens: 4096,
      thinking,
    });

    // 1. gemini-2.5-pro + off -> clamped to 128 (never 0)
    await generatePiTextAttempt(
      makeGoogleModel('gemini-2.5-pro'),
      baseReq('gemini-2.5-pro', { level: 'off' }),
      { fetch: scriptedFetch },
      () => {},
    );
    expect((bodies.at(-1)?.generationConfig as Record<string, unknown>)?.thinkingConfig).toEqual({
      includeThoughts: false,
      thinkingBudget: 128,
    });

    // 2. gemini-2.5-flash + off -> 0
    await generatePiTextAttempt(
      makeGoogleModel('gemini-2.5-flash'),
      baseReq('gemini-2.5-flash', { level: 'off' }),
      { fetch: scriptedFetch },
      () => {},
    );
    expect((bodies.at(-1)?.generationConfig as Record<string, unknown>)?.thinkingConfig).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    });

    // 3. gemini-4-pro / gemini-5-flash / gemini-pro-latest + high -> thinkingLevel HIGH (never throws google-thinking-profile-unverified)
    for (const futureId of ['gemini-4-pro', 'gemini-5-flash', 'gemini-pro-latest']) {
      await generatePiTextAttempt(
        makeGoogleModel(futureId),
        baseReq(futureId, { level: 'high' }),
        { fetch: scriptedFetch },
        () => {},
      );
      expect((bodies.at(-1)?.generationConfig as Record<string, unknown>)?.thinkingConfig).toEqual({
        includeThoughts: true,
        thinkingLevel: 'HIGH',
      });
    }

    // 4. gemini-3.1-pro-preview + off -> thinkingLevel LOW
    await generatePiTextAttempt(
      makeGoogleModel('gemini-3.1-pro-preview'),
      baseReq('gemini-3.1-pro-preview', { level: 'off' }),
      { fetch: scriptedFetch },
      () => {},
    );
    expect((bodies.at(-1)?.generationConfig as Record<string, unknown>)?.thinkingConfig).toEqual({
      includeThoughts: false,
      thinkingLevel: 'LOW',
    });

    // 5. Unknown future gemini-exp-* & legacy gemini-2.0-flash -> zero throw, thinkingConfig omitted
    for (const omittedId of ['gemini-exp-202611', 'gemini-2.0-flash', 'gemini-1.5-pro']) {
      await generatePiTextAttempt(
        makeGoogleModel(omittedId),
        baseReq(omittedId, { level: 'high' }),
        { fetch: scriptedFetch },
        () => {},
      );
      expect(
        (bodies.at(-1)?.generationConfig as Record<string, unknown>)?.thinkingConfig,
      ).toBeUndefined();
    }
  });

  it('9A safeDeleteCoordinator: surfaces isNonLatest, newerEntriesCount, willOverwriteWholeFiles, and preRestoreGitCommitOid / failure warning', async () => {
    const { projectPath } = createTwoChapterProject(workDir, 'proj-9a');

    // Delete ch-002 first
    const del1 = await executeSafeDelete({
      projectPath,
      target: { kind: 'chapter', id: 'ch-002' },
      operationId: 'del_old_1',
    });
    expect(del1.ok).toBe(true);

    // Ensure distinct createdAt ordering and perform a second delete (ch-001)
    await new Promise((r) => setTimeout(r, 15));
    const del2 = await executeSafeDelete({
      projectPath,
      target: { kind: 'chapter', id: 'ch-001' },
      operationId: 'del_new_2',
    });
    expect(del2.ok).toBe(true);

    const listed = await listTrashEntries({ projectPath });
    expect(listed.entries.map((e) => e.opId)).toEqual(['del_new_2', 'del_old_1']);

    const latestEntry = listed.entries[0]!;
    const olderEntry = listed.entries[1]!;

    expect(latestEntry.isNonLatest).toBe(false);
    expect(latestEntry.newerEntriesCount).toBe(0);
    expect(latestEntry.willOverwriteWholeFiles).toContain('project.yaml');
    expect(latestEntry.willOverwriteWholeFiles).toContain('maps/atlas.json');

    expect(olderEntry.isNonLatest).toBe(true);
    expect(olderEntry.newerEntriesCount).toBe(1);
    expect(olderEntry.willOverwriteWholeFiles).toContain('project.yaml');

    // Editing project.yaml after the latest delete marks even the latest entry as non-latest
    const yamlPath = path.join(projectPath, 'project.yaml');
    writeFileSync(
      yamlPath,
      `${readFileSync(yamlPath, 'utf8')}\n# author edit after delete\n`,
      'utf8',
    );
    const listedAfterEdit = await listTrashEntries({ projectPath });
    expect(listedAfterEdit.entries[0]!.isNonLatest).toBe(true);
    expect(listedAfterEdit.entries[0]!.modifiedAfterArchiveFiles).toContain('project.yaml');

    // Restore older entry -> returns preRestoreGitCommitOid + non-latest risk metadata
    fixture.nextCheckpointResult = {
      committed: true,
      skipped: false,
      oid: '11223344556677889900aabbccddeeff00112233',
    };
    const restoreOlder = await restoreTrashEntry({ projectPath, opId: 'del_old_1' });
    expect(restoreOlder.ok).toBe(true);
    expect(restoreOlder.isNonLatest).toBe(true);
    expect(restoreOlder.newerEntriesCount).toBe(1);
    expect(restoreOlder.willOverwriteWholeFiles).toContain('project.yaml');
    expect(restoreOlder.preRestoreGitCommitOid).toBe('11223344556677889900aabbccddeeff00112233');
    expect(restoreOlder.preRestoreGitCheckpointWarning).toBeUndefined();

    // When pre-restore checkpoint fails, clearly reports warning without losing restore metadata
    fixture.nextCheckpointResult = {
      committed: false,
      skipped: true,
      reason: 'error',
      error: 'git-index-locked',
    };
    const restoreWithWarn = await restoreTrashEntry({ projectPath, opId: 'del_new_2' });
    expect(restoreWithWarn.ok).toBe(true);
    expect(restoreWithWarn.preRestoreGitCommitOid).toBeUndefined();
    expect(restoreWithWarn.preRestoreGitCheckpointWarning).toBe('git-index-locked');
  });

  it('10A safeDeleteCoordinator: archives and cleans source=amendment world patches on chapter delete/rollback and atomically restores them without touching other chapters', async () => {
    const { projectPath, projectId } = createTwoChapterProject(workDir, 'proj-10a-amend');
    const db = getDb();
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    // Seed slices & patches for ep-1 (other chapter, MUST remain untouched) and ep-2 (deleted chapter)
    const insertSlice = db.prepare(
      `INSERT INTO closure_world_slice (id, project_id, story_time, title, summary, episode_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertPatch = db.prepare(
      `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertSlice.run('ep-1:t1', projectId, 1, 'Ch1 Slice', 'ch1', 'ep-1');
    insertPatch.run(
      'p-ep1-derived',
      'ep-1:t1',
      projectId,
      'hero',
      '/hp',
      'replace',
      '100',
      'fact',
      'derived',
      'ch1 derived',
    );
    insertPatch.run(
      'p-ep1-amend',
      'ep-1:t1',
      projectId,
      'hero',
      '/title',
      'replace',
      '"剑士"',
      'fact',
      'amendment',
      'ch1 manual amend',
    );

    // ep-2 has BOTH a mixed slice (derived + amendment) AND a pure-amendment slice!
    insertSlice.run('ep-2:t1', projectId, 2, 'Ch2 Mixed Slice', 'ch2-mixed', 'ep-2');
    insertPatch.run(
      'p-ep2-derived',
      'ep-2:t1',
      projectId,
      'hero',
      '/hp',
      'replace',
      '80',
      'fact',
      'derived',
      'ch2 derived',
    );
    insertPatch.run(
      'p-ep2-amend-mixed',
      'ep-2:t1',
      projectId,
      'hero',
      '/scar',
      'replace',
      '"左肩剑伤"',
      'fact',
      'amendment',
      'ch2 manual amend mixed',
    );

    insertSlice.run('ep-2:t2', projectId, 3, 'Ch2 Pure Amend Slice', 'ch2-amend-only', 'ep-2');
    insertPatch.run(
      'p-ep2-amend-only',
      'ep-2:t2',
      projectId,
      'hero',
      '/oath',
      'replace',
      '"不入皇城"',
      'fact',
      'amendment',
      'ch2 manual amend only',
    );

    // 1. Delete ch-002 via executeSafeDelete
    const delRes = await executeSafeDelete({
      projectPath,
      target: { kind: 'chapter', id: 'ch-002' },
      operationId: 'del_ch2_amend',
    });
    expect(delRes.ok).toBe(true);

    // ep-2 derived AND amendment slices/patches MUST be cleaned from live SQLite
    expect(
      db
        .prepare('SELECT id FROM closure_world_slice WHERE project_id = ? AND episode_id = ?')
        .all(projectId, 'ep-2'),
    ).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT id FROM closure_world_patch WHERE project_id = ? AND slice_id LIKE 'ep-2:%'",
        )
        .all(projectId),
    ).toEqual([]);

    // ep-1 slices & patches MUST remain 100% untouched
    expect(
      db
        .prepare(
          "SELECT id FROM closure_world_patch WHERE project_id = ? AND slice_id = 'ep-1:t1' ORDER BY id",
        )
        .all(projectId),
    ).toEqual([{ id: 'p-ep1-amend' }, { id: 'p-ep1-derived' }]);

    // Trash manifest MUST contain both ep-2 slices BEFORE patches (FK-safe) and include amendment rows
    const manifestPath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'trash',
      'del_ch2_amend',
      'manifest.json',
    );
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TrashManifest;
    const sliceGroupIdx = manifest.backedUpSqliteRows.findIndex(
      (g) => g.table === 'closure_world_slice',
    );
    const patchGroupIdx = manifest.backedUpSqliteRows.findIndex(
      (g) => g.table === 'closure_world_patch',
    );
    expect(sliceGroupIdx).toBeGreaterThanOrEqual(0);
    expect(patchGroupIdx).toBeGreaterThan(sliceGroupIdx);
    const archivedPatchIds = manifest.backedUpSqliteRows
      .filter((g) => g.table === 'closure_world_patch')
      .flatMap((g) => g.rows.map((r) => String(r.id)))
      .sort();
    expect(archivedPatchIds).toEqual(['p-ep2-amend-mixed', 'p-ep2-amend-only', 'p-ep2-derived']);

    // 2. Restore ch-002 from trash -> atomically restores derived + amendment rows under foreign_keys=ON!
    const restoreRes = await restoreTrashEntry({ projectPath, opId: 'del_ch2_amend' });
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.restored).toBe(true);

    const restoredEp2Patches = db
      .prepare(
        "SELECT id, source, value FROM closure_world_patch WHERE project_id = ? AND slice_id LIKE 'ep-2:%' ORDER BY id",
      )
      .all(projectId) as Array<{ id: string; source: string; value: string }>;
    expect(restoredEp2Patches).toEqual([
      { id: 'p-ep2-amend-mixed', source: 'amendment', value: '"左肩剑伤"' },
      { id: 'p-ep2-amend-only', source: 'amendment', value: '"不入皇城"' },
      { id: 'p-ep2-derived', source: 'derived', value: '80' },
    ]);

    // 3. Same guarantee for executeChapterRollback + restoreTrashEntry
    const rbRes = await executeChapterRollback({
      projectPath,
      chapterId: 'ch-002',
      operationId: 'rb_ch2_amend',
    });
    expect(rbRes.ok).toBe(true);
    expect(
      db
        .prepare(
          "SELECT id FROM closure_world_patch WHERE project_id = ? AND slice_id LIKE 'ep-2:%'",
        )
        .all(projectId),
    ).toEqual([]);

    const restoreRbRes = await restoreTrashEntry({ projectPath, opId: 'rb_ch2_amend' });
    expect(restoreRbRes.ok).toBe(true);
    expect(
      db
        .prepare(
          "SELECT id, source FROM closure_world_patch WHERE project_id = ? AND slice_id LIKE 'ep-2:%' ORDER BY id",
        )
        .all(projectId),
    ).toEqual([
      { id: 'p-ep2-amend-mixed', source: 'amendment' },
      { id: 'p-ep2-amend-only', source: 'amendment' },
      { id: 'p-ep2-derived', source: 'derived' },
    ]);
    // ep-1 still untouched
    expect(
      db
        .prepare(
          "SELECT id FROM closure_world_patch WHERE project_id = ? AND slice_id = 'ep-1:t1' ORDER BY id",
        )
        .all(projectId),
    ).toEqual([{ id: 'p-ep1-amend' }, { id: 'p-ep1-derived' }]);
  });
});
