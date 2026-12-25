/**
 * Round 28 (Convergence #24) Regression Suite:
 * - [Macro P1-1] `review_existing_chapter` / `reviewExistingChapterForProject`:
 *   00000 showcase billing guard, chapterId traversal + chapters/ & internal metadata containment,
 *   pre-read EffectiveRatingTrack exclusion + decodeFileToUtf8 + post-read restricted frontmatter block,
 *   and inline restricted block stripping prior to Lint / redlines / reader-audit LLM.
 * - [Macro P1-2] `chapter_write` (`chapterHandlers.ts` & `workbenchEffects.ts`):
 *   chapterId traversal rejection, strict `chapters/` containment + `assertWritableSafePath` +
 *   `assertNotInternalProjectMetadataPath`, inline adult restricted content blocking under `!allowAdult`,
 *   and `workbenchEffectTargets` / `assertWorkbenchSourceEffectSupported` chapterId validation.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWritingRulesConfig, type NativeReadContext } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  runAgentWithExplicitSystem: vi.fn(),
  readNativeReadContext: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), send: vi.fn(), removeListener: vi.fn() },
  contextBridge: { exposeInMainWorld: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  session: { defaultSession: { setProxy: vi.fn().mockResolvedValue(undefined) } },
  net: { fetch: vi.fn() },
}));

vi.mock('../main/db/index', () => ({
  closeDb: vi.fn(),
  getDb: () => {
    throw new Error('Round 28 isolated test uses filesystem without SQLite');
  },
}));

vi.mock('../main/ipc/agentIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/agentIpc')>();
  return {
    ...actual,
    getAgentRuntime: () => ({
      runAgentWithExplicitSystem: mocks.runAgentWithExplicitSystem,
    }),
  };
});

vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...actual,
    assertNativeChapterSourceCurrent: vi.fn(async () => undefined),
  };
});

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { allowPath, allowReadableStaticRoot, revokePath } from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
} from '../main/core/showcaseExecutionPolicy';
import { reviewExistingChapterForProject } from '../main/ipc/closureChainIpc';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { chapterWriteHandler } from '../main/ipc/toolHandlers/chapterHandlers';
import {
  assertWorkbenchSourceEffectSupported,
  workbenchEffectTargets,
} from '../main/core/workbenchEffects';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';

function makeAuthorWholeBookReadContext(): NativeReadContext {
  return {
    workId: 'work-r28',
    h: { kind: 'whole-book-author-plan' },
    t: { kind: 'whole-book' },
    pov: { kind: 'author' },
    presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2'] },
    contextSha256: 'sha256-r28-fixture',
  } as unknown as NativeReadContext;
}

function seedProject(
  dir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  chapters?: Array<Record<string, unknown>>,
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  const base = createEmptyProjectDocument(`R28-${profile}`, 'novel');
  saveProject(dir, base as never);
  const yamlPath = path.join(dir, 'project.yaml');
  const parsed = yaml.parse(readFileSync(yamlPath, 'utf-8')) as Record<string, unknown>;
  parsed.episode_outlines = [
    { id: 'ep-1', index: 0, title: '第一章', summary: '公开开场' },
    { id: 'ep-2', index: 1, title: '第二章', summary: '进阶剧情' },
  ];
  parsed.novel = {
    chapters: chapters ?? [
      {
        id: 'ch-1',
        title: '风雪客栈',
        sort_order: 0,
        episodeRefs: ['ep-1'],
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
      },
    ],
  };
  writeFileSync(yamlPath, yaml.stringify(parsed), 'utf-8');
  const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: profile });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    `${JSON.stringify(rules, null, 2)}\n`,
    'utf-8',
  );
}

describe('Round 28 (Convergence #24): review_existing_chapter & chapter_write Security/Billing/Fence Fixes', () => {
  let rootTempDir: string;
  let publicDir: string;
  let dualDir: string;
  let r18Dir: string;
  let readonlyStaticDir: string;
  let showcaseDir: string;
  let prevReadNativeReadContext: typeof nativeDialoguePorts.readNativeReadContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runAgentWithExplicitSystem.mockResolvedValue({ content: '读者审读结论：节奏清晰。' });

    rootTempDir = mkdtempSync(path.join(tmpdir(), 'closure-r28-ch-sec-'));
    publicDir = path.join(rootTempDir, 'book-public');
    dualDir = path.join(rootTempDir, 'book-dual');
    r18Dir = path.join(rootTempDir, 'book-r18');
    readonlyStaticDir = path.join(rootTempDir, 'book-readonly-static');
    showcaseDir = path.join(rootTempDir, SHOWCASE_SANDBOX_SUBDIR);

    seedProject(publicDir, 'public_serialized', [
      {
        id: 'ch-1',
        title: '公开章',
        sort_order: 0,
        episodeRefs: ['ep-1'],
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
      },
      {
        id: 'ch-adult-meta',
        title: '内部解限章',
        sort_order: 1,
        episodeRefs: ['ep-2'],
        distribution_mode: 'internal_unlocked',
        sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-adult-meta.md' }],
      },
      {
        id: 'ch-adult-subdir',
        title: '子目录成人章',
        sort_order: 2,
        sections: [{ id: 's3', sort_order: 0, content_file: 'chapters/r18/bonus.md' }],
      },
      {
        id: 'ch-escape-parent',
        title: '越界配置章',
        sort_order: 3,
        sections: [{ id: 's4', sort_order: 0, content_file: 'project.yaml' }],
      },
      {
        id: 'ch-escape-meta',
        title: '内部元数据章',
        sort_order: 4,
        sections: [{ id: 's5', sort_order: 0, content_file: 'chapters/.closure/secret.md' }],
      },
    ]);

    seedProject(dualDir, 'dual_track_hybrid', [
      {
        id: 'ch-pub',
        title: '双轨公开章',
        sort_order: 0,
        episodeRefs: ['ep-1'],
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-pub.md' }],
      },
      {
        id: 'ch-dual-adult',
        title: '双轨解限章',
        sort_order: 1,
        episodeRefs: ['ep-2'],
        distribution_mode: 'internal_unlocked',
        sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-dual-adult.md' }],
      },
    ]);

    seedProject(r18Dir, 'adult_native_r18');
    seedProject(readonlyStaticDir, 'public_serialized');
    seedProject(showcaseDir, 'public_serialized');

    writeFileSync(
      path.join(showcaseDir, 'chapters', 'ch-1.md'),
      '# 示范章\n米浴站在跑道起点。\n',
      'utf-8',
    );

    allowPath(publicDir);
    allowPath(dualDir);
    allowPath(r18Dir);
    revokePath(readonlyStaticDir);
    allowReadableStaticRoot(readonlyStaticDir);
    allowReadableStaticRoot(showcaseDir);

    prevReadNativeReadContext = nativeDialoguePorts.readNativeReadContext;
    nativeDialoguePorts.readNativeReadContext = vi.fn(async () => ({
      status: 'qualified',
      context: makeAuthorWholeBookReadContext(),
    })) as never;
  });

  afterEach(() => {
    nativeDialoguePorts.readNativeReadContext = prevReadNativeReadContext;
    revokePath(publicDir);
    revokePath(dualDir);
    revokePath(r18Dir);
    revokePath(readonlyStaticDir);
    revokePath(showcaseDir);
    rmBestEffort(rootTempDir);
  });

  describe('1. [Macro P1-1] review_existing_chapter / reviewExistingChapterForProject', () => {
    it('blocks 00000 showcase sandbox billing at both service and toolExecution entry points', async () => {
      await expect(
        reviewExistingChapterForProject({
          projectPath: showcaseDir,
          sessionId: 'sess-r28-showcase',
          chapterId: 'ch-1',
        }),
      ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);

      await expect(
        handleToolExecute({
          toolId: 'review_existing_chapter',
          params: { chapterId: 'ch-1' },
          projectDir: showcaseDir,
          sessionId: 'sess-r28-showcase',
          abort: new AbortController().signal,
          nativeTurnReference: {
            sessionId: 'sess-r28-showcase',
            originalRequestId: 'req-showcase',
          },
        }),
      ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);

      expect(mocks.runAgentWithExplicitSystem).not.toHaveBeenCalled();
    });

    it('rejects traversal, single-dot, trailing dot/space, and ASCII control-char chapterIds in both toolExecution and reviewExistingChapterForProject', async () => {
      const badIds = [
        '../project.yaml',
        '..\\settings\\lore',
        'sub/ch-1',
        'C:evil',
        'ch-1\0',
        '..',
        '.',
        '..md',
        'ch-1.',
        'ch-1 ',
        'ch-1 .md',
        'ch-1\n',
        'ch-1\t',
        'ch-1\x7f',
      ];

      for (const badId of badIds) {
        await expect(
          reviewExistingChapterForProject({
            projectPath: publicDir,
            sessionId: 'sess-r28-bad',
            chapterId: badId,
          }),
        ).rejects.toThrow(/invalid-chapter-id/);

        const execRes = await handleToolExecute({
          toolId: 'review_existing_chapter',
          params: { chapterId: badId },
          projectDir: publicDir,
          sessionId: 'sess-r28-bad',
          abort: new AbortController().signal,
          nativeTurnReference: { sessionId: 'sess-r28-bad', originalRequestId: 'req-bad' },
        });
        expect(execRes.metadata?.ok).toBe(false);
        expect(execRes.metadata?.reason).toBe('invalid-chapter-id');
      }
      expect(mocks.runAgentWithExplicitSystem).not.toHaveBeenCalled();
    });

    it('enforces chapters/ strict containment and blocks internal metadata content_file paths', async () => {
      mkdirSync(path.join(publicDir, 'chapters', '.closure'), { recursive: true });
      writeFileSync(
        path.join(publicDir, 'chapters', '.closure', 'secret.md'),
        '# 内部机密\n不可读\n',
        'utf-8',
      );

      await expect(
        reviewExistingChapterForProject({
          projectPath: publicDir,
          sessionId: 'sess-r28-fence',
          chapterId: 'ch-escape-parent',
        }),
      ).rejects.toThrow(/strictly inside base directory/i);

      await expect(
        reviewExistingChapterForProject({
          projectPath: publicDir,
          sessionId: 'sess-r28-fence',
          chapterId: 'ch-escape-meta',
        }),
      ).rejects.toThrow(/internal project metadata path/i);

      expect(mocks.runAgentWithExplicitSystem).not.toHaveBeenCalled();
    });

    it('blocks adult chapters before disk read, blocks UTF-16 restricted frontmatter via decodeFileToUtf8, and strips inline restricted blocks before Lint/Redlines/Reader-Audit', async () => {
      writeFileSync(
        path.join(publicDir, 'chapters', 'ch-adult-meta.md'),
        '# 内部解限章\n成人正文_ADULT_META。\n',
        'utf-8',
      );
      mkdirSync(path.join(publicDir, 'chapters', 'r18'), { recursive: true });
      writeFileSync(
        path.join(publicDir, 'chapters', 'r18', 'bonus.md'),
        '# 子目录成人\n成人正文_R18_SUBDIR。\n',
        'utf-8',
      );
      writeFileSync(
        path.join(publicDir, 'chapters', 'r18.extra.md'),
        '# 路径成人\n成人正文_R18_PREFIX。\n',
        'utf-8',
      );

      // UTF-16LE with BOM chapter carrying restricted adult_only frontmatter (bypasses naive UTF-8 head reads)
      const utf16AdultContent =
        '---\ntitle: 隐蔽成人章\nadult_only: true\n---\nUTF16_ADULT_SECRET 正文。\n';
      const utf16Buf = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(utf16AdultContent, 'utf16le'),
      ]);
      writeFileSync(path.join(publicDir, 'chapters', 'ch-utf16-adult.md'), utf16Buf);

      // Blocked pre-read (project metadata / restricted adult path) and post-read (UTF-16 frontmatter)
      for (const id of ['ch-adult-meta', 'ch-adult-subdir', 'r18.extra', 'ch-utf16-adult']) {
        const res = await reviewExistingChapterForProject({
          projectPath: publicDir,
          sessionId: 'sess-r28-track',
          chapterId: id,
        });
        expect(res.ok).toBe(false);
        expect(res.error).toBe(`章节文件不存在（chapters/${id}.md）`);
        expect(res.output).not.toContain('r18/bonus.md');
        expect(res.error).not.toContain('r18/bonus.md');
        expect(res.readerAuditText).toBeUndefined();
      }
      expect(mocks.runAgentWithExplicitSystem).not.toHaveBeenCalled();

      // Chapter whose entire body is inside <adult_only> becomes empty after stripping -> never calls LLM
      writeFileSync(
        path.join(publicDir, 'chapters', 'ch-all-inline-adult.md'),
        '<adult_only>ONLY_ADULT_SECRET</adult_only>\n',
        'utf-8',
      );
      const emptyAfterStrip = await reviewExistingChapterForProject({
        projectPath: publicDir,
        sessionId: 'sess-r28-track',
        chapterId: 'ch-all-inline-adult',
      });
      expect(emptyAfterStrip.ok).toBe(false);
      expect(emptyAfterStrip.error).toBe('章节正文为空');
      expect(mocks.runAgentWithExplicitSystem).not.toHaveBeenCalled();

      // Public chapter with mixed clean prose + inline restricted blocks -> stripped before Lint/Redlines/LLM
      writeFileSync(
        path.join(publicDir, 'chapters', 'ch-1.md'),
        [
          '# 公开章',
          '林青推开木门，风雪扑面而来。',
          '<!-- ADULT_ONLY -->HTML_ADULT_LEAK_TOKEN<!-- /ADULT_ONLY -->',
          '<adult_only>XML_ADULT_LEAK_TOKEN</adult_only>',
          '[ADULT_ONLY]BRACKET_ADULT_LEAK_TOKEN[/ADULT_ONLY]',
          '他低头拍去肩头积雪，迈步走进客栈。',
        ].join('\n'),
        'utf-8',
      );

      const cleanRes = await reviewExistingChapterForProject({
        projectPath: publicDir,
        sessionId: 'sess-r28-track',
        chapterId: 'ch-1',
      });
      expect(cleanRes.ok).toBe(true);
      expect(mocks.runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
      const llmVars = mocks.runAgentWithExplicitSystem.mock.calls[0]![2] as Record<string, unknown>;
      const sentDraft = String(llmVars.draftText ?? '');
      expect(sentDraft).toContain('林青推开木门');
      expect(sentDraft).toContain('迈步走进客栈');
      expect(sentDraft).not.toContain('HTML_ADULT_LEAK_TOKEN');
      expect(sentDraft).not.toContain('XML_ADULT_LEAK_TOKEN');
      expect(sentDraft).not.toContain('BRACKET_ADULT_LEAK_TOKEN');
      expect(cleanRes.output).not.toContain('HTML_ADULT_LEAK_TOKEN');
      expect(cleanRes.output).not.toContain('XML_ADULT_LEAK_TOKEN');
      expect(cleanRes.output).not.toContain('BRACKET_ADULT_LEAK_TOKEN');
    });

    it('permits legitimate adult chapters under adult_native_r18 and dual_track_hybrid internal_unlocked', async () => {
      writeFileSync(
        path.join(r18Dir, 'chapters', 'ch-1.md'),
        '---\nadult_only: true\n---\n# 成人原轨章\n<adult_only>R18_NATIVE_KEPT</adult_only>\n正文收尾。\n',
        'utf-8',
      );
      const r18Res = await reviewExistingChapterForProject({
        projectPath: r18Dir,
        sessionId: 'sess-r28-r18',
        chapterId: 'ch-1',
      });
      expect(r18Res.ok).toBe(true);
      expect(mocks.runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
      const r18Vars = mocks.runAgentWithExplicitSystem.mock.calls[0]![2] as Record<string, unknown>;
      expect(String(r18Vars.draftText ?? '')).toContain('R18_NATIVE_KEPT');

      writeFileSync(
        path.join(dualDir, 'chapters', 'ch-dual-adult.md'),
        '# 双轨解限章\n<adult_only>DUAL_ADULT_KEPT</adult_only>\n正轨收尾。\n',
        'utf-8',
      );
      const dualRes = await reviewExistingChapterForProject({
        projectPath: dualDir,
        sessionId: 'sess-r28-dual',
        chapterId: 'ch-dual-adult',
      });
      expect(dualRes.ok).toBe(true);
      expect(mocks.runAgentWithExplicitSystem).toHaveBeenCalledTimes(2);
      const dualVars = mocks.runAgentWithExplicitSystem.mock.calls[1]![2] as Record<
        string,
        unknown
      >;
      expect(String(dualVars.draftText ?? '')).toContain('DUAL_ADULT_KEPT');
    });
  });

  describe('2. [Macro P1-2] chapter_write path containment, writable guard & inline adult block interception', () => {
    it('rejects traversal, single-dot, trailing dot/space, and control-char chapterIds in chapterWriteHandler without touching disk', async () => {
      const badIds = [
        '../project.yaml',
        '..\\project.yaml',
        'sub/ch-9',
        'C:evil',
        'ch-9\0',
        '..',
        '.',
        '..md',
        'ch-9.',
        'ch-9 ',
        'ch-9 .md',
        'ch-9\n',
        'ch-9\t',
        'ch-9\x7f',
        '',
      ];
      const projectYamlBefore = readFileSync(path.join(publicDir, 'project.yaml'), 'utf-8');

      for (const badId of badIds) {
        await expect(
          chapterWriteHandler({
            params: { chapterId: badId, content: '# 越界写入尝试\n恶意覆盖' },
            projectDir: publicDir,
            sessionId: 'sess-r28-write',
            abort: new AbortController().signal,
          }),
        ).rejects.toThrow(/invalid-chapter-id/);
      }
      expect(readFileSync(path.join(publicDir, 'project.yaml'), 'utf-8')).toBe(projectYamlBefore);
    });

    it('enforces assertWritableSafePath (blocking readonly static roots and 00000 showcase sandbox) and strict chapters/ symlink containment', async () => {
      await expect(
        chapterWriteHandler({
          params: { chapterId: 'ch-ro', content: '# 只读根拒写\n内容' },
          projectDir: readonlyStaticDir,
          sessionId: 'sess-r28-ro',
          abort: new AbortController().signal,
        }),
      ).rejects.toThrow(/Path outside writable scope/);
      expect(existsSync(path.join(readonlyStaticDir, 'chapters', 'ch-ro.md'))).toBe(false);

      await expect(
        chapterWriteHandler({
          params: { chapterId: 'ch-showcase-write', content: '# 示范书拒写\n内容' },
          projectDir: showcaseDir,
          sessionId: 'sess-r28-showcase',
          abort: new AbortController().signal,
        }),
      ).rejects.toThrow(/Path outside writable scope|showcase-sandbox-readonly/);
      expect(existsSync(path.join(showcaseDir, 'chapters', 'ch-showcase-write.md'))).toBe(false);

      // Even if showcaseDir were temporarily allowed via writable roots, ShowcaseSandboxReadonlyError still blocks it
      allowPath(showcaseDir);
      await expect(
        chapterWriteHandler({
          params: { chapterId: 'ch-showcase-write-2', content: '# 示范书二次拒写\n内容' },
          projectDir: showcaseDir,
          sessionId: 'sess-r28-showcase',
          abort: new AbortController().signal,
        }),
      ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);
      expect(existsSync(path.join(showcaseDir, 'chapters', 'ch-showcase-write-2.md'))).toBe(false);

      // Symlink inside chapters/ pointing to project.yaml outside chapters/ must be blocked by assertStrictlyInside
      const linkPath = path.join(publicDir, 'chapters', 'ch-symlink.md');
      let symlinkCreated = false;
      try {
        symlinkSync(path.join(publicDir, 'project.yaml'), linkPath, 'file');
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode / SeCreateSymbolicLinkPrivilege may disallow file symlinks
      }
      if (symlinkCreated) {
        const yamlBefore = readFileSync(path.join(publicDir, 'project.yaml'), 'utf-8');
        await expect(
          chapterWriteHandler({
            params: { chapterId: 'ch-symlink', content: '# 软链越界\n覆写' },
            projectDir: publicDir,
            sessionId: 'sess-r28-symlink',
            abort: new AbortController().signal,
          }),
        ).rejects.toThrow(/strictly inside base directory/i);
        expect(readFileSync(path.join(publicDir, 'project.yaml'), 'utf-8')).toBe(yamlBefore);
      }
    });

    it('blocks inline adult restricted content in chapter_write under !allowAdult while allowing benign prose and adult_native_r18 writes', async () => {
      const restrictedPayloads = [
        '# 第一章\n正常开头。\n<adult_only>秘密成人段</adult_only>\n结尾。',
        '# 第一章\n正常开头。\n<!-- ADULT_ONLY -->HTML限制块<!-- /ADULT_ONLY -->\n结尾。',
        '# 第一章\n正常开头。\n[ADULT_ONLY]方括号限制块[/ADULT_ONLY]\n结尾。',
        '# 第一章\n尺度轨：R18\n秘密内容。',
      ];

      for (let i = 0; i < restrictedPayloads.length; i++) {
        const targetId = `ch-inline-blocked-${i}`;
        await expect(
          chapterWriteHandler({
            params: { chapterId: targetId, content: restrictedPayloads[i]! },
            projectDir: publicDir,
            sessionId: 'sess-r28-inline',
            abort: new AbortController().signal,
          }),
        ).rejects.toThrow(/dual-track-adult-write-denied/);
        expect(existsSync(path.join(publicDir, 'chapters', `${targetId}.md`))).toBe(false);
      }

      // Pre-existing public file containing inline <adult_only> must still fail closed on exact-match no-op (zero content-match oracle)
      const existingInlinePath = path.join(publicDir, 'chapters', 'ch-existing-inline.md');
      const existingInlineBody =
        '# 公开章\n正常开头。\n<adult_only>NOOP_ORACLE_SECRET</adult_only>\n结尾。';
      writeFileSync(existingInlinePath, existingInlineBody, 'utf-8');
      await expect(
        chapterWriteHandler({
          params: { chapterId: 'ch-existing-inline', content: existingInlineBody },
          projectDir: publicDir,
          sessionId: 'sess-r28-inline-noop',
          abort: new AbortController().signal,
        }),
      ).rejects.toThrow(/dual-track-adult-write-denied/);

      // Clean public chapter write succeeds (including .md suffix normalization)
      const okWrite = await chapterWriteHandler({
        params: { chapterId: '第02章.md', content: '# 第02章\n林青在客栈窗边听雪落。' },
        projectDir: publicDir,
        sessionId: 'sess-r28-ok',
        abort: new AbortController().signal,
      });
      expect(okWrite.title).toBe('chapter_write: 第02章');
      expect(readFileSync(path.join(publicDir, 'chapters', '第02章.md'), 'utf-8')).toContain(
        '听雪落',
      );

      // adult_native_r18 permits inline <adult_only> blocks
      const r18Write = await chapterWriteHandler({
        params: {
          chapterId: 'ch-r18-ok',
          content: '# 成人章\n<adult_only>合法成人轨道内容</adult_only>',
        },
        projectDir: r18Dir,
        sessionId: 'sess-r28-r18-ok',
        abort: new AbortController().signal,
      });
      expect(r18Write.title).toBe('chapter_write: ch-r18-ok');
      expect(readFileSync(path.join(r18Dir, 'chapters', 'ch-r18-ok.md'), 'utf-8')).toContain(
        '合法成人轨道内容',
      );
    });

    it('rejects illegal chapterIds and trims valid chapterIds in workbenchEffectTargets and assertWorkbenchSourceEffectSupported', () => {
      const badIds = [
        '../project.yaml',
        '..\\project.yaml',
        'sub/ch-1',
        'C:evil',
        'ch-1\0',
        '..',
        '.',
        '..md',
        'ch-1.',
        'ch-1 ',
        'ch-1 .md',
        'ch-1\n',
        'ch-1\t',
        'ch-1\x7f',
      ];

      for (const badId of badIds) {
        expect(() =>
          workbenchEffectTargets('chapter_write', { chapterId: badId }, publicDir),
        ).toThrow(/workbench-effect-chapter-id-invalid/);
        expect(() =>
          assertWorkbenchSourceEffectSupported('chapter_write', { chapterId: badId }, publicDir),
        ).toThrow(/chapter_write-invalid-chapter-id/);
      }

      expect(() =>
        assertWorkbenchSourceEffectSupported('chapter_write', { chapterId: '' }, publicDir),
      ).toThrow(/chapter_write-invalid-chapter-id/);

      expect(workbenchEffectTargets('chapter_write', { chapterId: 'ch-0001' }, publicDir)).toEqual([
        { domain: 'chapter', id: 'ch-0001' },
      ]);
      expect(
        workbenchEffectTargets('chapter_write', { chapterId: '  ch-0001' }, publicDir),
      ).toEqual([{ domain: 'chapter', id: 'ch-0001' }]);
      expect(
        workbenchEffectTargets('chapter_write', { chapterId: '第02章.md' }, publicDir),
      ).toEqual([{ domain: 'chapter', id: '第02章.md' }]);
      expect(workbenchEffectTargets('chapter_write', { chapterId: '第 2 章' }, publicDir)).toEqual([
        { domain: 'chapter', id: '第 2 章' },
      ]);
      expect(() =>
        assertWorkbenchSourceEffectSupported('chapter_write', { chapterId: 'ch-0001' }, publicDir),
      ).not.toThrow();
      expect(() =>
        assertWorkbenchSourceEffectSupported(
          'chapter_write',
          { chapterId: '  ch-0001' },
          publicDir,
        ),
      ).not.toThrow();
      expect(() =>
        assertWorkbenchSourceEffectSupported(
          'chapter_write',
          { chapterId: '第02章.md' },
          publicDir,
        ),
      ).not.toThrow();
      expect(() =>
        assertWorkbenchSourceEffectSupported('chapter_write', { chapterId: '第 2 章' }, publicDir),
      ).not.toThrow();
    });
  });
});
