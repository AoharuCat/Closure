import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME, type NativeReadContext } from '@closure/shared-contracts';
import { buildSessionStateSnapshot } from '../src/runtime/workflow/sessionStateNote';
import { loadProjectSessionRadarForLeader } from '../src/runtime/workflow/sessionStateProvidersAndRadar';
import { renderAttachmentsIntoContent } from '../src/runtime/workflow/messagesAndAttachments';
import { recallStoryTool } from '../src/tool/unified-retrieval';
import { setExecuteToolFn } from '../src/tool/remote';
import type { SessionState } from '../src/types';

function makeSession(id: string, projectPath: string): SessionState {
  const now = Date.now();
  return {
    id,
    agentName: 'writer',
    projectPath,
    status: 'idle',
    permissionMode: 'execution',
    messages: [],
    children: [],
    createdAt: now,
    updatedAt: now,
  };
}

function writeDiskSession(
  projectPath: string,
  input: {
    id: string;
    title: string;
    updatedAt: number;
    sessionRole?: 'primary' | 'child' | 'fork';
    agentName?: string;
    deleted?: boolean;
  },
): void {
  const dir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${input.id}.meta.json`),
    JSON.stringify({
      id: input.id,
      title: input.title,
      agentName: input.agentName ?? 'writer',
      projectPath,
      status: 'idle',
      sessionRole: input.sessionRole ?? 'primary',
      children: [],
      createdAt: input.updatedAt - 10_000,
      updatedAt: input.updatedAt,
    }),
    'utf8',
  );
  writeFileSync(
    path.join(dir, `${input.id}.jsonl`),
    JSON.stringify({ id: 'm1', role: 'user', content: 'hi', createdAt: input.updatedAt }) + '\n',
    'utf8',
  );
  if (input.deleted) {
    writeFileSync(path.join(dir, `${input.id}.jsonl.deleted`), '{}', 'utf8');
  }
}

describe('Project Session Radar, SessionAttachment rendering & recall_story(mode="sessions")', () => {
  let projectDir = '';

  beforeEach(() => {
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-session-radar-'));
  });

  afterEach(() => {
    setExecuteToolFn(undefined as unknown as Parameters<typeof setExecuteToolFn>[0]);
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('injects zero radar lines when no other primary/fork sessions exist and creates no index.db', () => {
    const now = Date.now();
    writeDiskSession(projectDir, { id: 'curr', title: '唯一会话', updatedAt: now });
    writeDiskSession(projectDir, {
      id: 'child-1',
      title: '子会话',
      updatedAt: now - 1000,
      sessionRole: 'child',
    });
    writeDiskSession(projectDir, {
      id: 'stub-1',
      title: '桩',
      updatedAt: now - 2000,
      agentName: 'chapter-chain-dogfood',
    });
    writeDiskSession(projectDir, {
      id: 'gone-1',
      title: '已删',
      updatedAt: now - 3000,
      deleted: true,
    });

    const radar = loadProjectSessionRadarForLeader(projectDir, 'curr', now);
    expect(radar).toBeNull();
    expect(
      existsSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'sessions', 'index.db')),
    ).toBe(false);

    const snap = buildSessionStateSnapshot({
      session: makeSession('curr', projectDir),
      projectSessionRadar: radar ?? undefined,
    });
    expect(snap).not.toContain('【项目会话雷达】');
  });

  it('injects 2-4 compact radar lines with total count and recent 3-5 other sessions', () => {
    const now = Date.now();
    writeDiskSession(projectDir, { id: 'curr', title: '当前会话', updatedAt: now });
    for (let i = 1; i <= 6; i += 1) {
      writeDiskSession(projectDir, {
        id: `other-${i}`,
        title: `历史主题${i}`,
        updatedAt: now - i * 3_600_000,
        sessionRole: i === 2 ? 'fork' : 'primary',
      });
    }

    const radar = loadProjectSessionRadarForLeader(projectDir, 'curr', now);
    expect(radar).not.toBeNull();
    expect(radar!.totalSessions).toBe(7);
    expect(radar!.otherCount).toBe(6);
    expect(radar!.otherSessions).toHaveLength(5);

    const snap = buildSessionStateSnapshot({
      session: makeSession('curr', projectDir),
      projectSessionRadar: radar!,
    });
    const radarIdx = snap.indexOf('【项目会话雷达】');
    expect(radarIdx).toBeGreaterThan(-1);
    const radarLines = snap
      .slice(radarIdx)
      .split('\n')
      .filter((line, idx) => idx === 0 || line.startsWith('  · '));
    expect(radarLines.length).toBeGreaterThanOrEqual(2);
    expect(radarLines.length).toBeLessThanOrEqual(4);
    expect(snap).toContain('本项目共 7 个主/分叉会话');
    expect(snap).toContain('other-1');
    expect(snap).toContain('other-5');
    expect(snap).not.toContain('other-6');
    expect(snap).toContain('recall_story(mode="sessions")');
  });

  it('renders SessionAttachment with structured block, digest, and recall_story follow-up guidance', () => {
    const rendered = renderAttachmentsIntoContent('请接续上次的设定结论', [
      {
        type: 'session',
        id: 'sess-prev-42',
        label: '世界观法阵推演',
        messageCount: 14,
        updatedAt: Date.UTC(2026, 11, 1, 12, 0),
        resolvedDigest: '### 世界观法阵推演\n**压缩摘要**\n已拍板三阶共鸣体系。',
      },
    ]);

    expect(rendered).toContain('[引用历史会话 · 世界观法阵推演]');
    expect(rendered).toContain('sessionId: sess-prev-42');
    expect(rendered).toContain('已拍板三阶共鸣体系');
    expect(rendered).toContain(
      'recall_story(mode="sessions", sessionAction="read", sessionIds=["sess-prev-42"])',
    );
    expect(rendered).toContain('请接续上次的设定结论');
  });

  it('recall_story(mode="sessions") delegates to session_history_read, blocks non-author POV, and forwards source-changed', async () => {
    const remoteSpy = vi.fn(async (toolId: string, params: Record<string, unknown>) => ({
      title: toolId,
      output: `delegated:${toolId}:${JSON.stringify(params)}`,
      metadata: { ok: true, count: 2 },
    }));
    setExecuteToolFn(remoteSpy);

    const okRes = await recallStoryTool.execute(
      { mode: 'sessions', sessionAction: 'read', sessionIds: ['s1', 's2'], sessionView: 'digest' },
      { projectPath: projectDir, sessionId: 'curr', abort: new AbortController().signal },
    );
    expect(okRes.metadata?.ok).toBe(true);
    expect(remoteSpy).toHaveBeenCalledWith(
      'session_history_read',
      expect.objectContaining({
        sessionAction: 'read',
        sessionIds: ['s1', 's2'],
        sessionView: 'digest',
      }),
      expect.any(Object),
    );

    // Non-author POV blocked before remote call
    remoteSpy.mockClear();
    const readerCtx = {
      h: { kind: 'whole-book' },
      t: { kind: 'latest' },
      pov: { kind: 'reader' },
      contextSha256: 'x',
    } as unknown as NativeReadContext;
    const povRes = await recallStoryTool.execute(
      { mode: 'sessions', sessionAction: 'list' },
      {
        projectPath: projectDir,
        sessionId: 'curr',
        readContext: readerCtx,
        abort: new AbortController().signal,
      },
    );
    expect(povRes.metadata?.ok).toBe(false);
    expect(povRes.metadata?.reason).toBe('read-context-pov-restricted');
    expect(remoteSpy).not.toHaveBeenCalled();

    // source-changed forwarded cleanly
    const driftCtx = {
      h: { kind: 'unavailable', reason: 'source-changed' },
      t: { kind: 'latest' },
      pov: { kind: 'author' },
      contextSha256: 'x',
    } as unknown as NativeReadContext;
    const driftRes = await recallStoryTool.execute(
      { mode: 'sessions', sessionAction: 'list' },
      {
        projectPath: projectDir,
        sessionId: 'curr',
        readContext: driftCtx,
        abort: new AbortController().signal,
      },
    );
    expect(driftRes.metadata?.ok).toBe(false);
    expect(driftRes.metadata?.reason).toBe('read-context-unavailable:source-changed');
    expect(remoteSpy).not.toHaveBeenCalled();
  });

  it('points stale-chapter guidance to the real refresh button and forbids fabricating 「一键同步本章状态」', () => {
    const snap = buildSessionStateSnapshot({
      session: makeSession('curr', projectDir),
      staleChapters: [
        { chapterId: 'ch03', episodeId: 'ep-3', title: '第三章', staleReasons: ['manual-edit'] },
      ],
    });
    expect(snap).toContain('【待同步已改章节（2A 写后状态提醒）】');
    expect(snap).toContain('写作页左侧章节栏顶部带橙色数字的刷新按钮 → 打开「作品资料」');
    expect(snap).toContain('请勿指引不存在的「一键同步本章状态」按钮');
    expect(snap).toContain('sync_chapter_state');
  });
});
