// Audited direct adapter with source, files, local-bff, and chapter write fully mocked.
import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
  realpathSync: vi.fn((p: string) => p),
  existsSync: () => false,
}));
vi.mock('../../main/ipc/pathGuard', () => ({
  assertWithinProject: vi.fn(),
  assertStrictlyInside: vi.fn(),
  assertWritableSafePath: vi.fn(),
}));
vi.mock('../../main/runtime/nativeChapterSourceReceipt', () => ({
  assertNativeChapterSourceCurrent: vi.fn(),
  readNativeChapterProjectDocument: vi.fn(),
  readNativeChapterProjectDocumentWithSha: vi.fn(),
  nativeChapterCreativeMutations: vi.fn(),
  nativeSettingFileMutation: vi.fn(
    (settingId: string, relativePath: string, before: unknown, after: unknown) => ({
      version: 1,
      targets: [{ kind: 'setting-file', settingId, relativePath, before, after }],
    }),
  ),
  nativeChapterSourceMutationSchema: { parse: (value: unknown) => value },
  nativeConsumedFileStateSchema: {},
}));
vi.mock('../../main/runtime/nativeConsumedFiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../main/runtime/nativeConsumedFiles')>();
  return {
    ...actual,
    readNativeConsumedFile: vi.fn(() => ({
      bytes: Buffer.from('mock'),
      source: { sha256: 'a'.repeat(64), fingerprint: null },
    })),
  };
});
vi.mock('../../main/db/settingMdIndexer', () => ({
  reindexSettingMd: vi.fn(async () => true),
  reindexAllSettingMd: vi.fn(async () => undefined),
}));
vi.mock('../../main/ipc/toolHandlers/chapterHandlers', () => ({
  composeChapterCatalogLine: vi.fn(),
  chapterListHandler: vi.fn(),
  chapterReadHandler: vi.fn(),
  chapterWriteHandler: vi.fn(),
  rewritePassageHandler: vi.fn(),
}));
vi.mock('../../main/sync', () => ({ applyFieldPatchesWithSkipped: vi.fn() }));
vi.mock('@closure/shared-contracts/fs/atomicWrite', () => ({ atomicWriteFileSync: vi.fn() }));
vi.mock('../../main/fs/localHistory', () => ({ snapshotToLocalHistory: vi.fn() }));
vi.mock('../../main/ipc/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../main/ipc/toolNotify')>();
  return { ...actual, notifyUI: vi.fn() };
});
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { notifyUI } from '../../main/ipc/toolNotify';
import { assertStrictlyInside, assertWritableSafePath } from '../../main/ipc/pathGuard';
import { reindexSettingMd } from '../../main/db/settingMdIndexer';
import { chapterWriteHandler } from '../../main/ipc/toolHandlers/chapterHandlers';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  nativeSettingFileMutation,
  readNativeChapterProjectDocumentWithSha,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { readNativeConsumedFile } from '../../main/runtime/nativeConsumedFiles';
import { applyFieldPatchesWithSkipped } from '../../main/sync';
import { applyWorkbenchDescription } from '../../main/ipc/workbenchApply';
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(realpathSync).mockImplementation((p) => String(p));
});
it('refuses before applying when the real native source occurrence is unavailable', async () => {
  vi.mocked(assertNativeChapterSourceCurrent).mockResolvedValue(undefined);
  const handler = vi.fn();
  await expect(
    applyWorkbenchDescription(
      'outline_update',
      {
        params: { outline: {} },
        projectDir: 'p',
        sessionId: 's',
        abort: new AbortController().signal,
      },
      handler,
    ),
  ).rejects.toThrow('source-effect-port-unavailable');
  expect(handler).not.toHaveBeenCalled();
  expect(chapterWriteHandler).not.toHaveBeenCalled();
});
it('rewrites only the exact unique registered chapter passage through the existing chapter writer and returns structured passage fallback on ambiguous match', async () => {
  vi.mocked(assertNativeChapterSourceCurrent).mockResolvedValue({
    toolId: 'rewrite_passage',
  } as Awaited<ReturnType<typeof assertNativeChapterSourceCurrent>>);
  vi.mocked(readFileSync).mockReturnValue('前文 原段 后文');
  vi.mocked(chapterWriteHandler).mockResolvedValue({ title: 'chapter_write', output: 'written' });
  const ctx = {
    params: { chapterId: '3', originalText: '原段', replacement: '新段' },
    projectDir: 'p',
    sessionId: 's',
    abort: new AbortController().signal,
  };
  await applyWorkbenchDescription('rewrite_passage', ctx, vi.fn());
  expect(chapterWriteHandler).toHaveBeenCalledWith(
    expect.objectContaining({ params: { chapterId: '3', content: '前文 新段 后文' } }),
  );
  vi.mocked(readFileSync).mockReturnValue('原段 和 原段');
  const ambiguousRes = await applyWorkbenchDescription('rewrite_passage', ctx, vi.fn());
  expect(ambiguousRes.metadata).toMatchObject({
    type: 'passage',
    applied: false,
    reason: 'ambiguous',
  });
  expect(Array.isArray(ambiguousRes.metadata?.candidates)).toBe(true);
  expect((ambiguousRes.metadata?.candidates as unknown[]).length).toBe(2);
  expect(chapterWriteHandler).toHaveBeenCalledTimes(1);
});

it('P0-05: normalizes CRLF + BOM on rewrite_passage, preserves original line endings, and returns fuzzy candidates on not-found', async () => {
  vi.mocked(assertNativeChapterSourceCurrent).mockResolvedValue({
    toolId: 'rewrite_passage',
  } as Awaited<ReturnType<typeof assertNativeChapterSourceCurrent>>);
  vi.mocked(readFileSync).mockReturnValue('\ufeff第一行\r\n第二行\r\n第三行');
  vi.mocked(chapterWriteHandler).mockResolvedValue({ title: 'chapter_write', output: 'written' });
  const ctx = {
    params: { chapterId: '3', originalText: '第一行\n第二行', replacement: '改写一\n改写二' },
    projectDir: 'p',
    sessionId: 's',
    abort: new AbortController().signal,
  };
  await applyWorkbenchDescription('rewrite_passage', ctx, vi.fn());
  expect(chapterWriteHandler).toHaveBeenCalledWith(
    expect.objectContaining({
      params: { chapterId: '3', content: '\ufeff改写一\r\n改写二\r\n第三行' },
    }),
  );

  const notFoundRes = await applyWorkbenchDescription(
    'rewrite_passage',
    { ...ctx, params: { chapterId: '3', originalText: '第一行稍微漂移', replacement: '新文本' } },
    vi.fn(),
  );
  expect(notFoundRes.metadata).toMatchObject({
    type: 'passage',
    applied: false,
    reason: 'not-found',
  });
  expect(Array.isArray(notFoundRes.metadata?.candidates)).toBe(true);
});

it('P0-05 & P1-4: rewrite_passage enforces assertWritableSafePath, realpath symlink checks, chapterId confinement, forbidden paths, setting mutation receipt, and setting reindex', async () => {
  const markEffectStarted = vi.fn();
  const recordSourceMutation = vi.fn(async () => undefined);
  vi.mocked(assertNativeChapterSourceCurrent).mockResolvedValue({
    toolId: 'rewrite_passage',
    markEffectStarted,
    recordSourceMutation,
  } as unknown as Awaited<ReturnType<typeof assertNativeChapterSourceCurrent>>);
  vi.mocked(readFileSync).mockReturnValue('# 世界观\r\n旧的灵气规则\r\n尾巴');
  vi.mocked(readNativeConsumedFile)
    .mockReturnValueOnce({
      bytes: Buffer.from('before'),
      source: { sha256: '1'.repeat(64), fingerprint: null },
    })
    .mockReturnValueOnce({
      bytes: Buffer.from('after'),
      source: { sha256: '2'.repeat(64), fingerprint: null },
    });

  const res = await applyWorkbenchDescription(
    'rewrite_passage',
    {
      params: {
        filePath: 'settings/world.md',
        originalText: '旧的灵气规则',
        replacement: '新的灵气法则',
      },
      projectDir: 'p',
      sessionId: 's',
      abort: new AbortController().signal,
    },
    vi.fn(),
  );
  expect(markEffectStarted).toHaveBeenCalledOnce();
  expect(assertWritableSafePath).toHaveBeenCalled();
  expect(assertStrictlyInside).toHaveBeenCalled();
  expect(nativeSettingFileMutation).toHaveBeenCalledWith(
    'world',
    'settings/world.md',
    { sha256: '1'.repeat(64), fingerprint: null },
    { sha256: '2'.repeat(64), fingerprint: null },
  );
  expect(recordSourceMutation).toHaveBeenCalledOnce();
  expect(reindexSettingMd).toHaveBeenCalledOnce();
  expect(res.metadata).toMatchObject({
    applied: true,
    filePath: 'settings/world.md',
    settingId: 'world',
    indexed: true,
  });
  expect(atomicWriteFileSync).toHaveBeenCalledWith(
    expect.stringMatching(/settings[\\/]world\.md$/),
    '# 世界观\r\n新的灵气法则\r\n尾巴',
    'utf-8',
  );
  expect(notifyUI).toHaveBeenCalledWith({
    type: 'file:changed',
    projectPath: 'p',
    path: 'settings/world.md',
  });
  expect(chapterWriteHandler).not.toHaveBeenCalled();

  // Forbidden paths: project.yaml, .git, .closure, .orison, dual-track authoritative JSONs, atlas.json, uncontrolled files
  for (const forbidden of [
    'project.yaml',
    '.git/config',
    '.closure/state.json',
    '.orison/secret.md',
    'settings/writing-rules.json',
    'settings/chapter-rule-overrides.json',
    'atlas.json',
    'maps/atlas.json',
    'settings/notes.json',
  ]) {
    await expect(
      applyWorkbenchDescription(
        'rewrite_passage',
        {
          params: { filePath: forbidden, originalText: 'a', replacement: 'b' },
          projectDir: 'p',
          sessionId: 's',
          abort: new AbortController().signal,
        },
        vi.fn(),
      ),
    ).rejects.toThrow('workbench-rewrite-target-forbidden');
  }

  // rawChapterId traversal attack must be blocked before touching disk
  for (const badId of ['../settings/style', 'sub/ch-1', 'sub\\ch-1', '..']) {
    await expect(
      applyWorkbenchDescription(
        'rewrite_passage',
        {
          params: { chapterId: badId, originalText: 'a', replacement: 'b' },
          projectDir: 'p',
          sessionId: 's',
          abort: new AbortController().signal,
        },
        vi.fn(),
      ),
    ).rejects.toThrow('workbench-rewrite-chapter-id-invalid');
  }

  // Symlink resolving settings/world.md -> settings/writing-rules.json must be blocked after realpathSync
  const projectAbs = path.resolve('p');
  vi.mocked(realpathSync).mockImplementation((p) => {
    const s = String(p);
    if (s.endsWith(path.join('settings', 'world.md'))) {
      return path.join(projectAbs, 'settings', 'writing-rules.json');
    }
    return s;
  });
  await expect(
    applyWorkbenchDescription(
      'rewrite_passage',
      {
        params: { filePath: 'settings/world.md', originalText: 'a', replacement: 'b' },
        projectDir: 'p',
        sessionId: 's',
        abort: new AbortController().signal,
      },
      vi.fn(),
    ),
  ).rejects.toThrow('workbench-rewrite-target-forbidden');
});

it('P1-7: applyWorkbenchDescription consumes metadata.cascadeFieldPatches atomically under one lock and records merged source mutation (skipping locked siblings)', async () => {
  const recordSourceMutation = vi.fn(async (_mutation: unknown) => undefined);
  const markEffectStarted = vi.fn();
  vi.mocked(assertNativeChapterSourceCurrent).mockResolvedValue({
    toolId: 'asset_cards_update',
    occurrenceKey: 'occ-cascade-1',
    recordSourceMutation,
    markEffectStarted,
  } as unknown as Awaited<ReturnType<typeof assertNativeChapterSourceCurrent>>);
  const baseDoc = {
    meta: {
      id: 'p-1',
      name: 'Test',
      type: 'novel',
      version: 1,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
    storyboard: { shots: [] },
    field_metadata: {
      asset_cards: { version: 1, source: 'user' },
      relationship_graph: { version: 2, source: 'user' },
      growth_curve: { version: 1, source: 'user', locked: true },
    },
  };
  vi.mocked(readNativeChapterProjectDocumentWithSha).mockReturnValue({
    doc: baseDoc,
    sha256: '0'.repeat(64),
    source: { sha256: '0'.repeat(64), fingerprint: null },
  });
  vi.mocked(nativeChapterCreativeMutations).mockImplementation(
    (field) =>
      ({
        version: 1,
        targets: [
          {
            kind: 'creative-field',
            field,
            before: { fieldVersion: 1, valueSha256: 'a'.repeat(64), locked: false, present: true },
            after: { fieldVersion: 2, valueSha256: 'b'.repeat(64), locked: false, present: true },
          },
        ],
      }) as ReturnType<typeof nativeChapterCreativeMutations>,
  );
  vi.mocked(applyFieldPatchesWithSkipped).mockReturnValue({ skipped: [] } as unknown as ReturnType<
    typeof applyFieldPatchesWithSkipped
  >);

  const res = await applyWorkbenchDescription(
    'asset_cards_update',
    { params: {}, projectDir: 'p', sessionId: 's', abort: new AbortController().signal },
    async () => ({
      title: 'asset_cards_update',
      output: 'staged',
      metadata: {
        type: 'field_patch',
        field: 'asset_cards',
        action: 'set',
        data: [],
        cascadeFieldPatches: [
          {
            type: 'field_patch',
            field: 'relationship_graph',
            action: 'set',
            data: { nodes: [], edges: [] },
          },
          { type: 'field_patch', field: 'growth_curve', action: 'set', data: [] },
        ],
      },
    }),
  );

  expect(applyFieldPatchesWithSkipped).toHaveBeenCalledTimes(1);
  const sentPatches = vi.mocked(applyFieldPatchesWithSkipped).mock.calls[0]![1].patches;
  expect(sentPatches.map((p) => p.field)).toEqual(['relationship_graph', 'asset_cards']);
  expect(recordSourceMutation).toHaveBeenCalledTimes(1);
  const recordedMutation = recordSourceMutation.mock.calls[0]![0] as {
    targets: Array<{ field?: string }>;
  };
  expect(recordedMutation.targets.map((t) => t.field)).toEqual([
    'relationship_graph',
    'asset_cards',
  ]);
  expect(res.metadata).toMatchObject({
    applied: true,
    cascadeCleanedFields: ['relationship_graph'],
    cascadeSkippedLockedFields: ['growth_curve'],
  });
});

it.each(['outline_update', 'genre_contract_update'])(
  'returns the exact committed %s mutation as native gateway evidence',
  async (toolId) => {
    const mutation = {
      version: 1,
      targets: [
        {
          kind: 'creative-field',
          field: 'outline',
          before: { fieldVersion: 1 },
          after: { fieldVersion: 2 },
        },
      ],
    };
    const recordSourceMutation = vi.fn(async (_mutation: unknown) => undefined);
    const markEffectStarted = vi.fn();
    vi.mocked(assertNativeChapterSourceCurrent).mockResolvedValue({
      toolId,
      recordSourceMutation,
      markEffectStarted,
    } as unknown as Awaited<ReturnType<typeof assertNativeChapterSourceCurrent>>);
    vi.mocked(readNativeChapterProjectDocumentWithSha).mockReturnValue({
      doc: {
        meta: {
          id: 'p-1',
          name: 'Test',
          type: 'novel',
          version: 1,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
        storyboard: { shots: [] },
        field_metadata: { outline: { version: 1, source: 'user' } },
      },
      sha256: '0'.repeat(64),
      source: { sha256: '0'.repeat(64), fingerprint: null },
    });
    vi.mocked(nativeChapterCreativeMutations).mockReturnValue(
      mutation as ReturnType<typeof nativeChapterCreativeMutations>,
    );
    vi.mocked(applyFieldPatchesWithSkipped).mockReturnValue({
      skipped: [],
    } as unknown as ReturnType<typeof applyFieldPatchesWithSkipped>);
    const result = await applyWorkbenchDescription(
      toolId,
      { params: {}, projectDir: 'p', sessionId: 's', abort: new AbortController().signal },
      async () => ({
        title: toolId,
        output: 'description',
        metadata: { type: 'field_patch', field: 'outline', action: 'set', data: {} },
      }),
    );
    expect(markEffectStarted).toHaveBeenCalledOnce();
    expect(recordSourceMutation).toHaveBeenCalledWith(mutation);
    expect(result.metadata?.nativeChapterSourceMutation).toBe(
      recordSourceMutation.mock.calls[0][0],
    );
    expect(result.effectEvidence?.applied).toBe(true);
  },
);
