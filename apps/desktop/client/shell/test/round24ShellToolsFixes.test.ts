/**
 * Round 24 (Convergence Round 20) Shell Tools & Dual-Track Policy Regression Tests:
 * - Micro P1-1: `write_file` dual-track write gate, `metadata.previousContent` leak prevention,
 *   lazy `registerSelfWrite(fullPath)` invocation, and `toolExecution.ts` `bestEffortWriteScope`.
 * - Micro P1-2 (Shell): `restrictedBlockSanitizer.ts` bracket-span Fail-Closed EOF truncation
 *   and optional whitespace inside `[ADULT_ONLY]` / `[/ADULT_ONLY]` / `[AUTHOR_ONLY]` / `[/AUTHOR_ONLY]`.
 * - Macro P2-2: `showcaseExecutionPolicy.ts` `resolveProjectEffectiveRatingTrack` `.md` suffix
 *   normalization aligned with `readProjectChapterTrackMetadata` & `buildProjectChapterTrackMap`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME, type NativeReadContext } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const state = vi.hoisted(() => ({
  home: '',
  registerSelfWrite: vi.fn((_fullPath: string) => undefined),
  notifyUI: vi.fn(),
  readNativeReadContext: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    status: 'unavailable',
    reason: 'test-unset',
  })),
  assertNativeWorkbenchEffect: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  prepareNativeWorkbenchEffect: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => state.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      getPath: () => state.home || tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: {},
  };
});

vi.mock('../main/fs/projectWatcher', () => ({
  registerSelfWrite: state.registerSelfWrite,
}));

vi.mock('../main/ipc/toolNotify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/toolNotify')>()),
  notifyUI: state.notifyUI,
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    nativeDialoguePorts: {
      ...actual.nativeDialoguePorts,
      readNativeReadContext: (...args: unknown[]) => state.readNativeReadContext(...args),
      assertNativeWorkbenchEffect: (...args: unknown[]) =>
        state.assertNativeWorkbenchEffect(...args),
      prepareNativeWorkbenchEffect: (...args: unknown[]) =>
        state.prepareNativeWorkbenchEffect(...args),
    },
  };
});

import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { ensureClosureMaterialRatingScopeColumn } from '../main/db/materialIndexer';
import { allowPath } from '../main/ipc/pathGuard';
import {
  buildProjectChapterTrackMap,
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
} from '../main/ipc/showcaseExecutionPolicy';
import { writeFileHandler } from '../main/ipc/toolHandlers/fileHandlers';
import {
  hasAdultRestrictedTextContent,
  stripRestrictedTextBlocks,
} from '../main/ipc/toolHandlers/restrictedBlockSanitizer';
import { handleToolExecute } from '../main/ipc/toolExecution';

const createdDirs: string[] = [];

function setupFreshHome(prefix: string): string {
  const homeDir = mkdtempSync(path.join(tmpdir(), `${prefix}-home-`));
  state.home = homeDir;
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  return homeDir;
}

function makeBoundedReadContext(
  orderedEpisodeIds: string[],
  targetOrdinal: number,
  povKind: 'author' | 'reader' | 'character' = 'author',
): NativeReadContext {
  return {
    version: 1,
    contextSha256: 'a'.repeat(64),
    presentationOrder: { orderedEpisodeIds },
    h: { kind: 'chapter-bounded', targetOrdinal },
    pov: povKind === 'author' ? { kind: 'author' } : { kind: povKind, characterId: 'char-1' },
  } as unknown as NativeReadContext;
}

function seedProject(
  home: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  name = profile,
): { projectDir: string; projectId: string } {
  const projectDir = path.join(home, `proj-${name}`);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
  mkdirSync(path.join(projectDir, 'notes'), { recursive: true });

  writeFileSync(
    path.join(projectDir, 'project.yaml'),
    [
      'meta:',
      `  id: proj-${name}`,
      `  title: 测试书-${name}`,
      'episode_outlines:',
      '  - id: ep-pub',
      '    index: 0',
      '    title: 第一章 公开',
      '  - id: ep-adult',
      '    index: 1',
      '    title: 第二章 解限',
      'novel:',
      '  chapters:',
      '    - id: ch-pub',
      '      title: 第一章 公开',
      '      sort_order: 0',
      '      episodeRefs: [ep-pub]',
      '      distributionMode: public_platform',
      '    - id: ch-001',
      '      title: 第二章 解限',
      '      sort_order: 1',
      '      episodeRefs: [ep-adult]',
      '      distributionMode: internal_unlocked',
      '      canonMemoryPolicy: facts_only_sanitized',
    ].join('\n'),
    'utf-8',
  );

  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ version: 1, bookDistributionProfile: profile }, null, 2),
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
    JSON.stringify({
      'ch-001': {
        distributionPolicy: {
          distributionMode: 'internal_unlocked',
          canonMemoryPolicy: 'facts_only_sanitized',
        },
      },
      'ch-pub': {
        distributionPolicy: {
          distributionMode: 'public_platform',
        },
      },
    }),
    'utf-8',
  );

  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-pub.md'),
    '# 第一章\n\n风雪古城里的公开段落。\n<adult_only>INLINE_CH_ADULT_SECRET</adult_only>\n风雪仍在继续。',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-001.md'),
    '# 第二章 解限\n\nADULT_CHAPTER_PRIVATE_BODY_SECRET',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'unreg-bom-adult.md'),
    '\uFEFF---\nrating_scope: adult_only\n---\n# 未登记BOM成人章\n\nBOM_ADULT_SECRET',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'secret-lore.md'),
    '---\nrating_scope: adult_only\n---\n# 秘密设定\n\nSETTING_ADULT_SECRET',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'materials', 'db-adult.md'),
    '# 考据\n\nDB_MATERIAL_ADULT_SECRET',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'notes', 'public-note.md'),
    '公开第一段\n\n[ ADULT_ONLY ]\nUNCLOSED_NOTE_ADULT_SECRET\n\n尾部秘密段',
    'utf-8',
  );

  allowPath(projectDir);
  const project = ensureProject({
    name: `测试书-${name}`,
    type: 'novel',
    path: projectDir,
    localFingerprint: projectDir,
  });
  const db = getDb();
  ensureClosureMaterialRatingScopeColumn(db);
  db.prepare(`
    INSERT INTO closure_material (
      material_id, scope, project_id, kind, name, source_path, format,
      provenance_json, quality_json, chapters_json, chunk_spans_json,
      content_hash, char_count, status, rating_scope
    ) VALUES (?, 'project', ?, 'prose', ?, ?, 'md', ?, '{}', '[]', '[]', 'h1', 64, 'ready', 'adult_only')
  `).run(
    `mat-r24-adult-${project.projectId}`,
    project.projectId,
    'db-adult',
    'materials/db-adult.md',
    JSON.stringify({ sourcePath: 'materials/db-adult.md' }),
  );

  return { projectDir, projectId: project.projectId };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  try {
    closeDb();
  } catch {
    // ignore
  }
});

afterAll(() => {
  for (const dir of createdDirs.splice(0)) {
    rmBestEffort(dir);
  }
});

describe('Round 24 — Micro P1-2 (Shell): restrictedBlockSanitizer bracket-span Fail-Closed EOF & whitespace', () => {
  it('truncates unclosed [ADULT_ONLY] and spaced [ ADULT_ONLY ] blocks through EOF (including later paragraphs and headings)', () => {
    const unclosedPlain = [
      '公开第一段。',
      '',
      '[ADULT_ONLY]',
      '成人秘密第一段',
      '',
      '成人秘密第二段（空行后）',
      '',
      '## 后续标题',
      '成人秘密第三段',
    ].join('\n');

    const strippedPlain = stripRestrictedTextBlocks(unclosedPlain, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(strippedPlain).toBe('公开第一段。');
    expect(strippedPlain).not.toContain('成人秘密');
    expect(strippedPlain).not.toContain('后续标题');

    const unclosedSpaced = [
      '安全首段',
      '',
      '[ \t ADULT_ONLY \t ]',
      '带空白未闭合成人秘密',
      '',
      '跨段落尾巴秘密',
    ].join('\n');

    const strippedSpaced = stripRestrictedTextBlocks(unclosedSpaced, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(strippedSpaced).toBe('安全首段');
    expect(strippedSpaced).not.toContain('带空白未闭合成人秘密');
    expect(strippedSpaced).not.toContain('跨段落尾巴秘密');
  });

  it('truncates unclosed [AUTHOR_ONLY] and spaced [ AUTHOR_ONLY ] blocks through EOF when stripAuthorOnly=true', () => {
    const input = [
      '角色可见台词。',
      '',
      '[ AUTHOR_ONLY ]',
      '作者剧透第一段',
      '',
      '## 真相揭秘',
      '作者剧透第二段',
    ].join('\n');

    const stripped = stripRestrictedTextBlocks(input, {
      stripAuthorOnly: true,
      stripAdultOnly: false,
    });
    expect(stripped).toBe('角色可见台词。');
    expect(stripped).not.toContain('作者剧透');
    expect(stripped).not.toContain('真相揭秘');
  });

  it('strips closed spaced bracket spans cleanly while preserving surrounding safe text and truncating trailing standalone unclosed block', () => {
    const input = [
      '开场白',
      '[  ADULT_ONLY  ]隐藏片段一[ / ADULT_ONLY ]',
      '中段公开对话',
      '[  AUTHOR_ONLY  ]作者私注[  /  AUTHOR_ONLY  ]',
      '后段公开叙述',
      '[ ADULT_ONLY ]',
      '未闭合尾部秘密',
      '',
      '尾部绝对不可保留',
    ].join('\n');

    const stripped = stripRestrictedTextBlocks(input, {
      stripAuthorOnly: true,
      stripAdultOnly: true,
    });
    expect(stripped).toContain('开场白');
    expect(stripped).toContain('中段公开对话');
    expect(stripped).toContain('后段公开叙述');
    expect(stripped).not.toContain('隐藏片段一');
    expect(stripped).not.toContain('作者私注');
    expect(stripped).not.toContain('未闭合尾部秘密');
    expect(stripped).not.toContain('尾部绝对不可保留');
  });

  it('preserves subsequent public headings/paragraphs after heading or single-line bracket markers', () => {
    const adultSections = [
      '## 密室暗线 [ADULT_ONLY]',
      '成人小节正文一',
      '',
      '## 公开中段标题',
      '公开中段正文',
      '',
      '## [ADULT_ONLY] 受限小节',
      '成人小节正文二',
      '',
      '## 公开终段标题',
      '公开终段正文',
    ].join('\n');

    const strippedAdult = stripRestrictedTextBlocks(adultSections, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(strippedAdult).toContain('## 公开中段标题');
    expect(strippedAdult).toContain('公开中段正文');
    expect(strippedAdult).toContain('## 公开终段标题');
    expect(strippedAdult).toContain('公开终段正文');
    expect(strippedAdult).not.toContain('密室暗线');
    expect(strippedAdult).not.toContain('成人小节正文');
    expect(strippedAdult).not.toContain('受限小节');

    const authorHeading = [
      '## 凶手真实身份 [AUTHOR_ONLY]',
      '真凶是管家。',
      '',
      '## 角色可见线索',
      '窗台上有泥印。',
    ].join('\n');
    const strippedAuthor = stripRestrictedTextBlocks(authorHeading, {
      stripAuthorOnly: true,
      stripAdultOnly: false,
    });
    expect(strippedAuthor).toContain('## 角色可见线索');
    expect(strippedAuthor).toContain('窗台上有泥印。');
    expect(strippedAuthor).not.toContain('凶手真实身份');
    expect(strippedAuthor).not.toContain('真凶是管家');

    const singleLineMarker = ['[ADULT_ONLY] 单行标记段', '', '后续公开段落必须保留。'].join('\n');
    const strippedSingle = stripRestrictedTextBlocks(singleLineMarker, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    expect(strippedSingle).toBe('后续公开段落必须保留。');
    expect(strippedSingle).not.toContain('单行标记段');
  });

  it('hasAdultRestrictedTextContent detects adult tags/frontmatter/JSON without false positives on compact public JSON', () => {
    expect(hasAdultRestrictedTextContent('[ ADULT_ONLY ]\nsecret')).toBe(true);
    expect(hasAdultRestrictedTextContent('---\nrating_scope: adult_only\n---\nbody')).toBe(true);
    expect(hasAdultRestrictedTextContent('{"adult_only":true,"x":"y"}')).toBe(true);
    expect(hasAdultRestrictedTextContent('{"ok":true,"count":3}')).toBe(false);
    expect(hasAdultRestrictedTextContent('# 普通公开笔记\n没有任何受限内容。')).toBe(false);
  });
});

describe('Round 24 — Macro P2-2: resolveProjectEffectiveRatingTrack `.md` chapterId normalization', () => {
  it('normalizes trailing `.md` (case-insensitive) in options.targetChapterId and readContext fields in dual_track_hybrid', () => {
    const home = setupFreshHome('r24-p2-2');
    const { projectDir } = seedProject(home, 'dual_track_hybrid');

    // Sanity check alignment with readProjectChapterTrackMetadata & buildProjectChapterTrackMap
    expect(readProjectChapterTrackMetadata(projectDir, 'ch-001.md')?.distributionMode).toBe(
      'internal_unlocked',
    );
    expect(buildProjectChapterTrackMap(projectDir).get('ch-001')?.distributionMode).toBe(
      'internal_unlocked',
    );

    // Direct targetChapterId with `.md` / `.MD` / whitespace
    const lowerMd = resolveProjectEffectiveRatingTrack(projectDir, {
      targetChapterId: 'ch-001.md',
    });
    expect(lowerMd.track).toBe('dual_track_adult');
    expect(lowerMd.allowAdult).toBe(true);

    const upperMd = resolveProjectEffectiveRatingTrack(projectDir, {
      targetChapterId: '  ch-001.MD  ',
    });
    expect(upperMd.track).toBe('dual_track_adult');
    expect(upperMd.allowAdult).toBe(true);

    // readContext variants carrying `.md`
    const fromRcTarget = resolveProjectEffectiveRatingTrack(projectDir, {
      readContext: { target: { chapterId: 'ch-001.md' } },
    });
    expect(fromRcTarget.track).toBe('dual_track_adult');
    expect(fromRcTarget.allowAdult).toBe(true);

    const fromRcChapterId = resolveProjectEffectiveRatingTrack(projectDir, {
      readContext: { chapterId: 'ch-001.md' },
    });
    expect(fromRcChapterId.track).toBe('dual_track_adult');
    expect(fromRcChapterId.allowAdult).toBe(true);

    // Public chapter `.md` remains dual_track_public (Fail-Closed)
    const pubMd = resolveProjectEffectiveRatingTrack(projectDir, { targetChapterId: 'ch-pub.md' });
    expect(pubMd.track).toBe('dual_track_public');
    expect(pubMd.allowAdult).toBe(false);

    // Degenerate `.md` fails closed
    const degenerate = resolveProjectEffectiveRatingTrack(projectDir, {
      targetChapterId: '  .md  ',
    });
    expect(degenerate.track).toBe('dual_track_public');
    expect(degenerate.allowAdult).toBe(false);

    // public_serialized never elevates even with `.md` on an internal_unlocked chapter
    const { projectDir: allAgesDir } = seedProject(home, 'public_serialized');
    const allAgesRes = resolveProjectEffectiveRatingTrack(allAgesDir, {
      targetChapterId: 'ch-001.md',
    });
    expect(allAgesRes.track).toBe('all_ages');
    expect(allAgesRes.allowAdult).toBe(false);
  });
});

describe('Round 24 — Micro P1-1: write_file dual-track write gate, previousContent sanitization & registerSelfWrite', () => {
  it('blocks write_file on adult targets and adult payloads in public_serialized without leaking previousContent or creating dirs', async () => {
    const home = setupFreshHome('r24-p1-1-pub');
    const { projectDir } = seedProject(home, 'public_serialized');

    const adultChPath = path.join(projectDir, 'chapters', 'ch-001.md');
    const adultChBefore = readFileSync(adultChPath, 'utf-8');

    // 1. Registered adult chapter rejected without leaking secret
    const err1 = await writeFileHandler({
      params: { filePath: 'chapters/ch-001.md', content: '# 试图覆写' },
      projectDir,
      sessionId: 's-r24',
      abort: new AbortController().signal,
    }).catch((e) => e);
    expect(err1).toBeInstanceOf(Error);
    expect((err1 as Error).message).toContain('dual-track-adult-write-denied');
    expect((err1 as Error).message).not.toContain('ADULT_CHAPTER_PRIVATE_BODY_SECRET');
    expect(readFileSync(adultChPath, 'utf-8')).toBe(adultChBefore);
    expect(state.registerSelfWrite).not.toHaveBeenCalled();

    // 2. Unregistered BOM adult chapter rejected
    await expect(
      writeFileHandler({
        params: { filePath: 'chapters/unreg-bom-adult.md', content: '# 覆写' },
        projectDir,
        sessionId: 's-r24',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // 3. Adult frontmatter setting file rejected
    await expect(
      writeFileHandler({
        params: { filePath: 'settings/secret-lore.md', content: '# 覆写' },
        projectDir,
        sessionId: 's-r24',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // 4. Adult-convention relative path rejected & parent dir not created
    await expect(
      writeFileHandler({
        params: { filePath: 'settings/r18/new-secret.md', content: '普通文本' },
        projectDir,
        sessionId: 's-r24',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);
    expect(existsSync(path.join(projectDir, 'settings', 'r18'))).toBe(false);

    // 5. DB-marked adult_only material rejected
    await expect(
      writeFileHandler({
        params: { filePath: 'materials/db-adult.md', content: '普通文本' },
        projectDir,
        sessionId: 's-r24',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // 6. Incoming content with adult frontmatter / inline bracket tag / adult JSON rejected
    for (const payload of [
      '---\nrating_scope: adult_only\n---\n正文',
      '普通开头\n[ ADULT_ONLY ]\n暗藏成人内容',
      '{"adult_only":true,"body":"secret"}',
    ]) {
      await expect(
        writeFileHandler({
          params: { filePath: 'notes/clean-target.md', content: payload },
          projectDir,
          sessionId: 's-r24',
          abort: new AbortController().signal,
        }),
      ).rejects.toThrow(/dual-track-adult-write-denied/);
    }
    expect(existsSync(path.join(projectDir, 'notes', 'clean-target.md'))).toBe(false);

    // 7. Legitimate public file overwrite succeeds, sanitizes metadata.previousContent, and invokes registerSelfWrite
    const pubNotePath = path.join(projectDir, 'notes', 'public-note.md');
    const pubRes = await writeFileHandler({
      params: { filePath: 'notes/public-note.md', content: '更新后的公开笔记' },
      projectDir,
      sessionId: 's-r24',
      abort: new AbortController().signal,
    });
    expect(pubRes.metadata?.existedBefore).toBe(true);
    expect(String(pubRes.metadata?.previousContent ?? '')).toContain('公开第一段');
    expect(String(pubRes.metadata?.previousContent ?? '')).not.toContain(
      'UNCLOSED_NOTE_ADULT_SECRET',
    );
    expect(String(pubRes.metadata?.previousContent ?? '')).not.toContain('尾部秘密段');
    expect(readFileSync(pubNotePath, 'utf-8')).toBe('更新后的公开笔记');
    expect(state.registerSelfWrite).toHaveBeenCalledWith(pubNotePath);

    // 8. Benign compact JSON writes succeed without false positives
    const jsonRes = await writeFileHandler({
      params: { filePath: 'notes/meta.json', content: '{"ok":true,"count":3}' },
      projectDir,
      sessionId: 's-r24',
      abort: new AbortController().signal,
    });
    expect(jsonRes.metadata?.existedBefore).toBe(false);
    expect(readFileSync(path.join(projectDir, 'notes', 'meta.json'), 'utf-8')).toBe(
      '{"ok":true,"count":3}',
    );
  });

  it('enforces dual_track_hybrid chapter scope (allows adult chapter in adult scope, blocks cross-track writes)', async () => {
    const home = setupFreshHome('r24-p1-1-hybrid');
    const { projectDir } = seedProject(home, 'dual_track_hybrid');
    const ordered = ['ep-pub', 'ep-adult'];
    const pubScope = makeBoundedReadContext(ordered, 0, 'author');
    const adultScope = makeBoundedReadContext(ordered, 1, 'author');

    // Public scope cannot write adult chapter
    await expect(
      writeFileHandler({
        params: { filePath: 'chapters/ch-001.md', content: '# 越权覆盖' },
        projectDir,
        sessionId: 's-r24-h',
        readContext: pubScope,
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // Adult scope CAN write adult chapter and preserves original previousContent + calls registerSelfWrite
    const adultChPath = path.join(projectDir, 'chapters', 'ch-001.md');
    const adultWriteRes = await writeFileHandler({
      params: { filePath: 'chapters/ch-001.md', content: '# 第二章 解限\n\n合法双轨成人更新' },
      projectDir,
      sessionId: 's-r24-h',
      readContext: adultScope,
      abort: new AbortController().signal,
    });
    expect(String(adultWriteRes.metadata?.previousContent ?? '')).toContain(
      'ADULT_CHAPTER_PRIVATE_BODY_SECRET',
    );
    expect(readFileSync(adultChPath, 'utf-8')).toContain('合法双轨成人更新');
    expect(state.registerSelfWrite).toHaveBeenCalledWith(adultChPath);

    // Adult scope STILL cannot write adult content into a PUBLIC chapter
    await expect(
      writeFileHandler({
        params: {
          filePath: 'chapters/ch-pub.md',
          content: '# 第一章\n<adult_only>污染公开章</adult_only>',
        },
        projectDir,
        sessionId: 's-r24-h',
        readContext: adultScope,
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // Adult scope writing clean public text into a PUBLIC chapter sanitizes previousContent
    const pubChWrite = await writeFileHandler({
      params: { filePath: 'chapters/ch-pub.md', content: '# 第一章\n\n纯公开改稿' },
      projectDir,
      sessionId: 's-r24-h',
      readContext: adultScope,
      abort: new AbortController().signal,
    });
    expect(String(pubChWrite.metadata?.previousContent ?? '')).toContain('风雪古城里的公开段落');
    expect(String(pubChWrite.metadata?.previousContent ?? '')).not.toContain(
      'INLINE_CH_ADULT_SECRET',
    );
  });

  it('allows adult writes in adult_native_r18 projects', async () => {
    const home = setupFreshHome('r24-p1-1-r18');
    const { projectDir } = seedProject(home, 'adult_native_r18');

    const targetPath = path.join(projectDir, 'settings', 'r18', 'lore.md');
    const res = await writeFileHandler({
      params: {
        filePath: 'settings/r18/lore.md',
        content: '---\nrating_scope: adult_only\n---\n成人原轨设定',
      },
      projectDir,
      sessionId: 's-r24-r18',
      abort: new AbortController().signal,
    });
    expect(res.metadata?.existedBefore).toBe(false);
    expect(readFileSync(targetPath, 'utf-8')).toContain('成人原轨设定');
    expect(state.registerSelfWrite).toHaveBeenCalledWith(targetPath);
  });

  it('wires write_file into toolExecution bestEffortWriteScope so adult chapter readContext flows through handleToolExecute', async () => {
    const home = setupFreshHome('r24-p1-1-exec');
    const { projectDir } = seedProject(home, 'dual_track_hybrid');
    const ordered = ['ep-pub', 'ep-adult'];
    const adultScope = makeBoundedReadContext(ordered, 1, 'author');
    const pubScope = makeBoundedReadContext(ordered, 0, 'author');

    // 1. Adult chapter readContext -> bestEffortWriteScope fetches it -> adult note write succeeds
    state.readNativeReadContext.mockResolvedValue({ status: 'qualified', context: adultScope });
    const okRes = await handleToolExecute({
      toolId: 'write_file',
      params: {
        filePath: 'notes/adult-scene.md',
        content: '<adult_only>合法双轨成人笔记</adult_only>',
      },
      projectDir,
      sessionId: 's-r24-exec-1',
      abort: new AbortController().signal,
      nativeTurnReference: {
        originalRequestId: 'req-adult-1',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'msg-1',
          callId: 'call-1',
          callIndex: 0,
          toolName: 'write_file',
        },
      },
    });
    expect(okRes.output).toContain('已写入 notes/adult-scene.md');
    expect(readFileSync(path.join(projectDir, 'notes', 'adult-scene.md'), 'utf-8')).toContain(
      '合法双轨成人笔记',
    );
    expect(state.readNativeReadContext).toHaveBeenCalled();

    // 2. Public chapter readContext -> bestEffortWriteScope fetches it -> adult note write denied
    state.readNativeReadContext.mockResolvedValue({ status: 'qualified', context: pubScope });
    await expect(
      handleToolExecute({
        toolId: 'write_file',
        params: {
          filePath: 'notes/forbidden-adult.md',
          content: '<adult_only>越轨成人笔记</adult_only>',
        },
        projectDir,
        sessionId: 's-r24-exec-2',
        abort: new AbortController().signal,
        nativeTurnReference: {
          originalRequestId: 'req-pub-1',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-2',
            callId: 'call-2',
            callIndex: 0,
            toolName: 'write_file',
          },
        },
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);
    expect(existsSync(path.join(projectDir, 'notes', 'forbidden-adult.md'))).toBe(false);
  });
});
