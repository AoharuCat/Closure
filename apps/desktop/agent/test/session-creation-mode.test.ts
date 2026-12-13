import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { mkdtempSync, readFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

// ─────────────────────────────────────────────────────────────────────────────
// 9.8 创作模式 W3（design D1/§3）：会话级创作模式标志全链——SessionState 字段 / 持久化
// meta / setSessionCreationMode（boolean 校验 + 运行中拒改）/ createSession 缺省与垃圾归一。
// 协议段 gating 的注入面断言在 council-protocol-segment.test.ts（W2 文件，本文件只钉状态链）。
// ─────────────────────────────────────────────────────────────────────────────

describe('9.8 W3 — 会话级创作模式标志（design D1）', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-creation-mode-'));
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  it('createSession 缺省 off（undefined）；显式 true/false 原样；垃圾值归一 undefined', async () => {
    const { createSession } = await import('../src/agent/session');
    expect(createSession({ agentName: 'writer', projectPath }).creationMode).toBeUndefined();
    expect(
      createSession({ agentName: 'writer', projectPath, creationMode: true }).creationMode,
    ).toBe(true);
    expect(
      createSession({ agentName: 'writer', projectPath, creationMode: false }).creationMode,
    ).toBe(false);
    // truthy 垃圾不翻开关（mirror normalizeTrustAdjudication 的 typeof 归一哲学）。
    expect(
      createSession({ agentName: 'writer', projectPath, creationMode: 'yes' as never })
        .creationMode,
    ).toBeUndefined();
  });

  it('setSessionCreationMode：true/false 均落字段 + meta 磁盘持久化', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { getSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime({ generate: vi.fn() });
    const session = runtime.createSession({ agentName: 'writer', projectPath });

    expect(runtime.setSessionCreationMode(session.id, true)).toBe(true);
    expect(getSession(session.id)?.creationMode).toBe(true);
    const metaRaw = readFileSync(
      path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions', `${session.id}.meta.json`),
      'utf-8',
    );
    expect(JSON.parse(metaRaw).creationMode).toBe(true);

    expect(runtime.setSessionCreationMode(session.id, false)).toBe(true);
    expect(getSession(session.id)?.creationMode).toBe(false);
  });

  it('setSessionCreationMode：非 boolean 垃圾 / session 缺 → false（IPC 边界外的第二防线）', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({ generate: vi.fn() });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    expect(runtime.setSessionCreationMode(session.id, 'yes' as never)).toBe(false);
    expect(runtime.setSessionCreationMode(session.id, undefined as never)).toBe(false);
    expect(runtime.setSessionCreationMode('no-such-session', true)).toBe(false);
    // 未修改。
    expect(runtime.getSession(session.id)?.creationMode).toBeUndefined();
  });

  it('loadSession 从磁盘恢复标志（evict 后 reload——进程重启语义）', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { evictSession, loadSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime({ generate: vi.fn() });
    const session = runtime.createSession({ agentName: 'writer', projectPath, creationMode: true });
    evictSession(session.id);
    expect(loadSession(session.id, projectPath)?.creationMode).toBe(true);
  });

  it('loadSession 旧 meta 无字段 → 缺省 off（零 migration）', async () => {
    const { createSession, evictSession, loadSession } = await import('../src/agent/session');
    const session = createSession({ agentName: 'writer', projectPath });
    evictSession(session.id);
    expect(loadSession(session.id, projectPath)?.creationMode).toBeUndefined();
  });
});
