import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextUsageEventData } from '../src/types';
import type { PiNativeTurnEvent } from '@closure/shared-contracts';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmBestEffort } from './rmBestEffort';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { scriptedNativePorts } from './scriptedNativeFixtures';

describe('native context usage event projection', () => {
  let projectPath = '';
  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-native-context-'));
  });
  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });
  async function run(usage?: Extract<PiNativeTurnEvent, { kind: 'context_usage' }>) {
    const generate = vi.fn(async () => ({ content: 'native answer', finishReason: 'stop' }));
    const ports = scriptedNativePorts(generate);
    const original = ports.runNativeTurn;
    ports.runNativeTurn = async (input, execute) => {
      if (usage) input.onEvent?.(usage);
      return original(input, execute);
    };
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const events: { type: string; data: unknown }[] = [];
    await runtime.streamMessage({
      sessionId: session.id,
      content: 'author request',
      abortSignal: new AbortController().signal,
      sendEvent: (event) => events.push(event),
    });
    return events;
  }
  it('forwards the trusted prepared measurement, window and redline without recomputing a model catalog estimate', async () => {
    const events = await run({
      kind: 'context_usage',
      usedTokens: 431,
      windowTokens: 7000,
      redlinePercent: 82,
      provenance: 'native-prepared-estimate',
    });
    expect(events.find((event) => event.type === 'context-usage')?.data).toMatchObject({
      usedTokens: 431,
      windowTokens: 7000,
      redlinePercent: 82,
    });
    expect(events.at(-1)?.type).toBe('done');
  });
  it('retains an unknown window and emits the measurement alongside assistant and done', async () => {
    const events = await run({
      kind: 'context_usage',
      usedTokens: 37,
      windowTokens: null,
      redlinePercent: 95,
      provenance: 'native-prepared-estimate',
    });
    const data = events.find((event) => event.type === 'context-usage')
      ?.data as ContextUsageEventData;
    expect(data).toMatchObject({ usedTokens: 37, windowTokens: null, redlinePercent: 95 });
    expect(events.map((event) => event.type)).toContain('assistant');
    expect(events.at(-1)?.type).toBe('done');
  });
  it('does not fabricate context usage when the native host reported no measurement', async () => {
    const events = await run();
    expect(events.some((event) => event.type === 'context-usage')).toBe(false);
    expect(events.map((event) => event.type)).toContain('assistant');
  });
});
