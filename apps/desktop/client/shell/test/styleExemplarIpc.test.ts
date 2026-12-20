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

import { closeDb, getDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { deleteDeconProductsByMaterial, upsertDeconProduct } from '../main/db/closure-decon';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import { createDeconJob } from '../main/decon/deconJob';
import { allowWritableProjectRoot } from '../main/ipc/pathGuard';
import { composeDerivedText } from '../main/ipc/toolHandlers/materialIngest';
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
