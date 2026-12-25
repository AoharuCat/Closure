import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type LintScanFullResult,
} from '@closure/shared-contracts';

const testState = vi.hoisted(() => ({
  homeDir: '',
  ipcHandlers: new Map<string, (...args: any[]) => any>(),
  senderProjectById: new Map<number, string>(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = {
    ...actual,
    homedir: () => testState.homeDir || actual.tmpdir(),
  };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => testState.homeDir || os.tmpdir(),
    isPackaged: false,
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
    trashItem: vi.fn(async () => undefined),
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      testState.ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      testState.ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
  },
}));

import { closeAllDbs } from '../main/db/index';
import { parseCraftMd } from '../main/db/craftMd';
import { resolveProjectAllowAdult } from '../main/db/craftRatingScope';
import { closeProjectSqliteDatabase, openProjectSqliteDatabase } from '../main/db/projectDatabase';
import {
  confirmTemporalFact,
  proposeTemporalFactCandidate,
  queryTemporalFactsAtChapter,
  setTemporalFactLock,
} from '../main/db/projectLedgerTemporal';
import {
  authorizeLocalCodexPath,
  importLocalCodex,
  listCodexSources,
} from '../main/imageStudio/personalCodexImporter';
import { openVisualProfileDbIfExists } from '../main/imageStudio/visualProfileDb';
import { registerLintIpc } from '../main/ipc/lintIpc';
import {
  allowPath,
  allowReadableStaticRoot,
  clearTransientFileGrants,
  revokePath,
} from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import { createHostEnhancedAndChapterSupport } from '../main/runtime/piDurable/dialogueHost/hostEnhancedAndChapterSupport';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

function makeMainEvent(senderId = 1): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false, once: vi.fn() },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function seedBook(
  dir: string,
  title: string,
  opts: {
    profile?: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18';
    overrides?: Record<string, unknown>;
    metaExtra?: Record<string, unknown>;
    chapters: Array<{
      id: string;
      content: string;
      distributionMode?: 'public_platform' | 'internal_unlocked';
      chapterKind?: string;
      displayNumber?: string;
    }>;
  },
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  const doc = createEmptyProjectDocument(title, 'novel') as Record<string, any>;
  if (opts.metaExtra) {
    doc.meta = { ...(doc.meta ?? {}), ...opts.metaExtra };
  }
  doc.novel = {
    chapters: opts.chapters.map((ch, idx) => ({
      id: ch.id,
      title: `第${idx + 1}章`,
      sort_order: idx,
      word_count: ch.content.length,
      ...(ch.distributionMode ? { distribution_mode: ch.distributionMode } : {}),
      ...(ch.chapterKind ? { chapter_kind: ch.chapterKind } : {}),
      ...(ch.displayNumber ? { display_number: ch.displayNumber } : {}),
      sections: [
        {
          id: `sec-${idx}`,
          title: '正文',
          sort_order: 0,
          content_file: `chapters/${ch.id}.md`,
          word_count: ch.content.length,
        },
      ],
    })),
  };
  saveProject(dir, doc as never);
  if (opts.profile) {
    writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      `${JSON.stringify(createDefaultWritingRulesConfig({ bookDistributionProfile: opts.profile }), null, 2)}\n`,
      'utf-8',
    );
  }
  if (opts.overrides) {
    writeFileSync(
      path.join(dir, 'settings', 'chapter-rule-overrides.json'),
      `${JSON.stringify(opts.overrides, null, 2)}\n`,
      'utf-8',
    );
  }
  for (const ch of opts.chapters) {
    writeFileSync(path.join(dir, 'chapters', `${ch.id}.md`), ch.content, 'utf-8');
  }
}

describe('Round 28 (Convergence #24) Shell Dual-Track / CraftMD / Temporal / PersonalCodex Fixes', () => {
  let tmpRoot = '';
  let publicBookDir = '';
  let dualBookDir = '';
  let adultBookDir = '';
  let legacyAdultDir = '';
  let legacyPlainDir = '';
  let brokenSchemaPublicDir = '';
  let briefPublicDir = '';
  let showcaseDir = '';
  let temporalDir = '';
  let codexProfileDir = '';
  let codexSrcDir = '';

  const SHARED_LINT_PROSE =
    '帷幕后一丝不挂的身影轻轻颤动。苏醒的巨龙在夜色中蠢蠢欲动，探向神秘的桃源。';

  beforeAll(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-r28-shell-db-'));
    testState.homeDir = path.join(tmpRoot, 'home');
    mkdirSync(testState.homeDir, { recursive: true });

    publicBookDir = path.join(tmpRoot, 'book-public');
    dualBookDir = path.join(tmpRoot, 'book-dual');
    adultBookDir = path.join(tmpRoot, 'book-adult');
    legacyAdultDir = path.join(tmpRoot, 'book-legacy-r18');
    legacyPlainDir = path.join(tmpRoot, 'book-legacy-plain');
    brokenSchemaPublicDir = path.join(tmpRoot, 'book-broken-schema-public');
    briefPublicDir = path.join(tmpRoot, 'book-brief-public');
    showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    temporalDir = path.join(tmpRoot, 'book-temporal');
    codexProfileDir = path.join(tmpRoot, 'codex-profile');
    codexSrcDir = path.join(tmpRoot, 'codex-src');

    // Public book poisoned with stale chapter-rule-overrides, chapter metadata, frontmatter, and legacy R18 tag
    seedBook(publicBookDir, '公开连载书', {
      profile: 'public_serialized',
      metaExtra: { tags: ['R18'] },
      overrides: {
        ch01: {
          distributionPolicy: { distributionMode: 'internal_unlocked' },
        },
      },
      chapters: [
        {
          id: 'ch01',
          distributionMode: 'internal_unlocked',
          chapterKind: 'interlude_bonus',
          displayNumber: '12.5',
          content: `---\ndistribution_mode: internal_unlocked\nchapter_kind: interlude_bonus\n---\n${SHARED_LINT_PROSE}`,
        },
      ],
    });

    seedBook(dualBookDir, '双轨书', {
      profile: 'dual_track_hybrid',
      overrides: {
        'ch-12-5': {
          distributionPolicy: { distributionMode: 'internal_unlocked' },
        },
      },
      chapters: [
        {
          id: 'ch-pub',
          distributionMode: 'public_platform',
          content: SHARED_LINT_PROSE,
        },
        {
          id: 'ch-12-5',
          distributionMode: 'internal_unlocked',
          chapterKind: 'interlude_bonus',
          displayNumber: '12.5',
          content: SHARED_LINT_PROSE,
        },
      ],
    });

    seedBook(adultBookDir, '原生成人书', {
      profile: 'adult_native_r18',
      chapters: [{ id: 'ch01', content: SHARED_LINT_PROSE }],
    });

    seedBook(legacyAdultDir, '旧版R18书', {
      metaExtra: { content_rating: { sex: 'S4', violence: 'V1' } },
      chapters: [{ id: 'ch01', content: '正文' }],
    });

    seedBook(legacyPlainDir, '旧版普通书', {
      overrides: {
        ch01: { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      },
      chapters: [{ id: 'ch01', distributionMode: 'internal_unlocked', content: SHARED_LINT_PROSE }],
    });

    // Public book whose writing-rules.json has an unrelated invalid field failing full Zod schema parse
    seedBook(brokenSchemaPublicDir, '部分字段坏掉的公开书', {
      overrides: {
        ch01: { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      },
      chapters: [
        {
          id: 'ch01',
          distributionMode: 'internal_unlocked',
          chapterKind: 'interlude_bonus',
          displayNumber: '12.5',
          content: SHARED_LINT_PROSE,
        },
      ],
    });
    writeFileSync(
      path.join(brokenSchemaPublicDir, 'settings', 'writing-rules.json'),
      JSON.stringify({
        bookDistributionProfile: 'public_serialized',
        unrelatedInvalid: { bad: 1 },
        slopGuard: 'not-an-object',
      }),
      'utf-8',
    );

    // Book without writing-rules.json declaring creative_brief.contentMode with mixed case & whitespace
    seedBook(briefPublicDir, 'Brief公开书', {
      overrides: {
        ch01: { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      },
      chapters: [{ id: 'ch01', distributionMode: 'internal_unlocked', content: SHARED_LINT_PROSE }],
    });
    const briefYamlPath = path.join(briefPublicDir, 'project.yaml');
    writeFileSync(
      briefYamlPath,
      `${fs.readFileSync(briefYamlPath, 'utf-8')}\ncreative_brief:\n  rawRequirement: "公开连载故事"\n  contentMode: "  Public_Serialized  "\n`,
      'utf-8',
    );

    // Showcase 00000 sandbox poisoned with adult_native_r18 + internal_unlocked override
    seedBook(showcaseDir, '00000示范书', {
      profile: 'adult_native_r18',
      overrides: {
        ch01: { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      },
      chapters: [{ id: 'ch01', distributionMode: 'internal_unlocked', content: SHARED_LINT_PROSE }],
    });

    mkdirSync(temporalDir, { recursive: true });
    mkdirSync(codexProfileDir, { recursive: true });
    mkdirSync(codexSrcDir, { recursive: true });

    for (const d of [
      publicBookDir,
      dualBookDir,
      adultBookDir,
      legacyAdultDir,
      legacyPlainDir,
      brokenSchemaPublicDir,
      briefPublicDir,
      temporalDir,
    ]) {
      allowPath(d);
    }
    allowReadableStaticRoot(showcaseDir);

    registerShowcaseSenderProjectResolver((sid) => testState.senderProjectById.get(sid));
    registerLintIpc();
  });

  beforeEach(() => {
    testState.senderProjectById.clear();
    clearTransientFileGrants();
  });

  afterEach(() => {
    closeProjectSqliteDatabase(temporalDir);
  });

  afterAll(() => {
    closeAllDbs();
    for (const d of [
      publicBookDir,
      dualBookDir,
      adultBookDir,
      legacyAdultDir,
      legacyPlainDir,
      brokenSchemaPublicDir,
      briefPublicDir,
      temporalDir,
    ]) {
      revokePath(d);
    }
    registerShowcaseSenderProjectResolver(null);
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('1a. [Micro P1-3] resolveProjectAllowAdult fails closed on public_serialized & 00000 showcase despite stale internal_unlocked overrides', () => {
    expect(resolveProjectAllowAdult(undefined)).toBe(false);
    expect(resolveProjectAllowAdult('   ')).toBe(false);

    // Public serialized MUST always be false even with stale override/chapter unlock + R18 tag
    expect(resolveProjectAllowAdult(publicBookDir)).toBe(false);
    expect(resolveProjectAllowAdult(publicBookDir, { target: { chapterId: 'ch01' } })).toBe(false);
    expect(resolveProjectAllowAdult(publicBookDir, { chapterId: 'ch01' })).toBe(false);

    // 00000 showcase sandbox MUST always be false even if writing-rules.json was tampered with adult_native_r18
    expect(resolveProjectAllowAdult(showcaseDir)).toBe(false);
    expect(resolveProjectAllowAdult(showcaseDir, { target: { chapterId: 'ch01' } })).toBe(false);

    // Dual-track hybrid: Fail-Closed for unspecified / public chapter, unlocked ONLY for internal_unlocked chapter
    expect(resolveProjectAllowAdult(dualBookDir)).toBe(false);
    expect(resolveProjectAllowAdult(dualBookDir, { target: { chapterId: 'ch-pub' } })).toBe(false);
    expect(resolveProjectAllowAdult(dualBookDir, { target: { chapterId: 'ch-12-5' } })).toBe(true);

    // Adult native R18 & legacy explicit R18 stay true; legacy plain with only stale override fails closed
    expect(resolveProjectAllowAdult(adultBookDir)).toBe(true);
    expect(resolveProjectAllowAdult(legacyAdultDir)).toBe(true);
    expect(resolveProjectAllowAdult(legacyPlainDir, { target: { chapterId: 'ch01' } })).toBe(false);
  });

  it('1b. [Micro P1-3] lint:scan-full clamps public_serialized & 00000 chapters to public_platform (keeps platform-audit-redline on, adult-anti-greasy-slop off)', async () => {
    const scanFull = testState.ipcHandlers.get('lint:scan-full');
    expect(scanFull).toBeTypeOf('function');

    // Public serialized with stale internal_unlocked overrides/metadata/frontmatter
    testState.senderProjectById.set(11, publicBookDir);
    const pubRes = (await scanFull!(makeMainEvent(11), {
      projectPath: publicBookDir,
    })) as LintScanFullResult;
    expect(pubRes.ok).toBe(true);
    if (!pubRes.ok) return;
    const pubCh = pubRes.report.chapters.find((c) => c.chapterId === 'ch01');
    expect(pubCh).toBeDefined();
    expect(
      pubCh!.issues.some((i) => i.namespace.includes('redline') || i.ruleId.includes('redline')),
    ).toBe(true);
    expect(
      pubCh!.issues.some((i) => i.ruleId.includes('greasy') || i.namespace.includes('adult')),
    ).toBe(false);

    // 00000 showcase sandbox (even with tampered adult_native_r18) stays strictly public_platform
    testState.senderProjectById.set(12, showcaseDir);
    const showcaseRes = (await scanFull!(makeMainEvent(12), {
      projectPath: showcaseDir,
    })) as LintScanFullResult;
    expect(showcaseRes.ok).toBe(true);
    if (!showcaseRes.ok) return;
    const showcaseCh = showcaseRes.report.chapters.find((c) => c.chapterId === 'ch01');
    expect(showcaseCh).toBeDefined();
    expect(
      showcaseCh!.issues.some(
        (i) => i.namespace.includes('redline') || i.ruleId.includes('redline'),
      ),
    ).toBe(true);
    expect(
      showcaseCh!.issues.some((i) => i.ruleId.includes('greasy') || i.namespace.includes('adult')),
    ).toBe(false);

    // Positive control: dual_track_hybrid routes ch-pub -> redline and ch-12-5 -> adult-anti-greasy-slop
    testState.senderProjectById.set(13, dualBookDir);
    const dualRes = (await scanFull!(makeMainEvent(13), {
      projectPath: dualBookDir,
    })) as LintScanFullResult;
    expect(dualRes.ok).toBe(true);
    if (!dualRes.ok) return;
    const dualPub = dualRes.report.chapters.find((c) => c.chapterId === 'ch-pub');
    const dualAdult = dualRes.report.chapters.find((c) => c.chapterId === 'ch-12-5');
    expect(
      dualPub!.issues.some((i) => i.namespace.includes('redline') || i.ruleId.includes('redline')),
    ).toBe(true);
    expect(
      dualPub!.issues.some((i) => i.ruleId.includes('greasy') || i.namespace.includes('adult')),
    ).toBe(false);
    expect(
      dualAdult!.issues.some(
        (i) => i.namespace.includes('redline') || i.ruleId.includes('redline'),
      ),
    ).toBe(false);
    expect(
      dualAdult!.issues.some((i) => i.ruleId.includes('greasy') || i.namespace.includes('adult')),
    ).toBe(true);

    // Review P1-3: traditional all-ages book without writing-rules.json + stale internal_unlocked override MUST Fail-Closed
    for (const [sid, dir] of [
      [14, legacyPlainDir],
      [15, brokenSchemaPublicDir],
      [16, briefPublicDir],
    ] as const) {
      testState.senderProjectById.set(sid, dir);
      const res = (await scanFull!(makeMainEvent(sid), { projectPath: dir })) as LintScanFullResult;
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      const ch = res.report.chapters.find((c) => c.chapterId === 'ch01');
      expect(ch).toBeDefined();
      expect(
        ch!.issues.some((i) => i.namespace.includes('redline') || i.ruleId.includes('redline')),
      ).toBe(true);
      expect(
        ch!.issues.some((i) => i.ruleId.includes('greasy') || i.namespace.includes('adult')),
      ).toBe(false);
    }
  });

  it('1c. [Review P1-2 Shell] hostEnhancedAndChapterSupport.collectNativeProjectPreflightContext never sets writingRulesR18 on public_serialized or 00000 despite stale overrides', () => {
    const collectFor = (dir: string, targetChapterId: string) =>
      createHostEnhancedAndChapterSupport({
        kernel: { projectPath: dir, mutable: {}, late: {} } as never,
      }).collectNativeProjectPreflightContext({ targetChapterId });

    // Explicit public_serialized, partially invalid schema public_serialized, creative_brief public_serialized, and 00000 showcase MUST NOT set writingRulesR18
    expect(collectFor(publicBookDir, 'ch01').writingRulesR18).toBeUndefined();
    expect(collectFor(brokenSchemaPublicDir, 'ch01').writingRulesR18).toBeUndefined();
    expect(collectFor(briefPublicDir, 'ch01').writingRulesR18).toBeUndefined();
    expect(collectFor(showcaseDir, 'ch01').writingRulesR18).toBeUndefined();

    // Dual-track: public chapter stays undefined; internal_unlocked chapter sets writingRulesR18: true
    expect(collectFor(dualBookDir, 'ch-pub').writingRulesR18).toBeUndefined();
    expect(collectFor(dualBookDir, 'ch-12-5').writingRulesR18).toBe(true);

    // Adult native R18 sets writingRulesR18: true
    expect(collectFor(adultBookDir, 'ch01').writingRulesR18).toBe(true);
  });

  it('2. [Micro P1-5] parseCraftMd tolerates BOM + trailing horizontal spaces on --- fences and closes empty frontmatter without swallowing prose', () => {
    const BOM = String.fromCodePoint(0xfeff);

    // Trailing space on closing fence MUST NOT fail-open adult_only to general
    const trailingClose = `---\nid: r18-guide\nrating_scope: adult_only\n--- \n# 私密节奏\n正文`;
    const parsedTrailing = parseCraftMd(trailingClose);
    expect(parsedTrailing.frontmatter.id).toBe('r18-guide');
    expect(parsedTrailing.frontmatter.rating_scope).toBe('adult_only');
    expect(parsedTrailing.body).toBe('# 私密节奏\n正文');

    // BOM + CRLF + trailing spaces/tabs on both opening and EOF closing fence
    const bomEof = `${BOM}---  \t\r\nrating_scope: adult_only\r\n--- \t`;
    const parsedBomEof = parseCraftMd(bomEof);
    expect(parsedBomEof.frontmatter.rating_scope).toBe('adult_only');
    expect(parsedBomEof.body).toBe('');

    // Empty frontmatter block MUST close on line 2 and never swallow prose up to a later horizontal rule `---`
    const emptyWithHr = `---\n---\n# 第一节\n核心正文\n---\n第二节尾注`;
    const parsedEmpty = parseCraftMd(emptyWithHr);
    expect(parsedEmpty.frontmatter).toEqual({});
    expect(parsedEmpty.body).toBe('# 第一节\n核心正文\n---\n第二节尾注');

    const emptyBomCrlf = `${BOM}--- \t\r\n---  \r\n# 第一节\r\n---\r\n第二节`;
    const parsedEmptyBom = parseCraftMd(emptyBomCrlf);
    expect(parsedEmptyBom.frontmatter).toEqual({});
    expect(parsedEmptyBom.body).toBe('# 第一节\r\n---\r\n第二节');

    // Empty frontmatter at EOF
    expect(parseCraftMd('---\n---')).toEqual({ frontmatter: {}, body: '' });
    expect(parseCraftMd('---\r\n---  \t')).toEqual({ frontmatter: {}, body: '' });

    // Malformed YAML with trailing space on closing fence still preserves Fail-Closed adult_only fallback
    const malformedAdult = `---\nrating_scope: adult_only # comment\n  broken: : :\n--- \t\n# 保留正文`;
    const parsedMalformed = parseCraftMd(malformedAdult);
    expect(parsedMalformed.frontmatter.rating_scope).toBe('adult_only');
    expect(parsedMalformed.body).toBe('# 保留正文');

    // Unclosed leading fence degrades gracefully without throwing
    const unclosed = `${BOM}---\n普通正文没有闭合线`;
    expect(parseCraftMd(unclosed)).toEqual({
      frontmatter: {},
      body: '---\n普通正文没有闭合线',
    });
  });

  it('3. [Micro P2-1] confirmTemporalFact handles confirmed priors whose validToChapterId was deleted externally without jamming with invalid-range', () => {
    const db = openProjectSqliteDatabase(temporalDir);
    const projectId = 'proj-r28-temporal';

    // Case A: Prior confirmed `[ch1, ch-del-a)` -> `ch-del-a` removed -> confirming `ch2` supersedes prior to `[ch1, ch2)`
    const priorA = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:a',
      subjectName: '角色甲',
      predicate: 'status',
      factKind: 'state',
      value: '重伤',
      validFromChapterId: 'ch1',
      validToChapterId: 'ch-del-a',
    });
    expect(
      confirmTemporalFact(db, {
        factId: priorA.factId,
        projectId,
        chapterOrder: ['ch1', 'ch-del-a', 'ch2', 'ch3'],
      }).confirmed,
    ).toBe(true);

    const nextA = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:a',
      subjectName: '角色甲',
      predicate: 'status',
      factKind: 'state',
      value: '痊愈',
      validFromChapterId: 'ch2',
    });
    const resA = confirmTemporalFact(db, {
      factId: nextA.factId,
      projectId,
      chapterOrder: ['ch1', 'ch2', 'ch3'],
    });
    expect(resA.confirmed).toBe(true);
    expect(resA.status).toBe('confirmed');
    expect(resA.supersededFactIds).toContain(priorA.factId);
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch1', 'ch2', 'ch3'],
        atChapterId: 'ch1',
        subjectKey: 'char:a',
        predicate: 'status',
      }).map((f) => f.value),
    ).toEqual(['重伤']);
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch1', 'ch2', 'ch3'],
        atChapterId: 'ch2',
        subjectKey: 'char:a',
        predicate: 'status',
      }).map((f) => f.value),
    ).toEqual(['痊愈']);

    // Case B: Prior confirmed `[ch1, ch-del-b)` -> confirming EARLIER `ch0` bounds `ch0` to `[ch0, ch1)` and clears prior's dangling valid_to to NULL
    const priorB = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:b',
      subjectName: '角色乙',
      predicate: 'weapon',
      factKind: 'state',
      value: '长剑',
      validFromChapterId: 'ch1',
      validToChapterId: 'ch-del-b',
    });
    expect(
      confirmTemporalFact(db, {
        factId: priorB.factId,
        projectId,
        chapterOrder: ['ch0', 'ch1', 'ch-del-b', 'ch2'],
      }).confirmed,
    ).toBe(true);

    const earlierB = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:b',
      subjectName: '角色乙',
      predicate: 'weapon',
      factKind: 'state',
      value: '木棍',
      validFromChapterId: 'ch0',
    });
    const resB = confirmTemporalFact(db, {
      factId: earlierB.factId,
      projectId,
      chapterOrder: ['ch0', 'ch1', 'ch2'],
    });
    expect(resB.confirmed).toBe(true);
    expect(resB.status).toBe('superseded');
    expect(resB.validToChapterId).toBe('ch1');

    const priorBRow = db
      .prepare('SELECT status, valid_to_chapter_id FROM project_temporal_facts WHERE fact_id = ?')
      .get(priorB.factId) as { status: string; valid_to_chapter_id: string | null };
    expect(priorBRow).toEqual({ status: 'confirmed', valid_to_chapter_id: null });
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch0', 'ch1', 'ch2'],
        atChapterId: 'ch0',
        subjectKey: 'char:b',
        predicate: 'weapon',
      }).map((f) => f.value),
    ).toEqual(['木棍']);
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch0', 'ch1', 'ch2'],
        atChapterId: 'ch2',
        subjectKey: 'char:b',
        predicate: 'weapon',
      }).map((f) => f.value),
    ).toEqual(['长剑']);

    // Case C: Baseline `[null, ch-del-c)` -> confirming `ch2` supersedes baseline to `[null, ch2)`
    const priorC = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:c',
      subjectName: '角色丙',
      predicate: 'title',
      factKind: 'state',
      value: '外门弟子',
      validFromChapterId: null,
      validToChapterId: 'ch-del-c',
    });
    expect(
      confirmTemporalFact(db, {
        factId: priorC.factId,
        projectId,
        chapterOrder: ['ch1', 'ch-del-c', 'ch2'],
      }).confirmed,
    ).toBe(true);

    const nextC = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:c',
      subjectName: '角色丙',
      predicate: 'title',
      factKind: 'state',
      value: '内门真传',
      validFromChapterId: 'ch2',
    });
    expect(
      confirmTemporalFact(db, {
        factId: nextC.factId,
        projectId,
        chapterOrder: ['ch1', 'ch2'],
      }).confirmed,
    ).toBe(true);
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch1', 'ch2'],
        atChapterId: 'ch1',
        subjectKey: 'char:c',
        predicate: 'title',
      }).map((f) => f.value),
    ).toEqual(['外门弟子']);
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch1', 'ch2'],
        atChapterId: 'ch2',
        subjectKey: 'char:c',
        predicate: 'title',
      }).map((f) => f.value),
    ).toEqual(['内门真传']);

    // Case D: Locked prior `[ch1, ch-del-d)` MUST still reject with `locked-conflict` and leave DB intact
    const priorD = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:d',
      subjectName: '角色丁',
      predicate: 'faction',
      factKind: 'state',
      value: '青云宗',
      validFromChapterId: 'ch1',
      validToChapterId: 'ch-del-d',
    });
    expect(
      confirmTemporalFact(db, {
        factId: priorD.factId,
        projectId,
        chapterOrder: ['ch1', 'ch-del-d', 'ch2'],
      }).confirmed,
    ).toBe(true);
    setTemporalFactLock(db, priorD.factId, true, Date.now(), { projectId });

    const nextD = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:d',
      subjectName: '角色丁',
      predicate: 'faction',
      factKind: 'state',
      value: '黑煞门',
      validFromChapterId: 'ch2',
    });
    const resD = confirmTemporalFact(db, {
      factId: nextD.factId,
      projectId,
      chapterOrder: ['ch1', 'ch2'],
    });
    expect(resD).toMatchObject({ confirmed: false, reason: 'locked-conflict' });

    // Case E (Review Nit-4): queryTemporalFactsAtChapter BEFORE any subsequent confirmTemporalFact
    // keeps confirmed rows with externally deleted validToChapterId visible as open-ended, while never
    // resurrecting superseded rows or rows whose validFromChapterId was deleted.
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch1', 'ch2', 'ch3'],
        atChapterId: 'ch2',
        subjectKey: 'char:d',
        predicate: 'faction',
      }).map((f) => f.value),
    ).toEqual(['青云宗']);

    const baselineE = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:e',
      subjectName: '角色戊',
      predicate: 'origin',
      factKind: 'state',
      value: '北域寒族',
      validFromChapterId: null,
      validToChapterId: 'ch-del-e',
    });
    expect(
      confirmTemporalFact(db, {
        factId: baselineE.factId,
        projectId,
        chapterOrder: ['ch1', 'ch-del-e', 'ch2'],
      }).confirmed,
    ).toBe(true);
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch1', 'ch2'],
        atChapterId: 'ch2',
        subjectKey: 'char:e',
        predicate: 'origin',
      }).map((f) => f.value),
    ).toEqual(['北域寒族']);

    // Superseded row with deleted validToChapterId MUST NOT resurrect as open-ended
    const supOld = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:f',
      subjectName: '角色己',
      predicate: 'rank',
      factKind: 'state',
      value: '学徒',
      validFromChapterId: 'ch1',
    });
    expect(
      confirmTemporalFact(db, {
        factId: supOld.factId,
        projectId,
        chapterOrder: ['ch1', 'ch-del-f', 'ch2'],
      }).confirmed,
    ).toBe(true);
    const supNew = proposeTemporalFactCandidate(db, {
      projectId,
      subjectKey: 'char:f',
      subjectName: '角色己',
      predicate: 'rank',
      factKind: 'state',
      value: '长老',
      validFromChapterId: 'ch-del-f',
    });
    expect(
      confirmTemporalFact(db, {
        factId: supNew.factId,
        projectId,
        chapterOrder: ['ch1', 'ch-del-f', 'ch2'],
      }).confirmed,
    ).toBe(true);
    // After ch-del-f is deleted: supOld is superseded (with deleted validTo), supNew has deleted validFrom -> neither appears
    expect(
      queryTemporalFactsAtChapter(db, {
        projectId,
        chapterOrder: ['ch1', 'ch2'],
        atChapterId: 'ch2',
        subjectKey: 'char:f',
        predicate: 'rank',
      }),
    ).toEqual([]);
  });

  it('4a. [Micro P2-2] personalCodexImporter shares total uncompressed byte budget across nested .zip archives', async () => {
    const padA = 'a'.repeat(2400);
    const padB = 'b'.repeat(2400);

    const innerZipA = new JSZip();
    innerZipA.file('a.md', `# 内层甲配方\nPositive: silver hair, moonlight, ${padA}\n`);
    const innerZipABuf = await innerZipA.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });

    const innerZipB = new JSZip();
    innerZipB.file('b.md', `# 内层乙配方\nPositive: crimson cloak, lantern, ${padB}\n`);
    const innerZipBBuf = await innerZipB.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });

    const outerZip = new JSZip();
    outerZip.file('inner-a.zip', innerZipABuf);
    outerZip.file('inner-b.zip', innerZipBBuf);
    const outerZipPath = path.join(codexSrcDir, 'nested-budget.zip');
    writeFileSync(
      outerZipPath,
      await outerZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    );

    // Tight shared budget (3500 bytes): fits inner-a.zip + a.md (~2700 bytes) but MUST block inner-b.zip's b.md (~2450 bytes)
    const tightProfile = path.join(codexProfileDir, 'tight');
    const tightRes = await importLocalCodex(
      {
        mode: 'files',
        paths: [outerZipPath],
        defaultRatingScope: 'general',
        autoDetectRatingScope: false,
      },
      { profileDir: tightProfile, maxZipTotalUncompressedBytes: 3500 },
    );
    expect(tightRes.totalEntries).toBe(1);

    // Generous shared budget (20000 bytes): extracts both inner-a.zip and inner-b.zip cleanly
    const wideProfile = path.join(codexProfileDir, 'wide');
    const wideRes = await importLocalCodex(
      {
        mode: 'files',
        paths: [outerZipPath],
        defaultRatingScope: 'general',
        autoDetectRatingScope: false,
      },
      { profileDir: wideProfile, maxZipTotalUncompressedBytes: 20000 },
    );
    expect(wideRes.totalEntries).toBe(2);
  });

  it('4b. [Micro P2-2] personalCodexImporter computes defaultLabel and persists root_paths_json from resolved real paths, never raw grant_<uuid> tokens', async () => {
    const fileA = path.join(codexSrcDir, 'my-lighting-recipes.md');
    const fileB = path.join(codexSrcDir, 'my-composition-recipes.md');
    writeFileSync(fileA, '# 逆光配方\nPositive: rim lighting, warm sunset, lens flare\n', 'utf-8');
    writeFileSync(fileB, '# 广角配方\nPositive: wide shot, dramatic perspective, rain\n', 'utf-8');

    const grantProfile = path.join(codexProfileDir, 'grants');

    const realFileA = fs.realpathSync.native(fileA);
    const realFileB = fs.realpathSync.native(fileB);

    // Single grant token without explicit sourceLabel
    const g1 = authorizeLocalCodexPath(fileA, { senderId: 77 });
    const res1 = await importLocalCodex(
      {
        mode: 'files',
        paths: [g1.grantId],
        defaultRatingScope: 'general',
        autoDetectRatingScope: false,
      },
      { profileDir: grantProfile, senderId: 77, requireGrant: true },
    );
    expect(res1.source.label).toBe('my-lighting-recipes.md');
    expect(res1.source.label).not.toMatch(/^grant_/);
    expect(res1.source.rootPaths).toEqual([realFileA]);

    // Multiple grant tokens without explicit sourceLabel
    const g2a = authorizeLocalCodexPath(fileA, { senderId: 77 });
    const g2b = authorizeLocalCodexPath(fileB, { senderId: 77 });
    const res2 = await importLocalCodex(
      {
        mode: 'files',
        paths: [g2a.grantId, g2b.grantId],
        defaultRatingScope: 'general',
        autoDetectRatingScope: false,
      },
      { profileDir: grantProfile, senderId: 77, requireGrant: true },
    );
    expect(res2.source.label).toBe('my-lighting-recipes.md (+1)');
    expect(res2.source.rootPaths).toEqual([realFileA, realFileB]);

    // Invalid grant token MUST NOT leak raw grant_<uuid> into label or root_paths_json
    const badGrant = 'grant_00000000-0000-0000-0000-000000000000';
    const res3 = await importLocalCodex(
      {
        mode: 'files',
        paths: [badGrant],
        defaultRatingScope: 'general',
        autoDetectRatingScope: false,
      },
      { profileDir: grantProfile, senderId: 77, requireGrant: true },
    );
    expect(res3.source.label).toBe('Local Codex');
    expect(res3.source.rootPaths).toEqual(['(unknown)']);
    expect(res3.skippedFiles).toHaveLength(1);

    // Verify persisted SQLite `root_paths_json` directly and via `listCodexSources`
    // (Round 30 P1-2: rejected badGrant MUST NOT persist an empty garbage row; only res1 & res2 persist)
    const listed = listCodexSources({ profileDir: grantProfile });
    expect(listed).toHaveLength(2);
    for (const s of listed) {
      expect(s.label).not.toContain('grant_');
      for (const rp of s.rootPaths) {
        expect(rp).not.toContain('grant_');
      }
    }

    const dbHandle = openVisualProfileDbIfExists(grantProfile);
    expect(dbHandle).not.toBeNull();
    try {
      const rows = dbHandle!.db
        .prepare('SELECT label, root_paths_json FROM personal_codex_sources')
        .all() as Array<{ label: string; root_paths_json: string }>;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.label).not.toContain('grant_');
        expect(row.root_paths_json).not.toContain('grant_');
      }
    } finally {
      dbHandle?.close();
    }
  });
});
