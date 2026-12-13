/**
 * Story 2.6 story_decisions_update shell handler tests.
 *
 * Locks: native formal source apply path (applyFieldPatchesWithSkipped),
 * author-only protection (refusing source:'user' and force:true from model tool),
 * staging dry-run guards (missing supersede target / dropping user-source decision),
 * dangling supersededBy warnings in output, corrupt-project refusal, and schema rejection.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createHash } from 'node:crypto';
vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  const bff = await import('../main/sync');
  const readDoc = (projectDir: string) => {
    const doc = bff.loadProject(projectDir);
    if (!doc) throw new Error('无法读取项目文档');
    return doc;
  };
  return {
    ...actual,
    readNativeChapterProjectDocument: (projectDir: string) => readDoc(projectDir),
    readNativeChapterProjectDocumentWithSha: (projectDir: string) => {
      const doc = readDoc(projectDir);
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

vi.mock('../main/ipc/toolHandlers/nativeFormalSourceApply', () => ({
  applyNativeFormalSource: async (
    ctx: { projectDir: string },
    toolId: string,
    _targets: unknown,
    perform: (writer: {
      before: { doc: unknown; sha256: string; source: unknown };
      assertCurrent: () => Promise<void>;
      markEffectStarted: () => void;
      recordMutation: (m: unknown) => Promise<void>;
    }) => Promise<{ output: string; metadata?: Record<string, unknown>; noEffect?: true }>,
  ) => {
    let started = false;
    try {
      const { readNativeChapterProjectDocumentWithSha } = await import(
        '../main/runtime/nativeChapterSourceReceipt'
      );
      const before = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
      const result = await perform({
        before,
        assertCurrent: async () => undefined,
        markEffectStarted: () => {
          started = true;
        },
        recordMutation: async () => undefined,
      });
      if (result.noEffect && !started) {
        return {
          title: toolId,
          output: result.output,
          metadata: { ok: true, ...result.metadata, applied: false },
        };
      }
      return {
        title: toolId,
        output: result.output,
        metadata: { ...result.metadata, ok: true, applied: true },
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        title: toolId,
        output: started
          ? `写入结果尚未完整确认：${reason}。`
          : `写入被拒，尚未修改内容：${reason}。`,
        metadata: {
          ok: false,
          applied: false,
          reason,
          ...(started ? { possiblePartialEffect: true } : {}),
        },
      };
    }
  },
}));

vi.mock('../main/sync', () => ({
  loadProject: vi.fn(() => ({ meta: { name: 'P' }, novel: { chapters: [] } })),
  applyFieldPatchesWithSkipped: vi.fn(() => {
    throw new Error('unexpected: tests override per-case');
  }),
}));

import { loadProject, applyFieldPatchesWithSkipped } from '../main/sync';
import { storyDecisionsUpdateHandler } from '../main/ipc/toolHandlers/storyDecisionHandlers';

const ctx = (params: Record<string, unknown>, projectDir = '/proj') => ({
  params,
  projectDir,
  sessionId: 's1',
  abort: new AbortController().signal,
});

const REGISTER_ACTION = {
  op: 'register',
  decision: {
    id: 'd1',
    summary: '女主真背叛',
    reason: '妹妹被挟持',
    risk: '铺垫不足读者弃书',
    status: 'open',
  },
};

function docWithDecisions(decisions: unknown[] | undefined, version = 1) {
  return {
    meta: { name: 'P', version },
    novel:
      decisions === undefined ? { chapters: [] } : { chapters: [], story_decisions: decisions },
  };
}

describe('storyDecisionsUpdateHandler (Story 2.6)', () => {
  beforeEach(() => {
    vi.mocked(loadProject).mockReturnValue(docWithDecisions([], 1) as any);
    vi.mocked(applyFieldPatchesWithSkipped).mockReset();
  });

  it('agent source register -> 经 applyFieldPatchesWithSkipped 落盘并回 actionCount', async () => {
    vi.mocked(applyFieldPatchesWithSkipped).mockImplementation(() => {
      vi.mocked(loadProject).mockReturnValue(
        docWithDecisions(
          [{ ...REGISTER_ACTION.decision, createdAt: '2026-08-16T00:00:00Z' }],
          2,
        ) as any,
      );
      return { applied: docWithDecisions([], 2), skipped: [] } as any;
    });
    const res = await storyDecisionsUpdateHandler(ctx({ actions: [REGISTER_ACTION] }));
    expect(applyFieldPatchesWithSkipped).toHaveBeenCalledTimes(1);
    const call = vi.mocked(applyFieldPatchesWithSkipped).mock.calls[0];
    expect(call[1].patches[0].field).toBe('story_decisions');
    const passed = call[1].patches[0].data as {
      actions: Array<{ op: string; decision: { id: string; source: string } }>;
      force: boolean;
    };
    expect(passed.actions).toHaveLength(1);
    expect(passed.actions[0].op).toBe('register');
    expect(passed.actions[0].decision.id).toBe('d1');
    expect(passed.actions[0].decision.source).not.toBe('user');
    expect(passed.force).toBe(false);
    expect(res.metadata?.applied).toBe(true);
    expect(res.metadata?.actionCount).toBe(1);
  });

  it('模型工具自授 source:user -> 拒绝（genuine-author-entry-required）且不写盘', async () => {
    const res = await storyDecisionsUpdateHandler(
      ctx({
        actions: [{ op: 'register', decision: { ...REGISTER_ACTION.decision, source: 'user' } }],
      }),
    );
    expect(res.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'genuine-author-entry-required',
    });
    expect(res.output).toContain('不能自授作者身份');
    expect(applyFieldPatchesWithSkipped).not.toHaveBeenCalled();
  });

  it('staging dry-run 守卫早反馈：supersede 目标不存在 -> rejected（不写盘）', async () => {
    const res = await storyDecisionsUpdateHandler(
      ctx({
        actions: [
          {
            op: 'supersede',
            oldId: 'ghost',
            decision: { id: 'd2', summary: 's', reason: 'r', risk: 'k', status: 'decided' },
          },
        ],
      }),
    );
    expect(res.metadata?.applied).toBe(false);
    expect(res.output).toContain('被守卫拒绝');
    expect(applyFieldPatchesWithSkipped).not.toHaveBeenCalled();
  });

  it('user-source 保护：drop 作者拍板决策无 force -> 守卫拒', async () => {
    vi.mocked(loadProject).mockReturnValue(
      docWithDecisions([
        {
          id: 'd1',
          summary: '作者拍板',
          reason: 'r',
          risk: 'k',
          status: 'decided',
          source: 'user',
          createdAt: '2026-08-01T00:00:00Z',
        },
      ]) as any,
    );
    const res = await storyDecisionsUpdateHandler(
      ctx({
        actions: [{ op: 'drop', id: 'd1', reason: 'AI 擅自弃' }],
      }),
    );
    expect(res.output).toContain('被守卫拒绝');
    expect(applyFieldPatchesWithSkipped).not.toHaveBeenCalled();
  });

  it('user-source 保护：模型工具传 force=true -> 拒绝（genuine-author-entry-required）', async () => {
    vi.mocked(loadProject).mockReturnValue(
      docWithDecisions([
        {
          id: 'd1',
          summary: '作者拍板',
          reason: 'r',
          risk: 'k',
          status: 'decided',
          source: 'user',
          createdAt: '2026-08-01T00:00:00Z',
        },
      ]) as any,
    );
    const res = await storyDecisionsUpdateHandler(
      ctx({
        actions: [{ op: 'drop', id: 'd1', reason: '试图提权' }],
        force: true,
      }),
    );
    expect(res.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'genuine-author-entry-required',
    });
    expect(applyFieldPatchesWithSkipped).not.toHaveBeenCalled();
  });

  it('dangling supersededBy（盘上遗留）-> warnings 回 tool output', async () => {
    const existing = [
      {
        id: 'd1',
        summary: 's',
        reason: 'r',
        risk: 'k',
        status: 'superseded',
        supersededBy: 'ghost',
        createdAt: '2026-08-01T00:00:00Z',
      },
    ];
    vi.mocked(loadProject).mockReturnValue(docWithDecisions(existing, 1) as any);
    vi.mocked(applyFieldPatchesWithSkipped).mockImplementation(() => {
      vi.mocked(loadProject).mockReturnValue(docWithDecisions(existing, 2) as any);
      return { applied: docWithDecisions(existing, 2), skipped: [] } as any;
    });
    const res = await storyDecisionsUpdateHandler(
      ctx({
        actions: [
          {
            op: 'register',
            decision: { id: 'd2', summary: '新决策', reason: 'r', risk: 'k', status: 'open' },
          },
        ],
      }),
    );
    expect(res.output).toContain('悬空引用');
    expect(res.output).toContain('ghost');
  });

  it('corrupt refuse：loadProject null -> 拒（不 stage）', async () => {
    vi.mocked(loadProject).mockReturnValue(null);
    const res = await storyDecisionsUpdateHandler(ctx({ actions: [REGISTER_ACTION] }));
    expect(res.output).toContain('被拒');
    expect(applyFieldPatchesWithSkipped).not.toHaveBeenCalled();
  });

  it('schema 拒：空 actions -> 被拒', async () => {
    const res = await storyDecisionsUpdateHandler(ctx({ actions: [] }));
    expect(res.output).toContain('创作决策更新被拒');
  });

  it('applyFieldPatchesWithSkipped 抛 -> 不崩，错误文案回 output', async () => {
    vi.mocked(applyFieldPatchesWithSkipped).mockImplementation(() => {
      throw new Error('决策 d1 是作者拍板--放弃须显式 force');
    });
    const res = await storyDecisionsUpdateHandler(
      ctx({ actions: [REGISTER_ACTION], autoApply: true }),
    );
    expect(res.metadata?.applied).toBe(false);
    expect(res.output).toContain('force');
  });
});
