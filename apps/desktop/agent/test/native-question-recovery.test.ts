import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  recoveredAuthorQuestionRequestId,
  type PiNativeTurnInput,
} from '@closure/shared-contracts';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { closeDb, loadMessagesFromFile, persistSession } from '../src/agent/persistence';
import { evictSession } from '../src/agent/session';
import type { PendingQuestionState } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

let projectPath: string;
beforeEach(() => {
  projectPath = mkdtempSync(join(tmpdir(), 'native-question-recovery-'));
});
afterEach(() => {
  closeDb(projectPath);
  rmBestEffort(projectPath);
});
const reference = {
  sourceAssistantEntryId: '11',
  toolCallId: 'author-call',
  originalToolTaskId: '51',
  resultEntryId: '12',
};
function setup() {
  const generate = vi.fn(async () => ({ content: 'Done', finishReason: 'stop' as const }));
  const ports = scriptedNativePorts(generate);
  vi.mocked(ports.runNativeTurn).mockImplementation(async (input: PiNativeTurnInput) => {
    input.onEvent?.({
      kind: 'assistant',
      messageId: 'new-answer',
      nativeEntryId: '99',
      text: 'Done',
      toolCalls: [],
    });
    return { status: 'completed', answerEntryId: '99' };
  });
  const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
  const session = runtime.createSession({ agentName: 'writer', projectPath });
  const question: PendingQuestionState = {
    sessionId: session.id,
    projectPath,
    questionId: 'native-recovery:51:12',
    question: 'Which path?',
    createdAt: 1,
    nativeRecovery: { kind: 'interrupted-native-question', reference },
  };
  session.pendingQuestions = [question];
  return { runtime, session, question, ports, generate };
}
describe('recovered author facts use a new qualified turn', () => {
  it('bypasses the extinct promise, persists the source and stable author id, then reuses that user once in normal continuation', async () => {
    const { runtime, session, ports, generate } = setup();
    const extinct = vi.spyOn(runtime.questionChannel, 'resolve');
    expect(
      runtime.resolveQuestion(
        session.id,
        'native-recovery:51:12',
        { kind: 'write', text: 'First path' },
        projectPath,
      ),
    ).toMatchObject({ fallback: true });
    expect(extinct).not.toHaveBeenCalled();
    const user = session.messages.at(-1)!;
    expect(user).toMatchObject({
      id: recoveredAuthorQuestionRequestId(reference),
      role: 'user',
      nativeRecovery: { reference },
    });
    expect(loadMessagesFromFile(projectPath, session.id).at(-1)).toMatchObject({
      id: user.id,
      nativeRecovery: { reference },
    });
    await runtime.streamMessage({
      sessionId: session.id,
      content: user.content,
      recoveredAuthorQuestion: reference,
      abortSignal: new AbortController().signal,
      sendEvent: vi.fn(),
    });
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ports.runNativeTurn).mock.calls[0][0]).toMatchObject({
      requestId: user.id,
      recoveredAuthorQuestion: reference,
    });
    expect(session.messages.filter((message) => message.nativeRecovery !== undefined)).toHaveLength(
      1,
    );
    expect(
      loadMessagesFromFile(projectPath, session.id).filter((message) => message.id === user.id),
    ).toHaveLength(1);
    expect(generate).not.toHaveBeenCalled();
  });
  it('a cold repeat retains the same message id; conflicting answers do not overwrite the first fact', async () => {
    const { runtime, session, question } = setup();
    runtime.resolveQuestion(session.id, question.questionId, { kind: 'write', text: 'First' });
    session.pendingQuestions = [question];
    persistSession(session);
    evictSession(session.id);
    const reloaded = runtime.getSession(session.id, projectPath)!;
    expect(reloaded.messages[0]).toMatchObject({
      id: recoveredAuthorQuestionRequestId(reference),
      nativeRecovery: { reference },
    });
    runtime.resolveQuestion(
      session.id,
      question.questionId,
      { kind: 'write', text: 'First' },
      projectPath,
    );
    expect(reloaded.messages.filter((message) => message.role === 'user')).toHaveLength(1);
    reloaded.pendingQuestions = [question];
    expect(() =>
      runtime.resolveQuestion(
        session.id,
        question.questionId,
        { kind: 'write', text: 'Other' },
        projectPath,
      ),
    ).toThrow('native-question-answer-conflict');
    expect(reloaded.pendingQuestions).toEqual([question]);
    expect(reloaded.messages.filter((message) => message.role === 'user')).toHaveLength(1);
  });
});
