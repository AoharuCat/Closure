import { describe, expect, it } from 'vitest';
import {
  AGENT_RESUMABILITY_CHANNELS,
  MAX_BG_AUTO_RESUME_ATTEMPTS,
  TERMINAL_UNRESUMABLE_CHAPTER_ERROR_RE,
  agentSessionStatusSchema,
  bgTaskRecordSchema,
  desktopIpcSchema,
  incompleteChapterOutputSchema,
  interruptedWorkItemSchema,
  isTerminalUnresumableChapterErrorMessage,
  listInterruptedWorkInputSchema,
  listInterruptedWorkResultSchema,
  recoverInterruptedWorkInputSchema,
  recoverInterruptedWorkResultSchema,
  resumeBgTaskInputSchema,
  resumeBgTaskResultSchema,
  resumeTurnInputSchema,
} from '../src';

describe('agent-resumability shared contracts', () => {
  it('registers resumability IPC channels in desktopIpcSchema', () => {
    expect(
      desktopIpcSchema.safeParse({ channel: AGENT_RESUMABILITY_CHANNELS.resumeBgTask }).success,
    ).toBe(true);
    expect(
      desktopIpcSchema.safeParse({ channel: AGENT_RESUMABILITY_CHANNELS.listInterruptedWork })
        .success,
    ).toBe(true);
    expect(
      desktopIpcSchema.safeParse({ channel: AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork })
        .success,
    ).toBe(true);
  });

  it('supports interrupted in agentSessionStatusSchema alongside existing statuses', () => {
    for (const status of ['idle', 'running', 'completed', 'error', 'aborted', 'interrupted']) {
      expect(agentSessionStatusSchema.safeParse(status).success).toBe(true);
    }
  });

  it('validates resumeTurnInputSchema modes and optional targetUserMessageId', () => {
    expect(resumeTurnInputSchema.parse({ mode: 'continue' })).toEqual({ mode: 'continue' });
    expect(resumeTurnInputSchema.parse({ mode: 'rerun', targetUserMessageId: 'msg_1' })).toEqual({
      mode: 'rerun',
      targetUserMessageId: 'msg_1',
    });
    expect(resumeTurnInputSchema.safeParse({ mode: 'invalid' }).success).toBe(false);
  });

  it('keeps bgTaskRecordSchema backward-compatible while supporting prompt, autoResumeCount, and interruptedAt', () => {
    expect(MAX_BG_AUTO_RESUME_ATTEMPTS).toBe(2);
    const legacy = bgTaskRecordSchema.parse({
      taskId: 'bg_1',
      parentSessionId: 'sess_parent',
      childSessionId: 'sess_child',
      projectPath: '/proj',
      role: 'researcher',
      promptDigest: 'short digest',
      status: 'interrupted',
      notify: 'toast',
      createdAt: 1000,
    });
    expect(legacy.prompt).toBeUndefined();

    const extended = bgTaskRecordSchema.parse({
      taskId: 'bg_2',
      parentSessionId: 'sess_parent',
      childSessionId: 'sess_child_2',
      projectPath: '/proj',
      role: 'researcher',
      promptDigest: 'short digest',
      prompt: 'full untruncated research prompt exceeding 120 chars',
      status: 'running',
      notify: 'wake',
      createdAt: 1000,
      interruptedAt: 1500,
      resumedAt: 2000,
      resumedBy: 'leader',
      autoResumeCount: 1,
    });
    expect(extended.autoResumeCount).toBe(1);
    expect(extended.resumedBy).toBe('leader');
  });

  it('validates resume-bg-task, list-interrupted-work, and recover-interrupted-work schemas', () => {
    expect(
      resumeBgTaskInputSchema.parse({ taskId: 'bg_1', initiatedBy: 'leader' }).initiatedBy,
    ).toBe('leader');
    expect(
      resumeBgTaskResultSchema.parse({
        ok: true,
        handle: {
          taskId: 'bg_1',
          childSessionId: 'child_1',
          role: 'researcher',
          status: 'running',
        },
        task: {
          taskId: 'bg_1',
          parentSessionId: 'parent_1',
          childSessionId: 'child_1',
          projectPath: '/proj',
          role: 'researcher',
          promptDigest: 'digest',
          status: 'running',
          notify: 'toast',
          createdAt: 100,
        },
      }).ok,
    ).toBe(true);

    const item = interruptedWorkItemSchema.parse({
      kind: 'chapter-chain',
      id: 'sess_chain_1',
      sessionId: 'sess_chain_1',
      title: '第 12 章写作流程',
      detail: '已完成 4/8 步',
      updatedAt: 1700000000000,
      completedNodeCount: 4,
      resumable: true,
    });
    expect(listInterruptedWorkInputSchema.parse({ projectPath: '/proj' }).projectPath).toBe(
      '/proj',
    );
    expect(listInterruptedWorkResultSchema.parse({ items: [item] }).items).toHaveLength(1);

    expect(
      recoverInterruptedWorkInputSchema.parse({ projectPath: '/proj', action: 'resume' }).action,
    ).toBe('resume');
    expect(
      recoverInterruptedWorkResultSchema.parse({
        ok: true,
        resumedIds: ['bg_1'],
        dismissedIds: [],
        failed: [],
      }).resumedIds,
    ).toEqual(['bg_1']);
  });

  it('allows both output-limit and stream-interrupted in incompleteChapterOutputSchema', () => {
    expect(
      incompleteChapterOutputSchema.safeParse({ reason: 'output-limit', rawContent: 'abc' })
        .success,
    ).toBe(true);
    expect(
      incompleteChapterOutputSchema.safeParse({ reason: 'stream-interrupted', rawContent: 'abc' })
        .success,
    ).toBe(true);
  });

  it('treats turn-assignment-conflict as a terminal unresumable chapter error without matching unrelated errors', () => {
    expect(
      TERMINAL_UNRESUMABLE_CHAPTER_ERROR_RE.test(
        'turn-assignment-conflict: original frozen assignment missing, damaged or different',
      ),
    ).toBe(true);
    expect(
      isTerminalUnresumableChapterErrorMessage(
        'node "draft-writer-agent" error: threw: turn-assignment-conflict: requestId req_1 already admitted',
      ),
    ).toBe(true);
    expect(isTerminalUnresumableChapterErrorMessage('turn-assignment-conflict')).toBe(true);
    expect(isTerminalUnresumableChapterErrorMessage('turn-assignment-conflict-v2')).toBe(false);
    expect(isTerminalUnresumableChapterErrorMessage('transient network timeout')).toBe(false);
  });
});
