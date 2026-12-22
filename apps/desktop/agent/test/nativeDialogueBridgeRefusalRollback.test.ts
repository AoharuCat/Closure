import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  type NativeDialoguePorts,
  type PiNativeTurnEvent,
} from '@closure/shared-contracts';
import { createNativeDialogueBridge } from '../src/runtime/workflow/nativeDialogueBridge';
import type { WorkflowRuntimeContext } from '../src/runtime/workflow/types';
import type { RuntimeStreamEvent, SessionMessage, SessionState } from '../src/types';
import { createQuestionChannel } from '../src/runtime/questionChannel';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmBestEffort(dir);
});

function makeSessionFixture(sessionId: string): {
  projectPath: string;
  transcriptPath: string;
  session: SessionState;
} {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'b2-bridge-rollback-'));
  tempDirs.push(projectPath);
  const sessionsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const transcriptPath = path.join(sessionsDir, `${sessionId}.jsonl`);
  const userMsg: SessionMessage = {
    id: 'u-1',
    role: 'user',
    content: '续写雨夜码头',
    createdAt: 1000,
  };
  writeFileSync(transcriptPath, `${JSON.stringify(userMsg)}\n`, 'utf-8');
  const session: SessionState = {
    id: sessionId,
    agentName: 'leader',
    projectPath,
    status: 'running',
    permissionMode: 'execution',
    messages: [userMsg],
    children: [],
    createdAt: 1000,
    updatedAt: 1000,
  };
  return { projectPath, transcriptPath, session };
}

describe('B2 nativeDialogueBridge stream_replaced & turn_rollback sync', () => {
  it('clears streamedAssistant on stream_replaced, strips rollbackEntryIds from projected + session.messages + disk JSONL on turn_rollback, and forwards aligned wire events', async () => {
    const sessionId = 'sess-bridge-b2';
    const { transcriptPath, session } = makeSessionFixture(sessionId);
    const sentEvents: RuntimeStreamEvent[] = [];

    const mockPorts: Partial<NativeDialoguePorts> = {
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      runNativeTurn: async (input) => {
        const emit = (ev: PiNativeTurnEvent) => input.onEvent(ev);
        // 1. Committed write tool step (preserved in post-write-tail rollback)
        emit({
          kind: 'assistant',
          messageId: 'pi@11',
          nativeEntryId: '11',
          text: '',
          toolCalls: [{ id: 'tc-w1', name: 'chapter_write', arguments: '{}' }],
          stopReason: 'toolUse',
        });
        emit({
          kind: 'tool',
          messageId: 'pi@11',
          nativeEntryId: '12',
          callId: 'tc-w1',
          toolName: 'chapter_write',
          output: 'saved:ch-1',
          isError: false,
        });
        // 2. Trailing readonly step (will be rolled back)
        emit({
          kind: 'assistant',
          messageId: 'pi@13',
          nativeEntryId: '13',
          text: 'checking chapters',
          toolCalls: [{ id: 'tc-r1', name: 'read_chapters', arguments: '{}' }],
          stopReason: 'toolUse',
        });
        emit({
          kind: 'tool',
          messageId: 'pi@13',
          nativeEntryId: '14',
          callId: 'tc-r1',
          toolName: 'read_chapters',
          output: 'readonly-body',
          isError: false,
        });
        // 3. Partial refusal stream -> stream_replaced clears buffer before replacement!
        emit({ kind: 'assistant_start', messageId: 'pi-stream-1' });
        emit({ kind: 'delta', messageId: 'pi-stream-1', field: 'text', text: '抱歉，我无法' });
        emit({
          kind: 'stream_replaced',
          messageId: 'pi-stream-2',
          stage: 'l1-same-model',
          reason: 'multilingual_hard_refusal_detected',
          attempt: 1,
          maxAttempts: 2,
        });
        emit({
          kind: 'model_retry',
          retry: {
            attempt: 1,
            maxRetries: 2,
            delayMs: 0,
            nextRetryAt: 2000,
            reasonCode: 'refusal-l1-same-model',
          },
        });
        // 4. turn_rollback removes trailing entries 13 & 14 while preserving 11 & 12
        emit({
          kind: 'turn_rollback',
          rollbackEntryIds: ['13', '14'],
          mode: 'post-write-tail',
          preservedWriteTools: ['chapter_write'],
          nextStage: 'l1-same-model',
        });
        // 5. Final clean replacement stream + committed assistant
        emit({ kind: 'assistant_start', messageId: 'pi-stream-3' });
        emit({ kind: 'delta', messageId: 'pi-stream-3', field: 'text', text: '干净终稿正文。' });
        emit({
          kind: 'assistant',
          messageId: 'pi@17',
          nativeEntryId: '17',
          text: '干净终稿正文。',
          toolCalls: [],
          stopReason: 'stop',
        });
        return { status: 'completed', answerEntryId: '17' };
      },
    };

    const bridge = createNativeDialogueBridge({
      nativeDialogue: mockPorts as NativeDialoguePorts,
      questionChannel: createQuestionChannel(),
      solverToolScopes: new Map(),
      solverDispatch: { getStore: () => undefined } as never,
      researchReportDispatch: { getStore: () => undefined } as never,
      researchReportAttempt: { getStore: () => undefined } as never,
      projectToolSpecForNative: (t) => ({
        id: t.id,
        description: t.description,
        parametersJson: {},
      }),
      runtime: {} as never,
    } as unknown as WorkflowRuntimeContext);

    const projected = await bridge.runNativeDialogueTurn({
      lane: 'dialogue',
      sessionId,
      session,
      requestId: 'req-bridge-b2',
      userContent: '续写雨夜码头',
      systemPrompt: 'sys',
      tools: [],
      modelRef: { keyId: 'k1', modelId: 'm1' },
      abort: new AbortController().signal,
      sendEvent: (ev) => sentEvents.push(ev),
      onLaneMessage: (msg) => {
        session.messages.push(msg);
      },
    });

    // Projected contains ONLY preserved write step (11, 12) + clean final assistant (17)
    expect(projected.map((m) => m.nativeEntryId)).toEqual(['11', '12', '17']);
    expect(projected.at(-1)?.content).toBe('干净终稿正文。');
    expect(projected.at(-1)?.content).not.toContain('抱歉');

    // session.messages retains user + preserved write step (11, 12) + final (17), ZERO rolled-back (13, 14)
    expect(session.messages.map((m) => m.nativeEntryId ?? m.id)).toEqual(['u-1', '11', '12', '17']);

    // Disk JSONL synced cleanly with zero rolled-back entries
    expect(existsSync(transcriptPath)).toBe(true);
    const diskText = readFileSync(transcriptPath, 'utf-8');
    expect(diskText).not.toContain('readonly-body');
    expect(diskText).not.toContain('checking chapters');
    expect(diskText).toContain('saved:ch-1');

    // Wire events aligned with B3 UI contract
    expect(sentEvents.find((e) => e.type === 'stream_replaced')).toEqual({
      type: 'stream_replaced',
      data: {
        messageId: 'pi-stream-2',
        stage: 'l1-same-model',
        reason: 'multilingual_hard_refusal_detected',
        attempt: 1,
        maxAttempts: 2,
      },
    });
    expect(sentEvents.find((e) => e.type === 'turn_rollback')).toEqual({
      type: 'turn_rollback',
      data: {
        rollbackEntryIds: ['13', '14'],
        mode: 'post-write-tail',
        preservedWriteTools: ['chapter_write'],
        nextStage: 'l1-same-model',
      },
    });
    expect(sentEvents.find((e) => e.type === 'model_retry')).toEqual({
      type: 'model_retry',
      data: {
        attempt: 1,
        maxRetries: 2,
        delayMs: 0,
        nextRetryAt: 2000,
        reasonCode: 'refusal-l1-same-model',
      },
    });
  });
});
