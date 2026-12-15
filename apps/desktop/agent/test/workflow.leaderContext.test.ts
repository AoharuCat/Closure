import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmBestEffort } from './rmBestEffort';
import { createWorkflowRuntime, lastNativeFixtureInput } from './nativeWorkflowFixture';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';

// Assignment survives both public message entry points; native owns context preparation.
describe('leader messages use the admitted native assignment', () => {
  let projectPath = '';
  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-leader-native-'));
  });
  afterEach(async () => {
    setTaskSlotResolver(undefined);
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });
  it.each(['send', 'stream'] as const)(
    '%s keeps the selected model and thinking on the native request',
    async (entry) => {
      const generate = vi.fn(async (..._args: unknown[]) => ({
        content: 'assigned answer',
        finishReason: 'stop',
      }));
      const runtime = createWorkflowRuntime({ generate });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      setTaskSlotResolver((slot) =>
        slot === 'dialogue'
          ? { keyId: 'fixture-key', modelId: 'fixture-model', thinking: 'high' }
          : undefined,
      );
      const input = {
        sessionId: session.id,
        content: 'author text',
        abortSignal: new AbortController().signal,
      };
      if (entry === 'send')
        expect((await runtime.sendMessage(input)).messages.at(-1)).toMatchObject({
          role: 'assistant',
          content: 'assigned answer',
        });
      else await runtime.streamMessage({ ...input, sendEvent: () => undefined });
      expect(lastNativeFixtureInput).toMatchObject({
        modelRef: { keyId: 'fixture-key', modelId: 'fixture-model' },
        thinkingLevel: 'high',
      });
      expect(
        'userContent' in lastNativeFixtureInput! &&
          String(lastNativeFixtureInput.userContent).startsWith('author text'),
      ).toBe(true);
      expect(generate).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['send', 'stream'] as const)(
    '%s reaches the external native seam with a genuinely empty text-only face',
    async (entry) => {
      const generate = vi.fn(async (..._args: unknown[]) => ({
        content: 'CLI text',
        finishReason: 'stop',
      }));
      const ports = scriptedNativePorts(generate);
      ports.resolveExternalTurnMode = vi.fn(async () => 'text-only');
      ports.supportsExternalModel = vi.fn(async () => true);
      ports.supportsNativeModel = vi.fn(async () => false);
      const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      setTaskSlotResolver((slot) =>
        slot === 'dialogue' ? { keyId: 'cli-key', modelId: 'cli-model' } : undefined,
      );
      const input = {
        sessionId: session.id,
        content: 'CLI author text',
        abortSignal: new AbortController().signal,
      };
      if (entry === 'send')
        expect((await runtime.sendMessage(input)).messages.at(-1)).toMatchObject({
          content: 'CLI text',
        });
      else await runtime.streamMessage({ ...input, sendEvent: () => undefined });
      expect(lastNativeFixtureInput).toMatchObject({
        externalMode: 'text-only',
        tools: [],
        modelRef: { keyId: 'cli-key', modelId: 'cli-model' },
      });
      expect(ports.supportsNativeModel).not.toHaveBeenCalled();
      expect(generate.mock.calls[0][2]).toEqual([]);
    },
  );
  it.each(['send', 'stream'] as const)(
    '%s delivers on-demand narrative evidence policy without forcing a lookup',
    async (entry) => {
      const systems: string[] = [];
      const generate = vi.fn(async (_messages: unknown, system?: string) => {
        if (system) systems.push(system);
        return { content: 'Hello', finishReason: 'stop' };
      });
      const runtime = createWorkflowRuntime({ generate });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      const input = {
        sessionId: session.id,
        content: '你好',
        abortSignal: new AbortController().signal,
      };
      if (entry === 'send') await runtime.sendMessage(input);
      else await runtime.streamMessage({ ...input, sendEvent: () => undefined });
      const system = systems.join('\n');
      expect(system).toContain('## Project Facts and Narrative Memory');
      expect(system).toContain('Retrieve real project evidence before making factual claims');
      expect(system).toContain('omit numeric `at` under actual-time domain');
      expect(system).toContain('readContextChoices');
      expect(system).toContain("readContextStatus: 'unavailable'");
      expect(system).toContain(
        'Separate plans/author profiles/character beliefs from published facts',
      );
      expect(system).toContain(
        'Pure greetings, general advice, or new hypotheticals need no lookup',
      );
      expect(generate).toHaveBeenCalledTimes(1);
    },
  );
});
