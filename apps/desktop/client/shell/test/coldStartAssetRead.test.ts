import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  nativeReadContextSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const fixture = vi.hoisted(() => ({ home: '' }));
const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  readNativeReadContext: vi.fn(),
  notifyUI: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home || actual.homedir(),
    default: { ...actual, homedir: () => fixture.home || actual.homedir() },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home || os.tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: mocks.warn, debug: mocks.debug, info: mocks.info, error: mocks.error }),
}));
vi.mock('@closure/shell-core/core/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shell-core/core/toolNotify')>();
  return { ...actual, notifyUI: mocks.notifyUI };
});
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  const { registerNativeDialoguePorts } = await import(
    '@closure/shell-core/core/nativeDialoguePorts'
  );
  const { registerL3RuntimePorts } = await import('@closure/shell-core/core/l3RuntimePorts');
  const nativeDialoguePorts = {
    ...actual.nativeDialoguePorts,
    readNativeReadContext: (...args: unknown[]) => mocks.readNativeReadContext(...args),
  };
  registerNativeDialoguePorts({ readNativeDialoguePorts: () => nativeDialoguePorts as never });
  registerL3RuntimePorts({ nativeDialoguePorts: nativeDialoguePorts as never });
  return { ...actual, nativeDialoguePorts };
});
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({
    resolveModel: () => null,
    resolveSummaryModel: () => null,
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
  }));
});

import { closeDb, getDb, isDbOpen } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../main/ipc/toolExecution';

const SAMPLE_CARDS_YAML = [
  'asset_cards:',
  '  - id: char-xia-zhi',
  '    type: character',
  '    name: 夏栀',
  '    status: active',
  '    summary: 冷静理智的调查记者，追踪失踪案真相',
  '    details:',
  '      role: 女主角',
  '      publicNote: "擅长推理 [ADULT_ONLY]秘密成人段[/ADULT_ONLY] <!-- ADULT_ONLY -->隐藏成人注释<!-- /ADULT_ONLY -->"',
  '      secretKinkField: 仅成人轨可见的敏感细节',
  '  - id: loc-old-harbor',
  '    type: location',
  '    name: 旧港灯塔',
  '    status: active',
  '    summary: 雾夜中的废弃石造灯塔',
  '  - id: char-r18-succubus',
  '    type: character',
  '    name: 夜姬',
  '    status: active',
  '    adultOnly: true',
  '    rating_scope: adult_only',
  '    tags:',
  '      - R18',
  '    summary: 成人轨专属角色设定',
].join('\n');

const SAMPLE_CARD_SCHEMA_JSON = JSON.stringify({
  version: 1,
  customCategories: [],
  customFields: [
    {
      key: 'secretKinkField',
      label: '敏感偏好',
      control: 'text',
      appliesTo: ['character'],
      adultOnly: true,
    },
  ],
});

function makeBoundContext(projectDir: string, pov: NativeReadContext['pov']): NativeReadContext {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath: path.resolve(projectDir),
    sessionId: 'sess-cs-asset',
    workId: 'work-cs-asset',
    originalRequestId: 'req-cs-asset',
    target: { episodeId: 'ep-1', targetOrdinal: 0 },
    presentationOrder: { orderedEpisodeIds: ['ep-1'], witnessSha256: 'a'.repeat(64) },
    h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: pov.kind === 'author' },
    t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    pov,
    provenance: { source: 'manual-chapter', manualActionId: 'act-cs-asset' },
    contextSha256: 'b'.repeat(64),
  });
}

function writeProject(
  dir: string,
  opts: {
    id: string;
    chaptersYaml: string;
    cardsYaml?: string;
    profile?: 'public_serialized' | 'adult_native_r18' | 'dual_track_hybrid';
    withSchema?: boolean;
  },
) {
  mkdirSync(dir, { recursive: true });
  allowPath(dir);
  writeFileSync(
    path.join(dir, 'project.yaml'),
    [
      'schema_version: 2',
      'meta:',
      `  id: "${opts.id}"`,
      '  name: 冷启动设定测试项目',
      '  type: novel',
      '  version: 1',
      '  created_at: "2026-12-15T00:00:00.000Z"',
      '  updated_at: "2026-12-15T00:00:00.000Z"',
      'novel:',
      opts.chaptersYaml,
      ...(opts.cardsYaml ? [opts.cardsYaml] : []),
      'storyboard:',
      '  shots: []',
    ].join('\n'),
    'utf8',
  );
  if (opts.profile) {
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify({ version: 1, bookDistributionProfile: opts.profile }),
      'utf8',
    );
  }
  if (opts.withSchema) {
    const schemaPath = path.join(dir, CARD_SCHEMA_RELATIVE_PATH);
    mkdirSync(path.dirname(schemaPath), { recursive: true });
    writeFileSync(schemaPath, SAMPLE_CARD_SCHEMA_JSON, 'utf8');
  }
}

function writeShardedProject(dir: string, id: string, chaptersYaml: string) {
  mkdirSync(path.join(dir, 'canon'), { recursive: true });
  allowPath(dir);
  writeFileSync(
    path.join(dir, 'project.yaml'),
    [
      'schema_version: 2',
      'canon_layout_version: 2',
      'meta:',
      `  id: "${id}"`,
      '  name: 分片测试项目',
      '  type: novel',
      '  version: 1',
      '  created_at: "2026-12-15T00:00:00.000Z"',
      '  updated_at: "2026-12-15T00:00:00.000Z"',
      'storyboard:',
      '  shots: []',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(path.join(dir, 'canon', 'outline.yaml'), `novel:\n${chaptersYaml}\n`, 'utf8');
  writeFileSync(path.join(dir, 'canon', 'cards.yaml'), SAMPLE_CARDS_YAML, 'utf8');
}

function execTool(
  projectDir: string,
  toolId: string,
  params: Record<string, unknown>,
  reqId?: string,
  sessionId = 'sess-cs',
) {
  return handleToolExecute({
    toolId,
    params,
    projectDir,
    sessionId,
    abort: new AbortController().signal,
    ...(reqId ? { nativeTurnReference: { sessionId, originalRequestId: reqId } } : {}),
  });
}

describe('0-chapter cold-start static asset read (catalog_entries & get_entry)', () => {
  let rootDir = '';
  let coldPublicDir = '';
  let coldR18Dir = '';
  let withChaptersDir = '';
  let sandboxDir = '';
  beforeEach(() => {
    vi.clearAllMocks();
    rootDir = path.join(
      os.tmpdir(),
      `closure-cs-asset-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    fixture.home = path.join(rootDir, 'home');
    mkdirSync(path.join(fixture.home, '.orison', 'data'), { recursive: true });
    coldPublicDir = path.join(rootDir, 'cold-public');
    coldR18Dir = path.join(rootDir, 'cold-r18');
    withChaptersDir = path.join(rootDir, 'with-chapters');
    sandboxDir = path.join(rootDir, 'showcase-sandbox', 'magical-girl-rice-shower');
    writeProject(coldPublicDir, {
      id: 'proj-cs-public',
      chaptersYaml: '  chapters: []',
      cardsYaml: SAMPLE_CARDS_YAML,
      profile: 'public_serialized',
      withSchema: true,
    });
    writeProject(coldR18Dir, {
      id: 'proj-cs-r18',
      chaptersYaml: '  chapters: []',
      cardsYaml: SAMPLE_CARDS_YAML,
      profile: 'adult_native_r18',
      withSchema: true,
    });
    writeProject(withChaptersDir, {
      id: 'proj-with-chapters',
      chaptersYaml: '  chapters:\n    - id: ch-0001\n      title: 第一章\n      sort_order: 0',
      cardsYaml: SAMPLE_CARDS_YAML,
    });
    writeProject(sandboxDir, {
      id: '00000',
      chaptersYaml: '  chapters: []',
      cardsYaml: SAMPLE_CARDS_YAML,
      profile: 'adult_native_r18',
      withSchema: true,
    });
  });
  afterEach(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(rootDir);
  });

  it('reads static cards (single-file & sharded v2) on 0-chapter cold-start and strips adult fields & embedded [ADULT_ONLY] blocks', async () => {
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
    const catalogRes = await execTool(coldPublicDir, 'catalog_entries', { limit: 20 }, 'req-1');
    expect(catalogRes.metadata).toMatchObject({
      ok: true,
      total: 2,
      count: 2,
      coldStartNoChapters: true,
      allowAdult: false,
    });
    expect(catalogRes.output).toContain('char-xia-zhi');
    expect(catalogRes.output).toContain('loc-old-harbor');
    expect(catalogRes.output).not.toContain('char-r18-succubus');
    const entryRes = await execTool(
      coldPublicDir,
      'get_entry',
      { entry_id: 'char-xia-zhi' },
      'req-2',
    );
    expect(entryRes.metadata).toMatchObject({
      ok: true,
      entryId: 'char-xia-zhi',
      coldStartNoChapters: true,
      allowAdult: false,
    });
    const detailBody =
      (entryRes.metadata?.detail as { bodyText?: string } | undefined)?.bodyText ?? '';
    expect(entryRes.output).toContain('擅长推理');
    expect(entryRes.output).not.toContain('secretKinkField');
    expect(entryRes.output).not.toContain('仅成人轨可见的敏感细节');
    expect(detailBody).not.toContain('秘密成人段');
    expect(detailBody).not.toContain('隐藏成人注释');
    expect(entryRes.output).not.toContain('秘密成人段');
    const shardedColdDir = path.join(rootDir, 'sharded-cold');
    writeShardedProject(shardedColdDir, 'proj-sharded-cold', '  chapters: []');
    const shardedGet = await execTool(
      shardedColdDir,
      'get_entry',
      { entry_id: 'char-xia-zhi' },
      'req-3',
    );
    expect(shardedGet.metadata).toMatchObject({ ok: true, entryId: 'char-xia-zhi' });
    expect(shardedGet.output).toContain('夏栀');
  });

  it('enforces all-ages zero existence oracle on adult cards while permitting R18 track reads', async () => {
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'legacy-missing-evidence',
    });
    const blockedGet = await execTool(
      coldPublicDir,
      'get_entry',
      { entry_id: 'char-r18-succubus' },
      'req-t1',
    );
    expect(blockedGet.metadata).toMatchObject({
      ok: false,
      reason: 'entry_not_found',
      entryId: 'char-r18-succubus',
      allowAdult: false,
    });
    expect(blockedGet.output).not.toContain('夜姬');
    const r18Catalog = await execTool(
      coldR18Dir,
      'catalog_entries',
      { entry_type: 'character', limit: 20 },
      'req-t2',
    );
    expect(r18Catalog.metadata).toMatchObject({ ok: true, total: 2, allowAdult: true });
    expect(r18Catalog.output).toContain('char-r18-succubus');
    const r18Entry = await execTool(
      coldR18Dir,
      'get_entry',
      { entry_id: 'char-r18-succubus' },
      'req-t3',
    );
    expect(r18Entry.metadata).toMatchObject({
      ok: true,
      entryId: 'char-r18-succubus',
      allowAdult: true,
    });
    expect(r18Entry.output).toContain('成人轨专属角色设定');
    const r18GeneralCard = await execTool(
      coldR18Dir,
      'get_entry',
      { entry_id: 'char-xia-zhi' },
      'req-t4',
    );
    expect(r18GeneralCard.metadata?.ok).toBe(true);
    expect(r18GeneralCard.output).toContain('仅成人轨可见的敏感细节');
  });

  it('aligns dual_track_hybrid 0-chapter SQLite catalog & get_entry across adult vs public sessionTrackScope', async () => {
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
    const hybridDir = path.join(rootDir, 'cold-hybrid');
    writeProject(hybridDir, {
      id: 'proj-cs-hybrid',
      chaptersYaml: '  chapters: []',
      cardsYaml: SAMPLE_CARDS_YAML,
      profile: 'dual_track_hybrid',
      withSchema: true,
    });
    mkdirSync(path.join(hybridDir, '.closure', 'sessions'), { recursive: true });
    writeFileSync(
      path.join(hybridDir, '.closure', 'sessions', 'sess-pub.meta.json'),
      JSON.stringify({ trackScope: 'public' }),
      'utf8',
    );
    writeFileSync(
      path.join(hybridDir, '.closure', 'sessions', 'sess-adult.meta.json'),
      JSON.stringify({ trackScope: 'adult' }),
      'utf8',
    );
    ensureProject({
      name: '冷启动双轨测试',
      type: 'novel',
      localFingerprint: path.resolve(hybridDir),
      path: path.resolve(hybridDir),
    });
    const pid = getProject(path.resolve(hybridDir))!.projectId;
    const db = getDb();
    const cols = db.prepare('PRAGMA table_info(closure_entry)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'rating_scope'))
      db.exec("ALTER TABLE closure_entry ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'");
    const ins = db.prepare(
      `INSERT INTO closure_entry (entry_id,project_id,entry_type,source_kind,name,body_text,visibility,summary_text,status,rating_scope)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    const xiaZhiBody = JSON.stringify({
      id: 'char-xia-zhi',
      type: 'character',
      name: '夏栀',
      status: 'active',
      details: { publicNote: '擅长推理', secretKinkField: '仅成人轨可见的敏感细节' },
    });
    ins.run(
      'char-xia-zhi',
      pid,
      'character',
      'setting_card',
      '夏栀',
      xiaZhiBody,
      'known',
      '调查记者',
      'active',
      'general',
    );
    ins.run(
      'char-r18-succubus',
      pid,
      'character',
      'setting_card',
      '夜姬',
      JSON.stringify({ id: 'char-r18-succubus', type: 'character', name: '夜姬', adultOnly: true }),
      'known',
      '成人轨专属角色设定',
      'active',
      'adult_only',
    );
    const pubCat = await execTool(
      hybridDir,
      'catalog_entries',
      { limit: 20 },
      'req-h1',
      'sess-pub',
    );
    expect(pubCat.metadata).toMatchObject({ ok: true, total: 1, allowAdult: false });
    expect(pubCat.output).toContain('char-xia-zhi');
    expect(pubCat.output).not.toContain('char-r18-succubus');
    const pubAdultGet = await execTool(
      hybridDir,
      'get_entry',
      { entry_id: 'char-r18-succubus' },
      'req-h2',
      'sess-pub',
    );
    expect(pubAdultGet.metadata).toMatchObject({
      ok: false,
      reason: 'entry_not_found',
      allowAdult: false,
    });
    const adultCat = await execTool(
      hybridDir,
      'catalog_entries',
      { limit: 20 },
      'req-h3',
      'sess-adult',
    );
    expect(adultCat.metadata).toMatchObject({ ok: true, total: 2, allowAdult: true });
    expect(adultCat.output).toContain('char-r18-succubus');
    const adultGeneralGet = await execTool(
      hybridDir,
      'get_entry',
      { entry_id: 'char-xia-zhi' },
      'req-h4',
      'sess-adult',
    );
    expect(adultGeneralGet.metadata).toMatchObject({ ok: true, allowAdult: true });
    expect(adultGeneralGet.output).toContain('仅成人轨可见的敏感细节');
  });

  it('keeps 00000 showcase sandbox pure read-only, zero DB side effects, and Fail-Closed all-ages', async () => {
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
    const dbOpenBefore = isDbOpen();
    const catalogRes = await execTool(sandboxDir, 'catalog_entries', { limit: 20 }, 'req-sb1');
    expect(catalogRes.metadata).toMatchObject({ ok: true, total: 2, allowAdult: false });
    expect(catalogRes.output).toContain('char-xia-zhi');
    expect(catalogRes.output).not.toContain('char-r18-succubus');
    const blockedAdult = await execTool(
      sandboxDir,
      'get_entry',
      { entry_id: 'char-r18-succubus' },
      'req-sb2',
    );
    expect(blockedAdult.metadata).toMatchObject({
      ok: false,
      reason: 'entry_not_found',
      allowAdult: false,
    });
    expect(isDbOpen()).toBe(dbOpenBefore);
  });

  it('still refuses >=1-chapter projects (single-file & sharded v2), source-changed drift, real faults, and non-author POV', async () => {
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
    for (const [toolId, params] of [
      ['catalog_entries', { limit: 20 }],
      ['get_entry', { entry_id: 'char-xia-zhi' }],
    ] as const) {
      const res = await execTool(withChaptersDir, toolId, { ...params }, `req-ch-${toolId}`);
      expect(res.metadata).toMatchObject({
        ok: false,
        reason: 'read-context-unavailable:ancestor-unavailable',
        readContextStatus: 'unavailable',
        coldStartNoChapters: false,
        scopePending: true,
      });
      expect(res.output).not.toContain('夏栀');
    }
    const shardedChaptersDir = path.join(rootDir, 'sharded-chapters');
    writeShardedProject(
      shardedChaptersDir,
      'proj-sharded-ch',
      '  chapters:\n    - id: ch-0001\n      title: 第一章\n      sort_order: 0',
    );
    const shardedBlocked = await execTool(
      shardedChaptersDir,
      'catalog_entries',
      { limit: 20 },
      'req-sharded-ch',
    );
    expect(shardedBlocked.metadata).toMatchObject({
      ok: false,
      readContextStatus: 'unavailable',
      coldStartNoChapters: false,
      scopePending: true,
    });
    mocks.readNativeReadContext.mockResolvedValue({
      status: 'unavailable',
      reason: 'source-changed',
    });
    for (const [toolId, params] of [
      ['catalog_entries', { limit: 20 }],
      ['get_entry', { entry_id: 'char-xia-zhi' }],
    ] as const) {
      const driftRes = await execTool(coldPublicDir, toolId, { ...params }, `req-drift-${toolId}`);
      expect(driftRes.metadata).toMatchObject({
        ok: false,
        reason: 'read-context-unavailable:source-changed',
        readContextStatus: 'unavailable',
      });
    }
    mocks.readNativeReadContext.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'producer-unavailable',
    });
    expect(
      (await execTool(coldPublicDir, 'catalog_entries', {}, 'req-fault-1')).metadata,
    ).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:producer-unavailable',
      coldStartNoChapters: false,
    });
    expect(
      (await execTool(withChaptersDir, 'get_entry', { entry_id: 'char-xia-zhi' })).metadata,
    ).toMatchObject({
      ok: false,
      reason: 'read-context-original-required',
      coldStartNoChapters: false,
    });
    expect(
      (await execTool(coldPublicDir, 'get_entry', { entry_id: 'char-xia-zhi' })).metadata,
    ).toMatchObject({
      ok: true,
      coldStartNoChapters: true,
    });
    for (const pov of [
      { kind: 'character' as const, subjectId: 'char-xia-zhi' },
      { kind: 'reader' as const },
    ]) {
      mocks.readNativeReadContext.mockResolvedValue({
        status: 'qualified',
        context: makeBoundContext(coldPublicDir, pov),
      });
      for (const [toolId, params] of [
        ['catalog_entries', {}],
        ['get_entry', { entry_id: 'char-xia-zhi' }],
      ] as const) {
        const denied = await execTool(
          coldPublicDir,
          toolId,
          { ...params },
          `req-pov-${pov.kind}-${toolId}`,
        );
        expect(denied.metadata?.ok).toBe(false);
        expect(denied.output).not.toContain('夏栀');
      }
    }
  });
});
