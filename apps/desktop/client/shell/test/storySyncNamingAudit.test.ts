import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  const bff = await import('../main/sync');
  const { readMockChapterProjectSource } = await import('./nativeChapterRawSourceMock');
  return {
    ...actual,
    readNativeChapterProjectDocument: (projectDir: string) =>
      readMockChapterProjectSource(bff, projectDir),
    readNativeChapterProjectDocumentWithSha: (projectDir: string) => {
      const doc = readMockChapterProjectSource(bff, projectDir);
      const text = JSON.stringify(doc);
      const sha256 = createHash('sha256').update(text).digest('hex');
      return {
        doc,
        sha256,
        source: {
          sha256,
          fingerprint: {
            dev: '0',
            ino: '0',
            size: String(Buffer.byteLength(text)),
            mtimeNs: '0',
            ctimeNs: '0',
          },
        },
      };
    },
  };
});

vi.mock('../main/sync', () => ({
  loadProject: vi.fn(),
  onFieldEdited: vi.fn(),
}));

import { loadProject, onFieldEdited } from '../main/sync';
import {
  projectStorySyncPatches,
  storySyncApplyHandler,
  type StorySyncNamingWarningEntry,
} from '../main/ipc/toolHandlers/storySyncHandlers';

const mockedLoadProject = vi.mocked(loadProject);
const mockedOnFieldEdited = vi.mocked(onFieldEdited);

function makeCtx(params: Record<string, unknown>, projectDir = '/proj') {
  return {
    params,
    projectDir,
    sessionId: 'sess-naming',
    abort: new AbortController().signal,
  };
}

function assetCardPatch(data: Record<string, unknown>, fieldVersion = 2) {
  return {
    field: 'asset_cards' as const,
    action: 'merge' as const,
    data,
    fieldVersion,
    generatedBy: 'story-sync-agent',
  };
}

const BASE_DOC: Record<string, unknown> = {
  meta: { name: 'P' },
  storyboard: { shots: [] },
  asset_cards: [
    {
      id: 'char-1',
      type: 'character',
      name: '裴渡川',
      basics: { aliases: ['渡船客'] },
      namingProfile: { deprecatedNames: ['裴阿渡'] },
    },
    { id: 'char-2', type: 'character', name: '谢闻莺' },
    { id: 'char-3', type: 'character', name: '宋知微' },
    { id: 'char-4', type: 'character', name: '陆停云' },
  ],
  field_metadata: {
    asset_cards: { version: 2, source: 'user', locked: false, dependsOn: [], stale: false },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockedLoadProject.mockReturnValue(structuredClone(BASE_DOC) as never);
  mockedOnFieldEdited.mockReturnValue({ syncEvent: {}, staleFields: [] } as never);
});

describe('P1-7: story_sync_apply non-blocking character naming audit & dual-track/sandbox isolation', () => {
  it('emits non-blocking [命名体检提示] for newly extracted AI cliche & alias/deprecated-name colliding character cards (suggest path)', async () => {
    const res = await storySyncApplyHandler(
      makeCtx({
        runId: 'run_sync_naming_1',
        patches: [
          assetCardPatch({ id: 'char-new-cliche', type: 'character', name: '林辰' }),
          assetCardPatch({ id: 'char-new-dep', type: 'character', name: '裴阿渡' }),
        ],
      }),
    );

    expect(res.metadata?.ok).toBe(true);
    expect(res.output).toContain('[命名体检提示]');
    expect(res.output).toContain('林辰');
    expect(res.output).toContain('裴阿渡');

    const warnings = (res.metadata?.namingWarnings ?? []) as StorySyncNamingWarningEntry[];
    expect(
      warnings.some((w) => w.cardId === 'char-new-cliche' && w.code === 'ai-cliche-name'),
    ).toBe(true);
    expect(warnings.some((w) => w.cardId === 'char-new-dep' && w.code === 'alias-collision')).toBe(
      true,
    );

    // Non-blocking: both character cards remain in projected asset_cards envelope
    const patches = res.metadata?.patches as Array<{ field: string; data: Array<{ id: string }> }>;
    const cardsEnv = patches.find((p) => p.field === 'asset_cards');
    expect(cardsEnv?.data.some((c) => c.id === 'char-new-cliche')).toBe(true);
    expect(cardsEnv?.data.some((c) => c.id === 'char-new-dep')).toBe(true);
  });

  it('emits non-blocking [命名体检提示] on autoApply landing path while still persisting cards', async () => {
    const res = await storySyncApplyHandler(
      makeCtx({
        runId: 'run_sync_naming_auto',
        autoApply: true,
        chapterNote: '第 2 章 story-sync 提取',
        patches: [assetCardPatch({ id: 'char-auto-cliche', type: 'character', name: '苏婉' })],
      }),
    );

    expect(res.metadata?.ok).toBe(true);
    expect(res.metadata?.applied).toBe(true);
    expect(mockedOnFieldEdited).toHaveBeenCalledTimes(1);
    expect(res.output).toContain('[命名体检提示]');
    expect(res.output).toContain('苏婉');
    const warnings = (res.metadata?.namingWarnings ?? []) as StorySyncNamingWarningEntry[];
    expect(
      warnings.some((w) => w.cardId === 'char-auto-cliche' && w.code === 'ai-cliche-name'),
    ).toBe(true);
  });

  it('produces zero namingWarnings for distinct new character cards and non-rename updates', async () => {
    const res = await storySyncApplyHandler(
      makeCtx({
        runId: 'run_sync_clean',
        patches: [
          assetCardPatch({ id: 'char-fresh', type: 'character', name: '季逢春' }),
          assetCardPatch({ id: 'char-2', summary: '补充细节不改名' }),
        ],
      }),
    );

    expect(res.metadata?.ok).toBe(true);
    expect(res.output).not.toContain('[命名体检提示]');
    expect(res.metadata?.namingWarnings).toBeUndefined();
  });

  it('enforces Fail-Closed all-ages & 00000 sandbox isolation: hidden adult cards NEVER leak through naming collision warnings', async () => {
    const docWithHiddenAdult: Record<string, unknown> = {
      ...structuredClone(BASE_DOC),
      asset_cards: [
        ...(structuredClone(BASE_DOC.asset_cards) as Array<Record<string, unknown>>),
        {
          id: 'char-adult-secret',
          type: 'character',
          name: '赤霄隐姬',
          adultOnly: true,
          basics: { aliases: ['绯月密使'] },
          namingProfile: { deprecatedNames: ['赤月旧名'] },
        },
      ],
    };

    // 1. Direct projection under allowAdult=false (all-ages / 00000 sandbox)
    const projResult = projectStorySyncPatches(
      structuredClone(docWithHiddenAdult),
      [
        assetCardPatch({ id: 'char-normal-same', type: 'character', name: '赤霄隐姬' }),
        assetCardPatch({ id: 'char-normal-alias', type: 'character', name: '绯月密使' }),
      ],
      undefined,
      undefined,
      { allowAdult: false, hiddenAdultCardIds: new Set(['char-adult-secret']) },
    );

    // Must NOT report exact-collision or alias-collision referencing the hidden adult card!
    expect(
      projResult.namingWarnings.some(
        (w) =>
          w.code === 'exact-collision' ||
          w.code === 'alias-collision' ||
          (w.message.includes('赤霄隐姬') && w.relatedNames?.includes('赤霄隐姬')) ||
          w.relatedNames?.includes('赤霄隐姬'),
      ),
    ).toBe(false);

    // 2. End-to-end handler under 00000 sandbox projectDir also fails closed and blocks adult card payloads
    mockedLoadProject.mockReturnValue(structuredClone(docWithHiddenAdult) as never);
    const sandboxRes = await storySyncApplyHandler(
      makeCtx(
        {
          runId: 'run_sync_sandbox',
          patches: [
            assetCardPatch({ id: 'char-normal-probe', type: 'character', name: '绯月密使' }),
            assetCardPatch({
              id: 'char-adult-write',
              type: 'character',
              name: '新成人卡',
              adultOnly: true,
            }),
          ],
        },
        '/projects/00000',
      ),
    );
    expect(sandboxRes.output).not.toContain('赤霄隐姬');
    const skipped = (sandboxRes.metadata?.skipped ?? []) as Array<{
      field: string;
      reason: string;
    }>;
    expect(skipped.some((s) => s.reason.includes('dual-track-adult-write-denied'))).toBe(true);
  });
});
