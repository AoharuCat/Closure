import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('runtime session tree', () => {
  let projectPath = '';
  let closeAllDbs: () => void;

  beforeEach(async () => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-session-tree-'));
    const persistence = await import('../src/agent/persistence');
    closeAllDbs = persistence.closeAllDbs;
  });

  afterEach(() => {
    closeAllDbs();
    rmBestEffort(projectPath); // 08-29：turbo 并行负载 EPERM 实证 maxRetries 不敌（登记残留 #7 换收敛，CR-001 全吞定谳）
    vi.resetModules();
  });

  it('creates primary and child sessions, lists children, and persists fork metadata', async () => {
    const sessionTree = await import('../src/runtime/sessionTree');
    const sessionStore = await import('../src/agent/session');

    const primary = sessionTree.createPrimarySession({
      agentName: 'writer',
      projectPath,
    });

    expect(primary.sessionRole).toBe('primary');
    expect(primary.parentId).toBeUndefined();
    expect(primary.children).toEqual([]);

    const child = sessionTree.createChildSession({
      parentId: primary.id,
    });

    expect(child.parentId).toBe(primary.id);
    expect(child.sessionRole).toBe('child');
    expect(sessionTree.listChildren(primary.id)).toEqual([child.id]);

    const branchPoint = {
      id: randomUUID(),
      nativeEntryId: 'entry-exact-47',
      role: 'user' as const,
      content: 'Branch from here.',
      createdAt: Date.now(),
    };
    sessionStore.addMessage(primary.id, branchPoint);

    const fork = await sessionTree.forkSession({
      sourceSessionId: primary.id,
      nativeEntryId: branchPoint.nativeEntryId,
      nativeDialogue: {
        forkNativeSession: vi.fn(async (input) => ({
          status: 'ok' as const,
          sessionId: input.targetSessionId,
          conversationId: 'native-fork-9',
          sourceConversationId: 'native-source-8',
          entryId: input.entryId,
        })),
      },
    });

    expect(fork.parentId).toBe(primary.id);
    expect(fork.sessionRole).toBe('fork');
    expect(fork.branchFromMessageId).toBe(branchPoint.id);
    expect(fork.messages).toHaveLength(1);
    expect(fork.messages[0]?.content).toBe('Branch from here.');
    expect(sessionTree.listChildren(primary.id)).toEqual([child.id, fork.id]);

    vi.resetModules();

    const reloadedSessions = await import('../src/agent/session');
    const loadedPrimary = reloadedSessions.loadSession(primary.id, projectPath);
    const loadedChild = reloadedSessions.loadSession(child.id, projectPath);
    const loadedFork = reloadedSessions.loadSession(fork.id, projectPath);

    expect(loadedPrimary?.children).toEqual([child.id, fork.id]);
    expect(loadedChild?.parentId).toBe(primary.id);
    expect(loadedChild?.sessionRole).toBe('child');
    expect(loadedFork?.branchFromMessageId).toBe(branchPoint.id);
    expect(loadedFork?.sessionRole).toBe('fork');
    expect(loadedFork?.messages).toHaveLength(1);
    expect(loadedFork?.messages[0]?.content).toBe('Branch from here.');
  });

  it('CR-delta-3: preserves readonly/discuss/plan capabilityMode and behaviorMode monotonically on non-ephemeral createChildSession', async () => {
    const sessionTree = await import('../src/runtime/sessionTree');
    const sessionStore = await import('../src/agent/session');
    const persistence = await import('../src/agent/persistence');

    const readonlyParent = sessionStore.createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'readonly',
      behaviorMode: 'normal',
      creationMode: true,
      participationGear: 'steer',
      sessionRole: 'primary',
      children: [],
    });
    expect(readonlyParent.permissionMode).toBe('discussion');
    expect(readonlyParent.capabilityMode).toBe('readonly');
    expect(readonlyParent.behaviorMode).toBe('discuss');
    expect(sessionStore.getSessionCapabilityMode(readonlyParent.id)).toBe('readonly');

    const readonlyChild = sessionTree.createChildSession({
      parentId: readonlyParent.id,
      agentName: 'reviewer',
    });
    expect(readonlyChild.capabilityMode).toBe('readonly');
    expect(readonlyChild.permissionMode).toBe('discussion');
    expect(readonlyChild.behaviorMode).toBe('discuss');
    expect(readonlyChild.creationMode).toBe(true);
    expect(readonlyChild.participationGear).toBe('steer');
    expect(sessionStore.getSessionCapabilityMode(readonlyChild.id)).toBe('readonly');
    expect(persistence.loadSessionMeta(projectPath, readonlyChild.id)?.capabilityMode).toBe(
      'readonly',
    );

    // Attempted behaviorMode change must never escalate readonly child to interactive
    sessionStore.updateSessionBehaviorMode(readonlyChild.id, 'normal');
    expect(readonlyChild.capabilityMode).toBe('readonly');
    expect(readonlyChild.behaviorMode).toBe('discuss');
    expect(sessionStore.getSessionCapabilityMode(readonlyChild.id)).toBe('readonly');

    // Discuss parent -> child must stay discuss (never escalate to interactive/normal)
    const discussParent = sessionStore.createSession({
      agentName: 'writer',
      projectPath,
      behaviorMode: 'discuss',
      sessionRole: 'primary',
      children: [],
    });
    expect(discussParent.capabilityMode).toBe('discuss');
    expect(discussParent.behaviorMode).toBe('discuss');
    const discussChild = sessionTree.createChildSession({ parentId: discussParent.id });
    expect(discussChild.capabilityMode).toBe('discuss');
    expect(discussChild.behaviorMode).toBe('discuss');
    expect(sessionStore.getSessionCapabilityMode(discussChild.id)).toBe('discuss');

    // Plan parent -> child must stay plan (never escalate to interactive/normal)
    const planParent = sessionStore.createSession({
      agentName: 'writer',
      projectPath,
      behaviorMode: 'plan',
      sessionRole: 'primary',
      children: [],
    });
    expect(planParent.capabilityMode).toBe('plan');
    expect(planParent.behaviorMode).toBe('plan');
    const planChild = sessionTree.createChildSession({ parentId: planParent.id });
    expect(planChild.capabilityMode).toBe('plan');
    expect(planChild.behaviorMode).toBe('plan');
    expect(sessionStore.getSessionCapabilityMode(planChild.id)).toBe('plan');

    // Reload from disk after module reset: capabilityMode & behaviorMode must stay preserved
    vi.resetModules();
    const reloadedSessions = await import('../src/agent/session');
    const reloadedReadonlyChild = reloadedSessions.loadSession(readonlyChild.id, projectPath);
    const reloadedDiscussChild = reloadedSessions.loadSession(discussChild.id, projectPath);
    const reloadedPlanChild = reloadedSessions.loadSession(planChild.id, projectPath);

    expect(reloadedReadonlyChild?.capabilityMode).toBe('readonly');
    expect(reloadedReadonlyChild?.behaviorMode).toBe('discuss');
    expect(reloadedSessions.getSessionCapabilityMode(readonlyChild.id)).toBe('readonly');
    expect(reloadedDiscussChild?.capabilityMode).toBe('discuss');
    expect(reloadedDiscussChild?.behaviorMode).toBe('discuss');
    expect(reloadedPlanChild?.capabilityMode).toBe('plan');
    expect(reloadedPlanChild?.behaviorMode).toBe('plan');
  });
});
