import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deconStylePayloadSchema,
  type DeconStyleExemplarPack,
  type Material,
  type ProjectStyleExemplarLibrary,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-style-exemplar-ipc',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME, isPackaged: false },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateText: vi.fn(),
  generateEmbeddings: vi.fn(),
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return { ...actual, resolveTaskModel: vi.fn(), assignmentThinkingControl: vi.fn() };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  deleteDeconProductsByMaterial,
  upsertDeconProduct,
  upsertDeconReport,
} from '@closure/storage-engine/db/closure-decon';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import { createDeconJob } from '../main/decon/deconJob';
import { allowWritableProjectRoot } from '@closure/shell-core/core/pathGuard';
import { composeDerivedText } from '../main/ipc/toolHandlers/materialIngest';
import {
  DEFAULT_TERM_REGEX_CHUNK_SIZE,
  compileChunkedTermRegexes,
  findIntersectingBlockRange,
  mapBlocksToChapterIndex,
  mapChaptersToBlockRanges,
} from '@closure/shell-core/core/materialParagraphMap';
import { confirmProjectWritingStyleSync } from '../main/ipc/toolHandlers/styleConfirmationSync';
import {
  createStyleExemplarHandlers,
  registerStyleExemplarIpc,
  STYLE_EXEMPLARS_LOAD_CHANNEL,
  STYLE_EXEMPLARS_MUTATE_CHANNEL,
} from '../main/ipc/styleExemplarIpc';
import { loadActiveProjectStyleExemplarState } from '../main/ipc/preWriteStyleContextBridge';
import type { DomainActionContext } from '../main/security/domainAction';
import { isMainProcessInternalEvent } from '../main/security/guardedIpc';

const NOW = new Date('2026-12-20T09:00:00.000Z');
const PROJECT_DIR = path.join(TEST_HOME, 'projects', 'book-00001');
const SHOWCASE_DIR = path.join(TEST_HOME, 'showcase-sandbox', 'magical-girl-rice-shower');
const MAT_GEN_ID = 'mat-112233445566';
const MAT_ADULT_ID = 'mat-aabbccddeeff';
const MAT_OTHER_PROJ_ID = 'mat-998877665544';
const HASH = 'sha256:' + 'b'.repeat(64);

const LONG_PARA_1 =
  '雨声敲打着青瓦屋檐，沈砚推开半掩的木门，冷风卷着湿气扑面而来。他停在门槛前，目光扫过院中枯井与熄灭的石灯，指腹轻轻按住袖中旧印。'.repeat(
    2,
  );
const LONG_PARA_2 =
  '“你来晚了。”林栀站在廊下阴影里，声音不高，却把庭院的寂静切开一道缝。她手里捏着那封未拆的信，封口火漆印着天枢阁的残月徽记。'.repeat(
    2,
  );
const BODY_1 = `${LONG_PARA_1}\n\n${LONG_PARA_2}`;
const COMPOSED = composeDerivedText(
  BODY_1,
  [{ start: 0, end: BODY_1.length, title: '第1章 雨夜' }],
  'regex',
  'high',
);
const FIXTURE = {
  text: COMPOSED.derived,
  chapters: COMPOSED.spans.map((s, idx) => ({
    index: idx,
    title: '第1章 雨夜',
    charStart: s.charStart,
    charEnd: s.charEnd,
    paraStart: 0,
    paraEnd: 0,
    confidence: 'high' as const,
    method: 'regex' as const,
  })),
};
const DERIVED_HASH = 'sha256:' + createHash('sha256').update(FIXTURE.text, 'utf-8').digest('hex');

function makeMaterial(id: string, opts: Partial<Material> = {}): Material {
  return {
    materialId: id,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: id === MAT_ADULT_ID ? '限制级样本' : '全龄样本',
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: `${id}.txt`,
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: NOW.toISOString(),
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: FIXTURE.text.length,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: FIXTURE.chapters,
    chunkSpans: [],
    contentHash: HASH,
    status: 'ready',
    ...opts,
  };
}

function makePack(
  materialId: string,
  jobId: string,
  ratingScope: 'general' | 'adult_only',
): DeconStyleExemplarPack {
  return {
    schemaVersion: 1,
    mode: 'style_only',
    bookTitle: ratingScope === 'adult_only' ? '限制级样本' : '全龄样本',
    materialId,
    materialRef: `global:${materialId}`,
    sourceJobId: jobId,
    ratingScope,
    exemplars: [
      {
        id: 'ex-1',
        sceneType: 'opening_hook',
        secondarySceneTypes: [],
        moodTags: ['冷峻'],
        title: '雨夜推门',
        excerptText: LONG_PARA_1,
        charCount: LONG_PARA_1.length,
        score: 90,
        pinned: true,
        excluded: false,
        origin: 'decon_auto',
        chapterLabel: '第1章 雨夜',
        sourceAnchor: {
          chapterIndex: 0,
          charStart: 0,
          charEnd: LONG_PARA_1.length,
          paraStart: 0,
          paraEnd: 1,
        },
        ratingScope,
      },
    ],
    sourceProperNouns: [{ term: '沈砚', type: 'person', frequency: 8 }],
    prohibitions: [],
    extractedAt: NOW.toISOString(),
  };
}

function makeCtx(overrides: Partial<DomainActionContext> = {}): DomainActionContext {
  return {
    channel: STYLE_EXEMPLARS_LOAD_CHANNEL,
    event: {} as IpcMainInvokeEvent,
    projectPath: PROJECT_DIR,
    projectId: '00001',
    isShowcaseSandbox: false,
    ratingTrack: undefined,
    allowAdult: false,
    ...overrides,
  };
}

const jobDeps = {
  readCurrentFingerprints: () => ({ materialContentHash: HASH, derivedHash: DERIVED_HASH }),
  now: () => NOW,
};

let dbReady = false;
let owner: BoundTestGlobalMaterialOwner | undefined;
let genJobId = '';
let adultJobId = '';

beforeAll(async () => {
  try {
    getDb();
    dbReady = true;
    owner = await bindTestGlobalMaterialOwner(TEST_HOME);
  } catch {
    dbReady = false;
  }
});

beforeEach(() => {
  rmBestEffort(PROJECT_DIR);
  mkdirSync(path.join(PROJECT_DIR, 'settings'), { recursive: true });
  allowWritableProjectRoot(PROJECT_DIR);
  writeFileSync(
    path.join(PROJECT_DIR, 'project.yaml'),
    'meta:\n  id: "00001"\n  title: "测试书"\n',
    'utf-8',
  );
  if (!dbReady) return;
  deleteDeconProductsByMaterial(MAT_GEN_ID);
  deleteDeconProductsByMaterial(MAT_ADULT_ID);
  getDb().prepare('DELETE FROM closure_decon_job').run();
  getDb().prepare('DELETE FROM closure_material').run();

  const genMat = makeMaterial(MAT_GEN_ID, { ratingScope: 'general' });
  const adultMat = makeMaterial(MAT_ADULT_ID, { ratingScope: 'adult_only' });
  const otherProjMat = makeMaterial(MAT_OTHER_PROJ_ID, {
    scope: 'project',
    projectId: '00002',
    ratingScope: 'general',
  });
  upsertMaterialRow(genMat);
  upsertMaterialRow(adultMat);
  upsertMaterialRow(otherProjMat);

  const g = createDeconJob(
    { materialId: MAT_GEN_ID, tier: 'coarse', dimensions: ['style_exemplars'] },
    jobDeps,
  );
  const a = createDeconJob(
    { materialId: MAT_ADULT_ID, tier: 'coarse', dimensions: ['style_exemplars'] },
    jobDeps,
  );
  if (!g.ok || !a.ok) throw new Error('failed to create fixture jobs');
  genJobId = g.job.jobId;
  adultJobId = a.job.jobId;

  const genPack = makePack(MAT_GEN_ID, genJobId, 'general');
  const adultPack = makePack(MAT_ADULT_ID, adultJobId, 'adult_only');
  upsertDeconProduct({
    jobId: genJobId,
    pass: 'p4:style',
    unit: 'all',
    payload: deconStylePayloadSchema.parse({
      sections: {
        stats: '- 均句：20',
        excerpt: `\`\`\`text\n${LONG_PARA_1}\n\`\`\``,
        appendix: '来源：全龄样本',
      },
      excerptAnchors: [
        { chapterIndex: 0, charStart: 0, charEnd: LONG_PARA_1.length, paraStart: 0, paraEnd: 1 },
      ],
      bookTitle: '全龄样本',
      materialId: MAT_GEN_ID,
      exemplarPack: genPack,
    }),
    updatedAt: NOW.toISOString(),
  });
  upsertDeconProduct({
    jobId: adultJobId,
    pass: 'p4:style',
    unit: 'all',
    payload: deconStylePayloadSchema.parse({
      sections: {
        stats: '- 均句：20',
        excerpt: `\`\`\`text\n${LONG_PARA_1}\n\`\`\``,
        appendix: '来源：限制级样本',
      },
      excerptAnchors: [
        { chapterIndex: 0, charStart: 0, charEnd: LONG_PARA_1.length, paraStart: 0, paraEnd: 1 },
      ],
      bookTitle: '限制级样本',
      materialId: MAT_ADULT_ID,
      exemplarPack: adultPack,
    }),
    updatedAt: NOW.toISOString(),
  });
});

afterAll(async () => {
  await owner?.close();
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
});

describe('confirmProjectWritingStyleSync', () => {
  it('short-circuits silently on 00000 showcase sandbox and preserves invalid JSON untouched', async () => {
    const showcaseRes = await confirmProjectWritingStyleSync(SHOWCASE_DIR);
    expect(showcaseRes.ok).toBe(true);
    expect(showcaseRes.skippedShowcase).toBe(true);
    expect(existsSync(path.join(SHOWCASE_DIR, 'settings', 'writing-rules.json'))).toBe(false);

    const rulesPath = path.join(PROJECT_DIR, 'settings', 'writing-rules.json');
    writeFileSync(rulesPath, '{not-valid-json', 'utf-8');
    const badRes = await confirmProjectWritingStyleSync(PROJECT_DIR);
    expect(badRes.ok).toBe(false);
    expect(readFileSync(rulesPath, 'utf-8')).toBe('{not-valid-json');
  });
});

describe('styleExemplarIpc load/mutate & dual-track security', () => {
  it('covers all 4 load modes and enforces cross-project isolation + adult fail-closed', () => {
    if (!dbReady) return;
    const handlers = createStyleExemplarHandlers({
      readDerivedText: () => FIXTURE.text,
      nowIso: () => NOW.toISOString(),
      jobDeps,
    });

    // project (empty)
    const emptyProj = handlers.load({ mode: 'project', projectPath: PROJECT_DIR }, makeCtx());
    expect(emptyProj).toMatchObject({ ok: true, library: null, hiddenByTrack: false });

    // decon_job (general allowed, adult hidden with zero leak)
    const genDecon = handlers.load(
      { mode: 'decon_job', projectPath: PROJECT_DIR, jobId: genJobId },
      makeCtx(),
    );
    expect(genDecon.ok).toBe(true);
    expect(genDecon.exemplarPack?.exemplars.length).toBe(1);
    const hiddenDecon = handlers.load(
      { mode: 'decon_job', projectPath: PROJECT_DIR, jobId: adultJobId },
      makeCtx(),
    );
    expect(hiddenDecon).toEqual({ ok: true, exemplarPack: null, hiddenByTrack: true });

    // material_chapters & material_chapter_paragraphs
    const chapters = handlers.load(
      { mode: 'material_chapters', projectPath: PROJECT_DIR, materialRef: `global:${MAT_GEN_ID}` },
      makeCtx(),
    );
    expect(chapters.ok).toBe(true);
    expect(chapters.chapters?.length).toBe(1);
    const paras = handlers.load(
      {
        mode: 'material_chapter_paragraphs',
        projectPath: PROJECT_DIR,
        materialRef: `global:${MAT_GEN_ID}`,
        chapterIndex: 0,
      },
      makeCtx(),
    );
    expect(paras.ok).toBe(true);
    expect(paras.paragraphs?.length).toBeGreaterThanOrEqual(2);

    // cross-project material denied
    const cross = handlers.load(
      {
        mode: 'material_chapters',
        projectPath: PROJECT_DIR,
        materialRef: `project:00002:${MAT_OTHER_PROJ_ID}`,
      },
      makeCtx(),
    );
    expect(cross).toEqual({ ok: false, error: 'cross-project-material-forbidden' });

    // adult material denied on all-ages track (with hiddenByTrack: true)
    const adultMatDenied = handlers.load(
      {
        mode: 'material_chapters',
        projectPath: PROJECT_DIR,
        materialRef: `global:${MAT_ADULT_ID}`,
      },
      makeCtx(),
    );
    expect(adultMatDenied).toEqual({
      ok: false,
      hiddenByTrack: true,
      error: 'adult-material-forbidden-on-all-ages-track',
    });
  });

  it('covers all 4 mutate actions, projects style.md preserving manual sections, syncs styleConfirmed=true, and hides adult lib', async () => {
    if (!dbReady) return;
    const handlers = createStyleExemplarHandlers({
      readDerivedText: () => FIXTURE.text,
      nowIso: () => NOW.toISOString(),
      jobDeps,
    });
    const styleMdPath = path.join(PROJECT_DIR, 'settings', 'style.md');
    writeFileSync(styleMdPath, '# 风格卡片\n\n## 自定义手写节\n作者手写内容保留。\n', 'utf-8');

    // bind_from_decon denied for adult on all-ages project before any disk write
    const deniedBind = await handlers.mutate(
      { action: 'bind_from_decon', projectPath: PROJECT_DIR, jobId: adultJobId },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL }),
    );
    expect(deniedBind).toEqual({
      ok: false,
      error: 'adult-material-forbidden-on-all-ages-track',
    });
    expect(existsSync(path.join(PROJECT_DIR, 'settings', 'style-exemplars.json'))).toBe(false);

    // bind_from_decon succeeds for general
    const bound = await handlers.mutate(
      {
        action: 'bind_from_decon',
        projectPath: PROJECT_DIR,
        jobId: genJobId,
        densityTier: 'standard',
      },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL }),
    );
    expect(bound.ok).toBe(true);
    expect(bound.styleConfirmed).toBe(true);
    const rulesAfter = JSON.parse(
      readFileSync(path.join(PROJECT_DIR, 'settings', 'writing-rules.json'), 'utf-8'),
    ) as { styleConfirmed: boolean };
    expect(rulesAfter.styleConfirmed).toBe(true);
    const projectedStyle = readFileSync(styleMdPath, 'utf-8');
    expect(projectedStyle).toContain('自定义手写节');
    expect(projectedStyle).toContain('作者手写内容保留');

    // pick_material_passage to project
    const picked = await handlers.mutate(
      {
        action: 'pick_material_passage',
        projectPath: PROJECT_DIR,
        target: 'project',
        materialRef: `global:${MAT_GEN_ID}`,
        chapterIndex: 0,
        paraStart: 1,
        paraEnd: 1,
        sceneType: 'daily_dialogue',
        title: '廊下对白',
      },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL }),
    );
    expect(picked.ok).toBe(true);
    expect(picked.library?.exemplars.some((e) => e.title === '廊下对白')).toBe(true);

    // mutate_decon_exemplars
    const mutatedDecon = await handlers.mutate(
      {
        action: 'mutate_decon_exemplars',
        projectPath: PROJECT_DIR,
        jobId: genJobId,
        exemplars: [{ ...bound.library!.exemplars[0]!, pinned: false, title: '改名范段' }],
      },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL }),
    );
    expect(mutatedDecon.ok).toBe(true);
    expect(mutatedDecon.exemplarPack?.exemplars[0]?.title).toBe('改名范段');

    // save & read-side track hiding + stripStructuredRestrictedBlocks sanitization
    const mixedLib: ProjectStyleExemplarLibrary = {
      ...bound.library!,
      exemplars: [
        {
          ...bound.library!.exemplars[0]!,
          excerptText: `${LONG_PARA_1}\n<!-- adult_only_start -->\n敏感正文\n<!-- adult_only_end -->`,
        },
        { ...bound.library!.exemplars[0]!, id: 'ex-adult', ratingScope: 'adult_only' },
      ],
    };
    const saved = await handlers.mutate(
      { action: 'save', projectPath: PROJECT_DIR, library: mixedLib },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL }),
    );
    expect(saved.ok).toBe(true);
    const activeState = loadActiveProjectStyleExemplarState(PROJECT_DIR, false);
    expect(activeState.hasActiveStyleExemplars).toBe(true);
    expect(activeState.library?.exemplars.length).toBe(1);
    expect(activeState.library?.exemplars[0]?.excerptText).not.toContain('敏感正文');
  });

  it('enforces P0-1/P0-2 regressions: load without projectPath through real registrar + fail-closed writes', async () => {
    if (!dbReady) return;
    const registered = new Map<string, (e: unknown, ...a: unknown[]) => Promise<unknown>>();
    const fakeIpc = {
      handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => Promise<unknown>) => {
        registered.set(ch, fn);
      },
    };
    const mainFrame = { routingId: 1, url: 'file:///app/index.html', isDestroyed: () => false };
    const fakeEvent = {
      sender: { id: 1, isDestroyed: () => false, mainFrame },
      senderFrame: mainFrame,
    };
    expect(typeof isMainProcessInternalEvent).toBe('function');
    registerStyleExemplarIpc({
      registrarDefaults: {
        ipc: fakeIpc as never,
        sandboxEnforcer: () => {},
        resolveRatingTrack: () => ({
          track: 'all_ages',
          allowAdult: false,
          ratingScope: 'general',
          source: 'fail_closed',
        }),
      },
      deps: { readDerivedText: () => FIXTURE.text, nowIso: () => NOW.toISOString(), jobDeps },
    });
    const loadFn = registered.get(STYLE_EXEMPLARS_LOAD_CHANNEL)!;
    const globalLoadRes = (await loadFn(fakeEvent, {
      mode: 'decon_job',
      jobId: genJobId,
    })) as { ok: boolean; exemplarPack?: { exemplars: unknown[] } };
    expect(globalLoadRes.ok).toBe(true);
    expect(globalLoadRes.exemplarPack?.exemplars.length).toBe(1);

    const handlers = createStyleExemplarHandlers({
      readDerivedText: () => FIXTURE.text,
      nowIso: () => NOW.toISOString(),
      jobDeps,
    });
    // pick_material_passage targeting adult decon job via general material fails closed
    const pickAdultJob = await handlers.mutate(
      {
        action: 'pick_material_passage',
        projectPath: PROJECT_DIR,
        target: 'decon_job',
        jobId: adultJobId,
        materialRef: `global:${MAT_GEN_ID}`,
        chapterIndex: 0,
        paraStart: 0,
        paraEnd: 0,
        sceneType: 'opening_hook',
      },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL }),
    );
    expect(pickAdultJob).toEqual({
      ok: false,
      error: 'adult-material-forbidden-on-all-ages-track',
    });

    // mutate_decon_exemplars rejects adult-only item list on all-ages track
    const mutateAdultOnly = await handlers.mutate(
      {
        action: 'mutate_decon_exemplars',
        projectPath: PROJECT_DIR,
        jobId: genJobId,
        exemplars: [
          {
            id: 'ex-adult-only',
            sceneType: 'opening_hook',
            secondarySceneTypes: [],
            moodTags: [],
            title: '限制段',
            excerptText: LONG_PARA_1,
            charCount: LONG_PARA_1.length,
            score: 80,
            pinned: false,
            excluded: false,
            origin: 'decon_auto',
            ratingScope: 'adult_only',
          },
        ],
      },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL }),
    );
    expect(mutateAdultOnly).toEqual({
      ok: false,
      error: 'adult-material-forbidden-on-all-ages-track',
    });

    // pick_material_passage targeting project refuses to mutate an existing adult_only library
    const libPath = path.join(PROJECT_DIR, 'settings', 'style-exemplars.json');
    const adultLib: ProjectStyleExemplarLibrary = {
      schemaVersion: 1,
      enabled: true,
      muteAbstractStyleRules: true,
      densityTier: 'deep',
      ratingScope: 'adult_only',
      exemplars: [],
      prohibitions: [],
      sourceProperNouns: [],
      updatedAt: NOW.toISOString(),
    };
    writeFileSync(libPath, JSON.stringify(adultLib, null, 2), 'utf-8');
    const pickIntoAdultProjLib = await handlers.mutate(
      {
        action: 'pick_material_passage',
        projectPath: PROJECT_DIR,
        target: 'project',
        materialRef: `global:${MAT_GEN_ID}`,
        chapterIndex: 0,
        paraStart: 0,
        paraEnd: 0,
        sceneType: 'opening_hook',
      },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL }),
    );
    expect(pickIntoAdultProjLib).toEqual({
      ok: false,
      error: 'adult-material-forbidden-on-all-ages-track',
    });
    expect(JSON.parse(readFileSync(libPath, 'utf-8')).ratingScope).toBe('adult_only');
  });
});

describe('materialParagraphMap primitives & 1500-chapter material_chapters parity', () => {
  it('handles half-open boundaries, shared boundaries, overlaps, and non-monotonic fallback', () => {
    const blocks = [
      { start: 0, end: 10 },
      { start: 12, end: 25 },
      { start: 30, end: 40 },
    ];
    expect(findIntersectingBlockRange([], 0, 10)).toBeNull();
    expect(findIntersectingBlockRange(blocks, 10, 10)).toBeNull();
    expect(findIntersectingBlockRange(blocks, 10, 12)).toBeNull();
    expect(findIntersectingBlockRange(blocks, 0, 10)).toEqual({ first: 0, last: 0, count: 1 });
    expect(findIntersectingBlockRange(blocks, 5, 15)).toEqual({ first: 0, last: 1, count: 2 });
    expect(findIntersectingBlockRange(blocks, 12, 30)).toEqual({ first: 1, last: 1, count: 1 });
    expect(findIntersectingBlockRange(blocks, 0, 50)).toEqual({ first: 0, last: 2, count: 3 });

    const chapters = [
      { charStart: 0, charEnd: 15 },
      { charStart: 15, charEnd: 28 },
      { charStart: 28, charEnd: 29 },
      { charStart: 29, charEnd: 40 },
    ];
    expect(mapChaptersToBlockRanges(blocks, chapters)).toEqual([
      { first: 0, last: 1, count: 2 },
      { first: 1, last: 1, count: 1 },
      null,
      { first: 2, last: 2, count: 1 },
    ]);
    expect(mapBlocksToChapterIndex(blocks, chapters)).toEqual([0, 0, 3]);

    // Overlapping chapters: first intersecting chapter wins
    const overlapChapters = [
      { charStart: 0, charEnd: 20 },
      { charStart: 10, charEnd: 35 },
    ];
    expect(mapChaptersToBlockRanges(blocks, overlapChapters)).toEqual([
      { first: 0, last: 1, count: 2 },
      { first: 1, last: 2, count: 2 },
    ]);
    expect(mapBlocksToChapterIndex(blocks, overlapChapters)).toEqual([0, 0, 1]);

    // Non-monotonic blocks fallback matches brute force
    const unsortedBlocks = [
      { start: 30, end: 40 },
      { start: 0, end: 10 },
      { start: 12, end: 25 },
    ];
    expect(findIntersectingBlockRange(unsortedBlocks, 5, 15)).toEqual({
      first: 1,
      last: 2,
      count: 2,
    });
    expect(mapChaptersToBlockRanges(unsortedBlocks, chapters)).toEqual([
      { first: 1, last: 2, count: 2 },
      { first: 2, last: 2, count: 1 },
      null,
      { first: 0, last: 0, count: 1 },
    ]);
    expect(mapBlocksToChapterIndex(unsortedBlocks, chapters)).toEqual([3, 0, 0]);

    // Non-monotonic chapters fallback
    const unsortedChapters = [
      { charStart: 29, charEnd: 40 },
      { charStart: 0, charEnd: 15 },
    ];
    expect(mapChaptersToBlockRanges(blocks, unsortedChapters)).toEqual([
      { first: 2, last: 2, count: 1 },
      { first: 0, last: 1, count: 2 },
    ]);
    expect(mapBlocksToChapterIndex(blocks, unsortedChapters)).toEqual([1, 1, 0]);

    // Non-monotonic blocks with a non-intersecting hole: count excludes the hole
    const holedBlocks = [
      { start: 0, end: 10 },
      { start: 50, end: 60 },
      { start: 20, end: 30 },
    ];
    expect(findIntersectingBlockRange(holedBlocks, 5, 35)).toEqual({
      first: 0,
      last: 2,
      count: 2,
    });

    // Mutable mid-array mutation must not hit stale cache
    const mutable = [
      { start: 0, end: 10 },
      { start: 12, end: 20 },
      { start: 25, end: 35 },
    ];
    expect(findIntersectingBlockRange(mutable, 11, 21)).toEqual({ first: 1, last: 1, count: 1 });
    mutable[1] = { start: 40, end: 50 };
    expect(findIntersectingBlockRange(mutable, 11, 21)).toBeNull();
    expect(findIntersectingBlockRange(mutable, 42, 48)).toEqual({ first: 1, last: 1, count: 1 });

    // Frozen array path
    const frozen = Object.freeze([
      { start: 0, end: 10 },
      { start: 15, end: 25 },
    ]);
    expect(findIntersectingBlockRange(frozen, 5, 20)).toEqual({ first: 0, last: 1, count: 2 });

    // mapBlocksToChapterIndex skips zero-width empty chapters
    const withEmptyChapters = [
      { charStart: 5, charEnd: 5 },
      { charStart: 0, charEnd: 12 },
      { charStart: 20, charEnd: 20 },
      { charStart: 12, charEnd: 30 },
    ];
    expect(mapBlocksToChapterIndex(blocks, withEmptyChapters)).toEqual([1, 3, null]);
    expect(mapBlocksToChapterIndex(blocks, [...withEmptyChapters].reverse())).toEqual([2, 0, null]);
    expect(DEFAULT_TERM_REGEX_CHUNK_SIZE).toBe(180);
  });

  it('compiles deduped, length-desc, escaped, case-sensitive chunked regexes', () => {
    expect(compileChunkedTermRegexes([])).toEqual([]);
    expect(compileChunkedTermRegexes(['', ''])).toEqual([]);
    const regexes = compileChunkedTermRegexes(['青云', '青云观', '青云', '', 'a.b[0]+(c)?*'], 2);
    expect(regexes).toHaveLength(2);
    expect(regexes[0]!.flags).toBe('');
    expect(regexes[0]!.source.startsWith('a\\.b\\[0\\]\\+\\(c\\)\\?\\*')).toBe(true);
    expect(regexes[0]!.test('a.b[0]+(c)?*')).toBe(true);
    expect(regexes[0]!.test('axb0c')).toBe(false);
    expect(regexes[0]!.test('A.B[0]+(C)?*')).toBe(false);
    expect(regexes[1]!.source).toBe('青云');
    expect(regexes[1]!.test('青云观')).toBe(true);

    const many = Array.from({ length: 400 }, (_, i) => `词${i}`);
    expect(compileChunkedTermRegexes(many)).toHaveLength(3);
  });

  it('loads 1,500-chapter material_chapters in milliseconds with 100% count parity', () => {
    if (!dbReady) return;
    const chapterCount = 1500;
    const paraA = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥。';
    const paraB = '风声穿过长街与旧巷，灯火一盏接一盏熄灭在夜色里。';
    const parts: string[] = [];
    const chapters: Material['chapters'] = [];
    let offset = 0;
    for (let i = 0; i < chapterCount; i += 1) {
      const marker = `<!-- mat-chapter: index=${i} title="第${i + 1}章" method=regex confidence=high -->\n\n`;
      const body =
        i % 3 === 0 ? `${paraA}\n\n${paraB}\n\n${paraA}\n\n` : `${paraA}\n\n${paraB}\n\n`;
      const charStart = offset + marker.length;
      const charEnd = charStart + body.length;
      parts.push(marker, body);
      chapters.push({
        index: i,
        title: `第${i + 1}章`,
        charStart,
        charEnd,
        paraStart: 0,
        paraEnd: 0,
        confidence: 'high',
        method: 'regex',
      });
      offset = charEnd;
    }
    const bigText = parts.join('');
    const bigId = 'mat-150015001500';
    upsertMaterialRow(
      makeMaterial(bigId, {
        name: '一千五百章合成大书',
        chapters,
        quality: {
          ok: true,
          scanned: false,
          nonUtf8: false,
          parseNotes: [],
          charCount: bigText.length,
          chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
        },
      }),
    );
    const handlers = createStyleExemplarHandlers({
      readDerivedText: () => bigText,
      nowIso: () => NOW.toISOString(),
      jobDeps,
    });
    const t0 = performance.now();
    const res = handlers.load(
      { mode: 'material_chapters', projectPath: PROJECT_DIR, materialRef: `global:${bigId}` },
      makeCtx(),
    );
    const elapsedMs = performance.now() - t0;
    expect(res.ok).toBe(true);
    expect(res.chapters).toHaveLength(chapterCount);
    expect(elapsedMs).toBeLessThan(1000);
    for (let i = 0; i < chapterCount; i += 1) {
      const expected = i % 3 === 0 ? 3 : 2;
      expect(res.chapters![i]!.paragraphCount).toBe(expected);
    }
  });

  it('promotes an authoritative scene_annotation excerpt and rejects adult_only on all-ages track', async () => {
    if (!dbReady) return;
    const genMat = makeMaterial('mat-223344556677', { ratingScope: 'general' });
    const adultMat = makeMaterial('mat-887766554433', { ratingScope: 'adult_only' });
    upsertMaterialRow(genMat);
    upsertMaterialRow(adultMat);
    const createdGen = createDeconJob({ materialId: genMat.materialId, tier: 'coarse' }, jobDeps);
    const createdAdult = createDeconJob(
      { materialId: adultMat.materialId, tier: 'coarse' },
      jobDeps,
    );
    if (!createdGen.ok || !createdAdult.ok) {
      throw new Error(
        `expected decon jobs created: ${JSON.stringify({ gen: createdGen, adult: createdAdult })}`,
      );
    }
    const anchor = {
      chapterIndex: 0,
      charStart: FIXTURE.chapters[0]!.charStart,
      charEnd: FIXTURE.chapters[0]!.charEnd,
      paraStart: 0,
      paraEnd: 2,
    };
    expect(
      upsertDeconReport({
        jobId: createdGen.job.jobId,
        kind: 'scene_annotation',
        unit: 'scene:0',
        contentMd: '雨夜交锋名场面。',
        anchors: [anchor],
        dimension: null,
        updatedAt: NOW.toISOString(),
      }),
    ).toBe(true);
    expect(
      upsertDeconReport({
        jobId: createdAdult.job.jobId,
        kind: 'scene_annotation',
        unit: 'scene:0',
        contentMd: '限制级场景。',
        anchors: [anchor],
        dimension: null,
        updatedAt: NOW.toISOString(),
      }),
    ).toBe(true);

    const handlers = createStyleExemplarHandlers({
      readDerivedText: () => FIXTURE.text,
      nowIso: () => NOW.toISOString(),
      jobDeps,
    });
    const okRes = await handlers.mutate(
      {
        action: 'promote_decon_scene',
        projectPath: PROJECT_DIR,
        jobId: createdGen.job.jobId,
        unit: 'scene:0',
        sceneType: 'opening_hook',
        title: '雨夜开场',
      },
      makeCtx({ allowAdult: false }),
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.library?.exemplars.some((e) => e.title === '雨夜开场')).toBe(true);

    const blocked = await handlers.mutate(
      {
        action: 'promote_decon_scene',
        projectPath: PROJECT_DIR,
        jobId: createdAdult.job.jobId,
        unit: 'scene:0',
      },
      makeCtx({ allowAdult: false }),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('adult-material-forbidden-on-all-ages-track');
  });

  it('v2: bind_from_decon forwards prohibitions and sanitizes adult blocks on craftNote/prohibitions for all-ages track', async () => {
    if (!dbReady) return;
    const basePack = makePack(MAT_GEN_ID, genJobId, 'general');
    const v2Pack: DeconStyleExemplarPack = {
      ...basePack,
      exemplars: [
        {
          ...basePack.exemplars[0]!,
          craftNote: '冷峻短句<!-- adult_only_start -->私密内容<!-- adult_only_end -->',
        },
      ],
      prohibitions: [
        '禁止使用机械总结段',
        '<!-- adult_only_start -->成人专属禁则<!-- adult_only_end -->',
      ],
    };
    upsertDeconProduct({
      jobId: genJobId,
      pass: 'p4:style',
      unit: 'all',
      payload: {
        sections: { stats: 's', excerpt: 'e', appendix: 'a' },
        excerptAnchors: [v2Pack.exemplars[0]!.sourceAnchor!],
        bookTitle: '全龄样本',
        materialId: MAT_GEN_ID,
        exemplarPack: v2Pack,
      },
      updatedAt: NOW.toISOString(),
    });
    const handlers = createStyleExemplarHandlers({
      readDerivedText: () => FIXTURE.text,
      nowIso: () => NOW.toISOString(),
      jobDeps,
    });
    const res = await handlers.mutate(
      { action: 'bind_from_decon', projectPath: PROJECT_DIR, jobId: genJobId },
      makeCtx({ channel: STYLE_EXEMPLARS_MUTATE_CHANNEL, allowAdult: false }),
    );
    expect(res.ok).toBe(true);
    expect(res.library?.prohibitions).toEqual(['禁止使用机械总结段']);
    expect(res.library?.exemplars[0]?.craftNote).toBe('冷峻短句');
    const onDisk = JSON.parse(
      readFileSync(path.join(PROJECT_DIR, 'settings', 'style-exemplars.json'), 'utf-8'),
    ) as ProjectStyleExemplarLibrary;
    expect(onDisk.prohibitions).toEqual(['禁止使用机械总结段']);
    expect(onDisk.exemplars[0]?.craftNote).toBe('冷峻短句');
  });
});
