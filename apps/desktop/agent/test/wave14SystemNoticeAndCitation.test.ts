import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addMessage, deleteSession, updateStatus } from '../src/agent/session';
import { closeDb } from '../src/agent/persistence';
import {
  isRealUserTurnBoundary,
  NON_AUTHOR_USER_MESSAGE_KINDS,
  resolveActiveSkillLayers,
  SYNTHETIC_USER_MESSAGE_PREFIXES,
} from '../src/runtime/activeSkillState';
import { shouldCaptureAuthorOperationForMessageKind } from '../src/runtime/workflow/dialogueStreamRuntime';
import { DEFAULT_CLOSURE_PROMPT } from '../src/runtime/workflow/systemPrompt';
import { createWorkflowRuntime as createFixtureRuntime } from './nativeWorkflowFixture';
import { rmBestEffort } from './rmBestEffort';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { GenerateResult } from '../src/provider/ipc-provider';
import type { SessionMessage } from '../src/types';

function makeMsg(
  partial: Partial<SessionMessage> & Pick<SessionMessage, 'role' | 'content'>,
): SessionMessage {
  return {
    id: partial.id ?? `m-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: partial.createdAt ?? Date.now(),
    ...partial,
  };
}

describe('Wave 14: Backend real-author input predicate & author-visible citation discipline', () => {
  const tmpDirs: string[] = [];
  const createdSessionIds: string[] = [];

  afterEach(() => {
    while (createdSessionIds.length > 0) {
      deleteSession(createdSessionIds.pop()!);
    }
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      closeDb(dir);
      rmBestEffort(dir);
    }
  });

  it('excludes all non-author kinds and untagged synthetic prefixes from isRealUserTurnBoundary', () => {
    expect(
      isRealUserTurnBoundary(makeMsg({ role: 'user', content: '帮我梳理第一卷主线冲突' })),
    ).toBe(true);
    expect(isRealUserTurnBoundary(makeMsg({ role: 'assistant', content: '好的' }))).toBe(false);

    for (const kind of [
      'bg_completed_event',
      'chain_completed_event',
      'session_state_note',
      'methodology_nudge',
      'intent_restate',
      'aborted_partial',
    ] as const) {
      expect(NON_AUTHOR_USER_MESSAGE_KINDS.has(kind)).toBe(true);
      expect(
        isRealUserTurnBoundary(
          makeMsg({ role: 'user', kind, content: '看似普通的文本但带有非作者 kind' }),
        ),
      ).toBe(false);
    }

    for (const prefix of SYNTHETIC_USER_MESSAGE_PREFIXES) {
      expect(
        isRealUserTurnBoundary(makeMsg({ role: 'user', content: `${prefix} 附加测试内容` })),
      ).toBe(false);
      expect(
        isRealUserTurnBoundary(makeMsg({ role: 'user', content: `  \n${prefix} 带前导空白` })),
      ).toBe(false);
    }

    // Explicitly verify Wave 14 required prefixes
    expect(
      isRealUserTurnBoundary(
        makeMsg({ role: 'user', content: '你在上一条消息中尚未完成本回合动作，请继续。' }),
      ),
    ).toBe(false);
    expect(
      isRealUserTurnBoundary(
        makeMsg({
          role: 'user',
          content: '[系统通知：DeepInquiry v2 深度推演已完成 · runId=inq-123]',
        }),
      ),
    ).toBe(false);
    expect(
      isRealUserTurnBoundary(
        makeMsg({ role: 'user', content: '[链完成事件 · 系统回注] 写章链完成' }),
      ),
    ).toBe(false);
    expect(
      isRealUserTurnBoundary(
        makeMsg({ role: 'user', content: '[后台任务完成事件 · 系统回注] 子代理完成' }),
      ),
    ).toBe(false);
  });

  it('does not expire single-turn active skill overlay on bg/chain system wake events, only on genuine author turns', () => {
    const overlayToolMsg = makeMsg({
      role: 'tool',
      content: 'overlay loaded',
      toolResults: [
        {
          toolCallId: 'tc-1',
          toolName: 'skill',
          output: 'ok',
          metadata: {
            activeSkill: { name: 'character-naming' },
          },
        },
      ],
    });

    const withBgWake = resolveActiveSkillLayers([
      makeMsg({ role: 'user', content: '帮我给主角起个名字' }),
      overlayToolMsg,
      makeMsg({
        role: 'user',
        kind: 'bg_completed_event',
        content: '[系统通知：DeepInquiry v2 深度推演已完成 · runId=inq-1]',
      }),
      makeMsg({
        role: 'user',
        kind: 'chain_completed_event',
        content: '[链完成事件 · 系统回注] 刚才暂停待审的写章链已续跑完成。',
      }),
    ]);
    expect(withBgWake.overlay?.skill.name).toBe('character-naming');

    const withRealUser = resolveActiveSkillLayers([
      makeMsg({ role: 'user', content: '帮我给主角起个名字' }),
      overlayToolMsg,
      makeMsg({
        role: 'user',
        kind: 'bg_completed_event',
        content: '[系统通知：DeepInquiry v2 深度推演已完成 · runId=inq-1]',
      }),
      makeMsg({ role: 'user', content: '好的，接下来聊第二卷' }),
    ]);
    expect(withRealUser.overlay).toBeUndefined();
  });

  it('strictly preserves shouldCaptureAuthorOperationForMessageKind without regression', () => {
    expect(shouldCaptureAuthorOperationForMessageKind(undefined)).toBe(true);
    expect(shouldCaptureAuthorOperationForMessageKind('bg_completed_event')).toBe(true);
    expect(shouldCaptureAuthorOperationForMessageKind('chain_completed_event')).toBe(true);
    expect(shouldCaptureAuthorOperationForMessageKind('session_state_note')).toBe(false);
    expect(shouldCaptureAuthorOperationForMessageKind('methodology_nudge')).toBe(false);
    expect(shouldCaptureAuthorOperationForMessageKind('intent_restate')).toBe(false);
    expect(shouldCaptureAuthorOperationForMessageKind('aborted_partial')).toBe(false);
  });

  it('skips bg_completed_event and untagged system notices during explicit continue and rerun', async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w14-stream-'));
    tmpDirs.push(projectDir);
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      'meta:\n  id: p-w14\n  name: 测试书\n  type: novel\n  version: 1\n',
      'utf8',
    );

    const seenUserPrompts: string[] = [];
    const generate = vi.fn<GenerateFn>(async (messages): Promise<GenerateResult> => {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      seenUserPrompts.push(typeof lastUser?.content === 'string' ? lastUser.content : '');
      return { content: '已按真作者请求完成回应', finishReason: 'stop' };
    });

    const runtime = createFixtureRuntime({ generate });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath: projectDir,
      mode: 'discussion',
    });
    createdSessionIds.push(session.id);

    const realAuthorMsg = makeMsg({
      id: 'u-real-1',
      role: 'user',
      content: '请帮我总结主角当前的三条政治路线',
    });
    const bgWakeMsg = makeMsg({
      id: 'u-bg-1',
      role: 'user',
      kind: 'bg_completed_event',
      content: '[系统通知：DeepInquiry v2 深度推演已完成 · runId=inq-abc]',
    });
    const untaggedNoticeMsg = makeMsg({
      id: 'u-untagged-1',
      role: 'user',
      content: '你在上一条消息中尚未完成本回合动作，请继续。',
    });

    addMessage(session.id, realAuthorMsg);
    addMessage(session.id, bgWakeMsg);
    addMessage(session.id, untaggedNoticeMsg);
    updateStatus(session.id, 'aborted');

    // Explicit continue with a stale targetUserMessageId pointing at bg_completed_event must still resolve to realAuthorMsg
    await runtime.streamMessage({
      sessionId: session.id,
      content: '',
      resumeTurn: { mode: 'continue', targetUserMessageId: bgWakeMsg.id },
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    expect(seenUserPrompts.at(-1)).toContain('请帮我总结主角当前的三条政治路线');
    expect(seenUserPrompts.at(-1)).not.toContain('DeepInquiry v2 深度推演已完成');

    // Explicit rerun without targetUserMessageId must truncate after realAuthorMsg (not after bgWakeMsg) and re-send realAuthorMsg
    await runtime.streamMessage({
      sessionId: session.id,
      content: '',
      resumeTurn: { mode: 'rerun' },
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    expect(seenUserPrompts.at(-1)).toContain('请帮我总结主角当前的三条政治路线');
    expect(seenUserPrompts.at(-1)).not.toContain('DeepInquiry v2 深度推演已完成');
    const updated = runtime.getSession(session.id)!;
    expect(updated.messages.some((m) => m.id === bgWakeMsg.id)).toBe(false);
  });

  it('DEFAULT_CLOSURE_PROMPT removes raw internal path reporting and enforces author-visible citation discipline', () => {
    expect(DEFAULT_CLOSURE_PROMPT).not.toContain(
      'research/<YYYYMMDD>-<slug>-<shortId>/LANDING_REPORT.md',
    );
    expect(DEFAULT_CLOSURE_PROMPT).not.toContain('settings/inquiry-reports/');
    expect(DEFAULT_CLOSURE_PROMPT).not.toContain('.closure/history');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('作者可见引用纪律');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('closure-ref://');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('file:///');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('card-*.md');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('REPORT.md');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('human-readable Chinese titles');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('never expose internal filenames/IDs');
  });
});
