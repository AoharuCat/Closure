import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PiNativeTurnInput } from '@closure/shared-contracts';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { closeDb } from '../src/agent/persistence';
import { registry } from '../src/tool/registry';
import { presentResultTool } from '../src/tool/present-result';
import { rmBestEffort } from './rmBestEffort';

let projectPath: string;
const attachment = {
  type: 'image' as const,
  id: 'image-fixture',
  path: 'inbox/images/fixture.png',
  b64hash: 'a'.repeat(64),
  label: 'fixture.png',
};
beforeEach(() => {
  projectPath = mkdtempSync(join(tmpdir(), 'native-workflow-media-'));
  registry.__clearForTest();
  registry.register(presentResultTool);
});
afterEach(() => {
  closeDb(projectPath);
  rmBestEffort(projectPath);
});

function setup() {
  const generate = vi.fn(async () => ({ content: 'Done', finishReason: 'stop' as const }));
  const ports = scriptedNativePorts(generate);
  vi.mocked(ports.runNativeTurn).mockImplementation(async (input: PiNativeTurnInput) => {
    input.onEvent?.({
      kind: 'assistant',
      messageId: input.requestId,
      nativeEntryId: input.requestId,
      text: 'Done',
      toolCalls: [],
    });
    return { status: 'completed', answerEntryId: input.requestId };
  });
  const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
  const session = runtime.createSession({ agentName: 'writer', projectPath });
  return { ports, runtime, session };
}

describe('normal workflow attachment to native input', () => {
  it.each(['send', 'stream'] as const)(
    '%s carries the uploaded image reference beside current text',
    async (lane) => {
      const { ports, runtime, session } = setup();
      const input = {
        sessionId: session.id,
        content: 'Read the number in this picture',
        attachments: [attachment],
        abortSignal: new AbortController().signal,
      };
      if (lane === 'send') await runtime.sendMessage(input);
      else await runtime.streamMessage({ ...input, sendEvent: vi.fn() });
      const native = vi.mocked(ports.runNativeTurn).mock.calls[0][0];
      expect(native.projectPath).toBe(projectPath);
      expect(native.userContent).toEqual([
        { type: 'text', text: expect.stringContaining('Read the number in this picture') },
        { type: 'image-reference', path: attachment.path, sha256: attachment.b64hash },
      ]);
      expect(JSON.stringify(native.userContent)).not.toContain('base64');
    },
  );

  it('a subsequent plain turn does not append the previous attachment again', async () => {
    const { ports, runtime, session } = setup();
    await runtime.sendMessage({
      sessionId: session.id,
      content: 'Read picture',
      attachments: [attachment],
      abortSignal: new AbortController().signal,
    });
    await runtime.sendMessage({
      sessionId: session.id,
      content: 'Now answer in one word',
      abortSignal: new AbortController().signal,
    });
    expect(typeof vi.mocked(ports.runNativeTurn).mock.calls[1][0].userContent).toBe('string');
    expect(vi.mocked(ports.runNativeTurn).mock.calls[1][0].userContent).not.toContain(
      attachment.path,
    );
  });

  it('completion repair reuses native history without submitting the image twice', async () => {
    const { ports, runtime, session } = setup();
    runtime.setSessionBehaviorMode(session.id, 'plan');
    await expect(
      runtime.sendMessage({
        sessionId: session.id,
        content: 'Read picture',
        attachments: [attachment],
        abortSignal: new AbortController().signal,
      }),
    ).rejects.toThrow('present-result-required');
    const calls = vi.mocked(ports.runNativeTurn).mock.calls;
    expect(calls).toHaveLength(2);
    expect(Array.isArray(calls[0][0].userContent)).toBe(true);
    expect(typeof calls[1][0].userContent).toBe('string');
    expect(calls[1][0].followUpOfRequestId).toBe(calls[0][0].requestId);
  });

  it.each(['', 'untrusted-fingerprint'])(
    'rejects invalid attachment fingerprint %j before native dispatch',
    async (b64hash) => {
      const { ports, runtime, session } = setup();
      await expect(
        runtime.sendMessage({
          sessionId: session.id,
          content: 'Read picture',
          attachments: [{ ...attachment, b64hash }],
          abortSignal: new AbortController().signal,
        }),
      ).rejects.toThrow();
      expect(ports.runNativeTurn).not.toHaveBeenCalled();
    },
  );
});
