// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  createDefaultWritingRulesConfig,
  manuscriptExportSnapshotSchema,
  type ClosureDesktopApi,
  type ImportedFont,
  type ManuscriptExportSnapshot,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  makeAtlasCommand,
  redoAtlasCommand,
  undoAtlasCommand,
  type AtlasWorkspace as Workspace,
  type CollectionName,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { ExportDialog, buildEpub3FallbackPackage } from '../src/shared/components/ExportDialog';
import {
  injectImportedFonts,
  isSafeImportedFontDataUrl,
  sanitizeCssFontFamily,
} from '../src/shared/components/settings/fonts';
import { selectReplayableAtlasHistoryTargets } from '../src/features/atlas/AtlasEditor';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import type { EditorDelivery } from '../src/features/atlas/ports';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { STORAGE_KEYS, writeTypedStorage } from '../src/shared/store/storage';
import { translate } from '../src/shared/i18n/useI18n';
import { sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function buildExportSnapshot(
  projectPath: string,
  registryId: string,
  entries: ReadonlyArray<{
    id: string;
    title: string;
    relPath: string;
    body: string;
    hashChar: string;
  }>,
): ManuscriptExportSnapshot {
  const work = { namespace: 'project' as const, registryId, workId: 'work-micro3' };
  const docHash = 'b'.repeat(64);
  let totalBytes = 0;
  const chapters = entries.map((entry, idx) => {
    const byteLength = new TextEncoder().encode(entry.body).length;
    totalBytes += byteLength;
    const fileHash = entry.hashChar.repeat(64);
    const absPath = `${projectPath}/${entry.relPath}`;
    const proof = {
      relativePath: entry.relPath,
      absolutePath: absPath,
      realPath: absPath,
      byteLength,
      sha256: fileHash,
      sourceRef: {
        work,
        domain: 'chapter-file' as const,
        sourceId: entry.id,
        clock: 'chapter-file-sha' as const,
        revision: fileHash,
        contentHash: fileHash,
        locator: { kind: 'chapter-file' as const, key: entry.relPath },
      },
    };
    return {
      id: entry.id,
      title: entry.title,
      sortOrder: idx,
      body: entry.body,
      sections: [
        {
          id: `${entry.id}-main`,
          sortOrder: 0,
          contentFile: entry.relPath,
          content: entry.body,
          proof,
        },
      ],
    };
  });

  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000333',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath,
    realProjectPath: projectPath,
    work,
    project: { name: '微镜三号测试书', type: 'novel', version: 3 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${projectPath}/project.yaml`,
      realPath: `${projectPath}/project.yaml`,
      byteLength: 100,
      sha256: docHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '3',
        contentHash: docHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters,
    totalManuscriptBytes: totalBytes,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: 'e'.repeat(64),
  });
}

async function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () =>
      resolve(new TextDecoder().decode(new Uint8Array(reader.result as ArrayBuffer)));
    reader.readAsArrayBuffer(blob);
  });
}

const anchorClick = vi
  .spyOn(HTMLAnchorElement.prototype, 'click')
  .mockImplementation(() => undefined);
const createUrl = vi.fn((_blob: Blob) => 'blob:p1m3-micro3');
const revokeUrl = vi.fn();
const origCreateUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const origRevokeUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrl });

afterAll(() => {
  anchorClick.mockRestore();
  if (origCreateUrl) Object.defineProperty(URL, 'createObjectURL', origCreateUrl);
  if (origRevokeUrl) Object.defineProperty(URL, 'revokeObjectURL', origRevokeUrl);
});

describe('Micro Batch 3 — ExportDialog cold-cache dual-track race & Fail-Closed public_serialized filtering', () => {
  const proj: ProjectMeta = {
    projectId: '00301',
    name: '微镜三号测试书',
    path: 'C:/fixture/micro3-book',
    type: 'novel',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearCachedWritingRules();
    localStorage.clear();
    document.documentElement.dataset.motion = 'reduced';
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({ currentProject: null } as never);
    useAppStore.setState({
      currentProject: { ...proj },
      resolvedLocale: 'zh-CN',
      animationEffects: false,
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
      creativeFields: {},
      visualAssets: [],
      visualProposals: [],
    } as never);
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
  });

  it('awaits resolveExportWritingRules on cold cache before deciding dual_track_hybrid filtering and disk overrides', async () => {
    const rulesGate = deferred<ReturnType<typeof createDefaultWritingRulesConfig>>();
    const writingRulesRead = vi.fn(() => rulesGate.promise);
    const snapshot = buildExportSnapshot(proj.path, proj.projectId!, [
      {
        id: 'ch_1',
        title: '第1章 公开章',
        relPath: 'chapters/ch_1.md',
        body: [
          '---',
          'order: 0',
          '---',
          '# 第1章 公开章',
          '',
          '公开主线正文。<!-- 内部编辑注记 -->',
          '',
          '<!-- ADULT_ONLY -->',
          '内联受限成人块，冷缓存下也绝不可泄露。',
          '<!-- /ADULT_ONLY -->',
        ].join('\n'),
        hashChar: '1',
      },
      {
        id: 'ch_disk_r18',
        title: '第2章 磁盘解限章',
        relPath: 'chapters/ch_disk_r18.md',
        body: '---\norder: 1\n---\n# 第2章 磁盘解限章\n\n仅靠磁盘覆盖文件标记的 R18 正文。',
        hashChar: '2',
      },
    ]);

    const readFile = vi.fn(async (fp: string) => {
      if (fp.replace(/\\/g, '/').endsWith('settings/chapter-rule-overrides.json')) {
        return JSON.stringify({
          ch_disk_r18: { distributionPolicy: { distributionMode: 'internal_unlocked' } },
        });
      }
      return null;
    });
    const capture = vi.fn(async () => snapshot);
    const verify = vi.fn(async () => undefined);
    const exportVisualBundle = vi.fn(async () => ({ ok: false }));

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      setting: { loadWritingRules: writingRulesRead },
      fs: {
        captureManuscriptExportSnapshot: capture,
        assertManuscriptExportSnapshotCurrent: verify,
        readFile,
        writeFile: vi.fn(async () => true),
      },
      project: {
        syncChaptersMeta: vi.fn(async () => ({ ok: true })),
        saveProjectMeta: vi.fn(async () => ({ ok: true })),
      },
      visualStudio: {
        exportVisualPreflight: vi.fn(async () => ({
          hasCover: false,
          volumeCoverCoverage: { covered: 0, total: 0 },
          chapterIllustrationCount: 0,
          sceneIllustrationCount: 0,
          issues: [],
        })),
        exportVisualBundle,
      },
    };

    const onClose = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose} />
      </ClosureFluentProvider>,
    );

    // Click download immediately BEFORE mount useEffect writingRules.read resolves (cold cache race!)
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    // Capture must wait for resolveExportWritingRules!
    expect(capture).not.toHaveBeenCalled();

    await act(async () => {
      rulesGate.resolve(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
      );
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    const exported = await readBlobText(createUrl.mock.calls[0]![0]);
    expect(exported).toContain('公开主线正文。');
    expect(exported).not.toContain('磁盘覆盖文件标记的 R18 正文');
    expect(exported).not.toContain('内联受限成人块');
    expect(exported).not.toContain('内部编辑注记');
    expect(exported).not.toContain('<!--');
  });

  it('Fail-Closed filters legacy internal_unlocked chapters & strips restricted blocks even under public_serialized without calling fs.readFile', async () => {
    setCachedWritingRules(
      proj.path,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
    );
    writeTypedStorage(
      STORAGE_KEYS.writingChapterOverrides(proj.path),
      JSON.stringify({ ch_local_legacy: { distributionMode: 'internal_unlocked' } }),
    );

    const snapshot = buildExportSnapshot(proj.path, proj.projectId!, [
      {
        id: 'ch_pub',
        title: '第1章 清水主线',
        relPath: 'chapters/ch_pub.md',
        body: [
          '---',
          'order: 0',
          '---',
          '# 第1章 清水主线',
          '',
          '清水正文<系统消息>保留。',
          '',
          '[ADULT_ONLY] 遗留行级 R18 段落必须剔除。',
          '',
          '<!-- AUTHOR_ONLY -->作者秘密大纲<!-- /AUTHOR_ONLY -->',
        ].join('\n'),
        hashChar: '1',
      },
      {
        id: 'ch_fm_legacy',
        title: '遗留解锁章A',
        relPath: 'chapters/ch_fm_legacy.md',
        body: '---\norder: 1\ndistribution_mode: internal_unlocked\n---\n遗留R18正文A。',
        hashChar: '2',
      },
      {
        id: 'ch_local_legacy',
        title: '遗留解锁章B',
        relPath: 'chapters/ch_local_legacy.md',
        body: '---\norder: 2\n---\n遗留R18正文B。',
        hashChar: '3',
      },
    ]);

    const readFile = vi.fn(async () => 'MUST NOT BE CALLED FOR PUBLIC_SERIALIZED');
    const exportVisualBundle = vi.fn(async (input: Record<string, unknown>) => {
      // Return ok: true with a real EPUB3 buffer built from the sanitized input so we inspect bundleInput without triggering ok:false failure abort!
      return {
        ok: true,
        buffer: buildEpub3FallbackPackage({
          title: String(input.title ?? '测试'),
          chapters: (input.chapters as Array<{ id: string; title: string; body: string }>) ?? [],
          exportScope:
            (input.exportScope as 'public_only' | 'full_archive' | undefined) ?? 'public_only',
        }),
      };
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        captureManuscriptExportSnapshot: vi.fn(async () => snapshot),
        assertManuscriptExportSnapshotCurrent: vi.fn(async () => undefined),
        readFile,
        writeFile: vi.fn(async () => true),
      },
      project: {
        syncChaptersMeta: vi.fn(async () => ({ ok: true })),
        saveProjectMeta: vi.fn(async () => ({ ok: true })),
      },
      visualStudio: {
        exportVisualPreflight: vi.fn(async () => ({
          hasCover: false,
          volumeCoverCoverage: { covered: 0, total: 0 },
          chapterIllustrationCount: 0,
          sceneIllustrationCount: 0,
          issues: [],
        })),
        exportVisualBundle,
      },
    };

    // Export as EPUB 3 to test both bundleInput sanitization + exportScope + fallback EPUB 3 output!
    const onClose = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose} />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'EPUB 3' }));
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    expect(readFile).not.toHaveBeenCalled();

    // Verify bundleInput passed to Shell had exportScope='public_only' and already-sanitized chapters.
    expect(exportVisualBundle).toHaveBeenCalledTimes(1);
    const sentBundle = exportVisualBundle.mock.calls[0]![0] as {
      exportScope?: string;
      chapters: Array<{ id: string; body: string }>;
      visualOptions?: { publicOnlyRedaction?: boolean };
    };
    expect(sentBundle.exportScope).toBe('public_only');
    expect(sentBundle.visualOptions?.publicOnlyRedaction).toBe(true);
    expect(sentBundle.chapters.map((c) => c.id)).toEqual(['ch_pub']);
    expect(sentBundle.chapters[0]!.body).toContain('清水正文<系统消息>保留。');
    expect(sentBundle.chapters[0]!.body).not.toContain('遗留行级 R18');
    expect(sentBundle.chapters[0]!.body).not.toContain('作者秘密大纲');

    // Verify pure-TS EPUB 3 fallback output is equally clean.
    const epubText = await readBlobText(createUrl.mock.calls[0]![0]);
    expect(epubText).toContain('清水正文&lt;系统消息&gt;保留。');
    expect(epubText).not.toContain('遗留R18正文A');
    expect(epubText).not.toContain('遗留R18正文B');
    expect(epubText).not.toContain('遗留行级 R18');
    expect(epubText).not.toContain('作者秘密大纲');

    // Direct buildEpub3FallbackPackage contract check: public_only strips ADULT_ONLY & HTML comments; full_archive keeps adult prose.
    const epubChapter = {
      id: 'ch-epub',
      title: '第1章 雨夜',
      body: '公开段。\n\n<!-- ADULT_ONLY -->\n私密成人段。\n<!-- /ADULT_ONLY -->\n\n<!-- AUTHOR_ONLY -->作者秘注<!-- /AUTHOR_ONLY -->\n\n<!-- 普通注释 -->',
    };
    const pubEpub = new TextDecoder().decode(
      buildEpub3FallbackPackage({
        title: '测试',
        chapters: [epubChapter],
        exportScope: 'public_only',
      }),
    );
    expect(pubEpub).toContain('公开段。');
    expect(pubEpub).not.toContain('私密成人段');
    expect(pubEpub).not.toContain('作者秘注');
    expect(pubEpub).not.toContain('普通注释');

    const fullEpub = new TextDecoder().decode(
      buildEpub3FallbackPackage({
        title: '测试',
        chapters: [epubChapter],
        exportScope: 'full_archive',
      }),
    );
    expect(fullEpub).toContain('公开段。');
    expect(fullEpub).toContain('私密成人段。');
    expect(fullEpub).not.toContain('作者秘注');
    expect(fullEpub).not.toContain('普通注释');
    expect(fullEpub).not.toContain('<!--');
  });

  it('resolves cold-cache adult_native_r18 before exporting and preserves adult blocks in full_archive while stripping AUTHOR_ONLY', async () => {
    const rulesGate = deferred<ReturnType<typeof createDefaultWritingRulesConfig>>();
    const snapshot = buildExportSnapshot(proj.path, proj.projectId!, [
      {
        id: 'ch_r18',
        title: '第1章 暗夜',
        relPath: 'chapters/ch_r18.md',
        body: '---\norder: 0\ndistribution_mode: internal_unlocked\n---\n公开段。\n\n<!-- ADULT_ONLY -->\n原生成人段。\n<!-- /ADULT_ONLY -->\n\n<!-- AUTHOR_ONLY -->作者笔记<!-- /AUTHOR_ONLY -->',
        hashChar: '9',
      },
    ]);
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      setting: { loadWritingRules: vi.fn(() => rulesGate.promise) },
      fs: {
        captureManuscriptExportSnapshot: vi.fn(async () => snapshot),
        assertManuscriptExportSnapshotCurrent: vi.fn(async () => undefined),
        writeFile: vi.fn(async () => true),
      },
      project: {
        syncChaptersMeta: vi.fn(async () => ({ ok: true })),
        saveProjectMeta: vi.fn(async () => ({ ok: true })),
      },
    };
    const onClose = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose} />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await act(async () => {
      rulesGate.resolve(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
      );
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const md = await readBlobText(createUrl.mock.calls[0]![0]);
    expect(md).toContain('公开段。');
    expect(md).toContain('原生成人段。');
    expect(md).not.toContain('作者笔记');
    expect(md).not.toContain('AUTHOR_ONLY');
    expect(md).not.toContain('<!--');
  });
});

describe('Micro Batch 3 — fonts.ts @font-face CSS injection defense', () => {
  afterEach(() => {
    document.getElementById('orison-imported-fonts')?.remove();
  });

  it('validates dataUrl strictly and escapes or rejects CSS breakout payloads in family', () => {
    expect(isSafeImportedFontDataUrl('data:font/woff2;base64,d09GMgABAAAA')).toBe(true);
    expect(isSafeImportedFontDataUrl('data:font/ttf;base64,AAEAAA==')).toBe(true);
    expect(isSafeImportedFontDataUrl('data:font/otf;base64,T1RUTw==')).toBe(true);
    expect(isSafeImportedFontDataUrl('data:font/collection;base64,dHRjZg==')).toBe(true);
    expect(isSafeImportedFontDataUrl('data:font/x-font-woff;base64,AAAA')).toBe(true);

    expect(isSafeImportedFontDataUrl('https://evil.example/font.woff2')).toBe(false);
    expect(isSafeImportedFontDataUrl('data:text/css;base64,Ym9keXt9')).toBe(false);
    expect(
      isSafeImportedFontDataUrl('data:font/woff2;base64,AAAA"); } body { color: red } /*'),
    ).toBe(false);
    expect(isSafeImportedFontDataUrl('data:font/woff2;base64,')).toBe(false);
    expect(isSafeImportedFontDataUrl('data:font/woff2;base64,AAA\nBBB')).toBe(false);

    expect(sanitizeCssFontFamily('Safe "Quoted" \\ Font')).toBe('Safe \\"Quoted\\" \\\\ Font');
    expect(sanitizeCssFontFamily('Breakout\\"}; body{background:red}/*')).toBe(
      'Breakout\\\\\\"}; body{background:red}/*',
    );
    expect(sanitizeCssFontFamily('Line\nBreak')).toBeNull();
    expect(sanitizeCssFontFamily('Carriage\rReturn')).toBeNull();
    expect(sanitizeCssFontFamily('Null\u0000Byte')).toBeNull();
    expect(sanitizeCssFontFamily('LineSep\u2028Inject')).toBeNull();
    expect(sanitizeCssFontFamily('   ')).toBeNull();

    const fonts: ImportedFont[] = [
      { family: 'GoodSerif', dataUrl: 'data:font/woff2;base64,d09GMgABAAAA' },
      { family: 'Quote\\"Break', dataUrl: 'data:font/ttf;base64,AAEAAA==' },
      {
        family: 'Newline\n} body { background: url(https://evil.test) }',
        dataUrl: 'data:font/woff2;base64,AAAA',
      },
      { family: 'Ctrl\u0007Char', dataUrl: 'data:font/woff2;base64,AAAA' },
      { family: 'BadUrlScheme', dataUrl: 'https://evil.example/track.woff2' },
      {
        family: 'BadUrlBreakout',
        dataUrl: 'data:font/woff2;base64,AAAA"); } body { display: none; } /*',
      },
      { family: 'WrongMime', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
    ];

    injectImportedFonts(fonts);
    const styleEl = document.getElementById('orison-imported-fonts') as HTMLStyleElement | null;
    expect(styleEl).not.toBeNull();
    const css = styleEl!.textContent ?? '';

    expect(css).toContain(
      'font-family: "GoodSerif"; src: url("data:font/woff2;base64,d09GMgABAAAA");',
    );
    // Backslash must be escaped BEFORE double quote so Quote\"Break becomes Quote\\\"Break (stays inside CSS string).
    expect(css).toContain(
      'font-family: "Quote\\\\\\"Break"; src: url("data:font/ttf;base64,AAEAAA==");',
    );
    // All invalid entries must be skipped completely.
    expect(css).not.toContain('Newline');
    expect(css).not.toContain('evil.test');
    expect(css).not.toContain('Ctrl');
    expect(css).not.toContain('BadUrlScheme');
    expect(css).not.toContain('evil.example');
    expect(css).not.toContain('BadUrlBreakout');
    expect(css).not.toContain('display: none');
    expect(css).not.toContain('WrongMime');
    expect(css.split('\n')).toHaveLength(2);
  });
});

describe('Micro Batch 3 — AtlasEditor linear Undo/Redo alignment with commands.ts (12A)', () => {
  function makeEditableWorkspace(): Workspace {
    return sharedUiWorkspace('proj-atlas-micro3');
  }

  it('truncates redoTarget on any subsequent normal edit (including disjoint edits) and preserves LIFO undo/redo stacks', () => {
    const seeded = makeEditableWorkspace();

    // 1. Edit hall -> undo -> redoTarget should point to undo-a1
    const editA1 = applyAtlasCommand(
      seeded,
      makeAtlasCommand(
        seeded,
        {
          operationId: 'op-edit-a1',
          projectId: seeded.projectId,
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'hall',
            value: { ...seeded.objects.hall!, title: 'Hall A1' },
          },
        ],
      ),
    );
    expect(editA1.receipt.status).toBe('applied');

    const undoA1 = undoAtlasCommand(editA1.workspace, 'op-edit-a1', {
      operationId: 'op-undo-a1',
      projectId: seeded.projectId,
      baseRevision: editA1.workspace.revision,
      actor: { id: 'author-1', kind: 'author' },
    });
    expect(undoA1.receipt.status).toBe('applied');
    expect(selectReplayableAtlasHistoryTargets(undoA1.workspace).redoTarget?.operationId).toBe(
      'op-undo-a1',
    );

    // 2. Disjoint edit on kitchen after undo -> classic linear stack truncates Redo branch immediately!
    const editB = applyAtlasCommand(
      undoA1.workspace,
      makeAtlasCommand(
        undoA1.workspace,
        {
          operationId: 'op-edit-b1',
          projectId: seeded.projectId,
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'kitchen',
            value: { ...undoA1.workspace.objects.kitchen!, title: 'Kitchen B1' },
          },
        ],
      ),
    );
    expect(editB.receipt.status).toBe('applied');
    const targetsAfterDisjoint = selectReplayableAtlasHistoryTargets(editB.workspace);
    expect(targetsAfterDisjoint.undoTarget?.operationId).toBe('op-edit-b1');
    expect(targetsAfterDisjoint.redoTarget).toBeUndefined();

    const staleRedoA1 = redoAtlasCommand(editB.workspace, 'op-edit-a1', {
      operationId: 'op-redo-a1',
      projectId: seeded.projectId,
      baseRevision: editB.workspace.revision,
      actor: { id: 'author-1', kind: 'author' },
    });
    expect(staleRedoA1.receipt.status).toBe('conflict');

    // 3. Edit on SAME entity hall after undo -> redoTarget MUST also become undefined (linear truncation)
    const editA2 = applyAtlasCommand(
      undoA1.workspace,
      makeAtlasCommand(
        undoA1.workspace,
        {
          operationId: 'op-edit-a2',
          projectId: seeded.projectId,
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'hall',
            value: { ...undoA1.workspace.objects.hall!, title: 'Hall A2' },
          },
        ],
      ),
    );
    expect(editA2.receipt.status).toBe('applied');
    const targetsAfterConflict = selectReplayableAtlasHistoryTargets(editA2.workspace);
    expect(targetsAfterConflict.undoTarget?.operationId).toBe('op-edit-a2');
    expect(targetsAfterConflict.redoTarget).toBeUndefined();

    // 4. Undo of editA2 leaves empty undoStack (op-edit-a1 was already undone) and redoTarget pointing to op-undo-a2
    const undoA2 = undoAtlasCommand(editA2.workspace, 'op-edit-a2', {
      operationId: 'op-undo-a2',
      projectId: seeded.projectId,
      baseRevision: editA2.workspace.revision,
      actor: { id: 'author-1', kind: 'author' },
    });
    expect(undoA2.receipt.status).toBe('applied');
    const targetsAfterUndoA2 = selectReplayableAtlasHistoryTargets(undoA2.workspace);
    expect(targetsAfterUndoA2.undoTarget).toBeUndefined();
    expect(targetsAfterUndoA2.redoTarget?.operationId).toBe('op-undo-a2');
  });

  it('rejects redoTarget on extensionChanges and storyPatches root conflicts matching commands.ts:89-100', () => {
    const base = makeEditableWorkspace();

    // Extension namespace conflict: undo-ext reverted namespace, later op touched same namespace.
    const extBefore = { namespace: 'closure:star', schemaVersion: 1, data: { v: 1 } };
    const extAfter = { namespace: 'closure:star', schemaVersion: 1, data: { v: 2 } };
    const extWs: Workspace = {
      ...base,
      extensions: [extAfter],
      history: [
        ...base.history,
        {
          historyId: 'op-ext-1',
          operationId: 'op-ext-1',
          revision: base.revision + 1,
          actor: { id: 'author-1', kind: 'author' },
          intent: 'design_revision',
          deltas: [],
          extensionChanges: [
            { namespace: 'closure:star', schemaVersion: 1, before: null, after: extBefore },
          ],
        },
        {
          historyId: 'op-undo-ext-1',
          operationId: 'op-undo-ext-1',
          revision: base.revision + 2,
          actor: { id: 'author-1', kind: 'author' },
          intent: 'design_revision',
          undoOf: 'op-ext-1',
          deltas: [],
          extensionChanges: [
            { namespace: 'closure:star', schemaVersion: 1, before: extBefore, after: null },
          ],
        },
        {
          historyId: 'op-ext-2',
          operationId: 'op-ext-2',
          revision: base.revision + 3,
          actor: { id: 'author-1', kind: 'author' },
          intent: 'design_revision',
          deltas: [],
          extensionChanges: [
            { namespace: 'closure:star', schemaVersion: 1, before: null, after: extAfter },
          ],
        },
      ],
    };
    expect(selectReplayableAtlasHistoryTargets(extWs).redoTarget).toBeUndefined();

    // storyPatches root conflict: undo-story has a later history entry sharing the same root.
    const patch = {
      collection: 'objects' as const,
      id: 'hall',
      version: 0,
      field: 'title' as const,
      before: 'Hall',
      after: 'Ruined Hall',
    };
    const storyConflictWs: Workspace = {
      ...base,
      history: [
        ...base.history,
        {
          historyId: 'op-story-1',
          operationId: 'op-story-1',
          revision: base.revision + 1,
          actor: { id: 'author-1', kind: 'author' },
          intent: 'story_change',
          deltas: [],
          storyPatches: [patch],
        },
        {
          historyId: 'op-undo-story-1',
          operationId: 'op-undo-story-1',
          revision: base.revision + 2,
          actor: { id: 'author-1', kind: 'author' },
          intent: 'story_change',
          undoOf: 'op-story-1',
          deltas: [],
          storyPatches: [patch],
        },
        {
          historyId: 'op-redo-story-1',
          operationId: 'op-redo-story-1',
          revision: base.revision + 3,
          actor: { id: 'author-1', kind: 'author' },
          intent: 'story_change',
          redoOf: 'op-story-1',
          deltas: [],
          storyPatches: [patch],
        },
      ],
    };
    expect(selectReplayableAtlasHistoryTargets(storyConflictWs).redoTarget).toBeUndefined();
  });

  it('disables header Redo button in mounted AtlasWorkspace after Undo followed by editing the same entity', async () => {
    const project = {
      projectId: '10303',
      path: '/private/atlas-micro3',
      name: 'Micro3 Atlas',
      type: 'novel' as const,
    };
    const canvasDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')!;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: () => null,
    });
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    useAppStore.setState({ currentProject: null } as never);
    useAppStore.setState({
      currentProject: project,
      resolvedLocale: 'en-US',
      openFiles: [],
      activeFilePath: null,
      mainView: 'page',
      activePage: 'world_map',
      worldMapTarget: null,
    } as never);

    try {
      const chain = sharedUiChain(sharedUiWorkspace(project.projectId));
      const session = {
        sessionId: 'slot-micro3',
        projectId: project.projectId,
        projectPath: project.path,
        actorId: 'author-micro3',
      };
      const selected = {
        selectionId: 'sel',
        contextRevision: 'rev',
        scope: { projectId: project.projectId },
      };
      const read: AtlasWorkspaceApi['read'] = async () => ({
        session,
        workspace: await chain.repository.read(project.projectId),
        sourceRevision: 'src-rev',
      });
      const qualifiedRead = async <K extends CollectionName>(
        input: AtlasSelectedCall & { collection: K; limit?: number; cursor?: string },
      ): Promise<AtlasQualifiedPage<K>> => {
        const q: { [C in CollectionName]: Record<string, Workspace[C][string]> } = structuredClone(
          sharedUiWorkspace(project.projectId),
        );
        return {
          selected,
          page: {
            revision: 0,
            evaluatedScope: selected.scope,
            items: input.collection === 'maps' ? Object.values(q[input.collection]) : [],
            completeness: 'complete',
            diagnostics: [],
            sourceVersions: [],
          },
        };
      };
      const api: AtlasWorkspaceApi = {
        open: vi.fn<AtlasWorkspaceApi['open']>(async () =>
          read({ projectPath: project.path, sessionId: session.sessionId }),
        ),
        read: vi.fn<AtlasWorkspaceApi['read']>(read),
        execute: vi.fn<AtlasWorkspaceApi['execute']>(async (input) => {
          const req = input.request;
          const outcome: EditorDelivery =
            req.kind === 'edit'
              ? await chain.port.edit(req.command, new AbortController().signal)
              : {
                  status: 'settled',
                  delivery: await chain.service[req.kind](
                    req.targetOperationId,
                    req.identity,
                    new AbortController().signal,
                  ),
                };
          if (outcome.status !== 'settled') return outcome;
          const delivery: AtlasAuthorDelivery = {
            ...outcome,
            native: { conversationId: 'conv', occurrenceKey: 'occ' },
          };
          return delivery;
        }),
        reconcile: vi.fn(async () => ({ status: 'not-found' as const })),
        sourceNavigation: vi.fn(async () => ({
          status: 'unavailable' as const,
          reason: 'source-missing' as const,
        })),
        generate: async () => {
          throw new Error('unused');
        },
        adoptGeneration: async () => {
          throw new Error('unused');
        },
        query: async () => ({}),
        sceneReadback: async () => {
          throw new Error('unused');
        },
        bindingTargets: async () => ({
          sourceRevision: 's',
          mapRevision: 0,
          completeness: 'complete',
          items: [],
        }),
        resolveEntry: async (input) => ({
          requestId: input.requestId,
          target: input.target,
          sourceRevision: 's',
          mapRevision: 0,
          status: 'unmapped',
          matches: [],
        }),
        contextOptions: async () => ({
          projectId: project.projectId,
          sourceRevision: 's',
          mapRevision: 0,
          optionsRevision: 'o',
          horizons: [{ id: 'whole', kind: 'whole-book-author-plan' }],
          times: [{ id: 'unknown', kind: 'unknown', reason: 'none' }],
          viewpoints: [{ id: 'reader', kind: 'reader' }],
          completeness: 'complete',
          diagnostics: [],
          sourceVersions: [],
        }),
        selectContext: async () => selected,
        readQualified: qualifiedRead,
        queryQualified: async () => ({ selected, value: {} }),
        sceneQualified: async () => ({
          selected,
          scene: {
            revision: 0,
            mapRevision: 0,
            evaluatedScope: selected.scope,
            items: [],
            passages: [],
            unknowns: [],
            usedRefs: [],
            characterKnowledge: 'qualified',
            completeness: 'complete',
            diagnostics: [],
            sourceVersions: [],
          },
          beliefFields: [],
        }),
        saveArchive: async () => ({ status: 'cancelled' }),
        savePng: async () => ({ status: 'cancelled' }),
        openArchive: async () => ({ status: 'cancelled' }),
        chooseBaseImage: async () => ({ status: 'cancelled' }),
        readPreviewImage: async () => {
          throw new Error('unused');
        },
        readManagedImage: async () => {
          throw new Error('unused');
        },
        discardPreview: async () => {},
        cancel: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      };
      const onToolEvent: ClosureDesktopApi['onToolEvent'] = () => () => {};
      Object.defineProperty(window, 'closureDesktop', {
        configurable: true,
        value: { atlas: api, agent: { onToolEvent } },
      });

      render(
        <ClosureFluentProvider>
          <AtlasWorkspace />
        </ClosureFluentProvider>,
      );

      // Select Hall -> rename to Hall V1 -> save basics
      const saveBasicsLabel = translate('en-US', 'atlasDetail.overview.saveBasics');
      const objects = await screen.findByRole('group', { name: 'Objects' });
      fireEvent.click(within(objects).getByRole('button', { name: /^Hall ·/ }));
      const nameInput = screen
        .getAllByLabelText('Place name')
        .find((el) => el instanceof HTMLInputElement && el.value === 'Hall') as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: 'Hall V1' } });
      fireEvent.click(screen.getByRole('button', { name: saveBasicsLabel }));
      await waitFor(() =>
        expect(document.querySelector('.atlas-footer')?.textContent).toContain('r1'),
      );

      // Undo -> Redo becomes enabled
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      await waitFor(() =>
        expect(document.querySelector('.atlas-footer')?.textContent).toContain('r2'),
      );
      expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled();

      // Edit the SAME entity (Hall -> Hall V2) -> Redo MUST become disabled (no history-conflict!)
      const inputAfterUndo = screen
        .getAllByLabelText('Place name')
        .find((el) => el instanceof HTMLInputElement && el.value === 'Hall') as HTMLInputElement;
      fireEvent.change(inputAfterUndo, { target: { value: 'Hall V2' } });
      fireEvent.click(screen.getByRole('button', { name: saveBasicsLabel }));
      await waitFor(() =>
        expect(document.querySelector('.atlas-footer')?.textContent).toContain('r3'),
      );
      expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    } finally {
      cleanup();
      await act(async () => {});
      vi.unstubAllGlobals();
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', canvasDesc);
    }
  });
});
