import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeDialoguePorts } from '@closure/shared-contracts';
import { addMessage, createSession } from '../src/agent/session';
import { closeAllDbs, persistContinuation } from '../src/agent/persistence';
import { forkSession } from '../src/runtime/sessionTree';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

describe('current native branch consumers', () => {
  let projectPath: string;
  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'native-consumers-'));
  });
  afterEach(() => {
    closeAllDbs();
    rmBestEffort(projectPath);
  });

  function source() {
    const session = createSession({
      agentName: 'writer',
      projectPath,
      behaviorMode: 'plan',
      creationMode: true,
    });
    addMessage(session.id, {
      id: 'business-user',
      role: 'user',
      content: 'Original author decision',
      createdAt: 1,
    });
    addMessage(session.id, {
      id: 'projection-opaque',
      nativeEntryId: 'native-opaque-47',
      role: 'assistant',
      content: 'Original answer',
      reasoning: 'Full reasoning',
      reasoningSignature: 'exact-signature',
      generatedBy: { keyId: 'configured', modelId: 'actual-model' },
      createdAt: 2,
    });
    addMessage(session.id, {
      id: 'later-user',
      role: 'user',
      content: 'Later branch',
      createdAt: 3,
    });
    return session;
  }

  function admitted() {
    return vi.fn<NonNullable<NativeDialoguePorts['forkNativeSession']>>(async (input) => ({
      status: 'ok',
      sessionId: input.targetSessionId,
      conversationId: 'fork-native',
      sourceConversationId: 'source-native',
      entryId: input.entryId,
    }));
  }

  it('forks the exact committed point and retains author/model/signature projections', async () => {
    const original = source();
    const forkNativeSession = admitted();
    const fork = await forkSession({
      sourceSessionId: original.id,
      nativeEntryId: 'native-opaque-47',
      nativeDialogue: { forkNativeSession },
    });
    expect(forkNativeSession).toHaveBeenCalledWith({
      projectPath,
      sourceSessionId: original.id,
      targetSessionId: fork.id,
      entryId: 'native-opaque-47',
    });
    expect(fork.messages).toEqual(original.messages.slice(0, 2));
    expect(fork.messages[1]).toMatchObject({
      nativeEntryId: 'native-opaque-47',
      reasoningSignature: 'exact-signature',
      generatedBy: { modelId: 'actual-model' },
    });
    expect(fork.behaviorMode).toBe('plan');
    expect(fork.creationMode).toBe(true);
    expect(original.children).toEqual([fork.id]);
    fork.messages[1].content = 'Different UI projection';
    expect(original.messages[1].content).toBe('Original answer');
  });

  it.each(['projection-opaque', 'pi@47', 'missing-native'])(
    'never infers native identity from %s',
    async (nativeEntryId) => {
      const original = source();
      const forkNativeSession = admitted();
      await expect(
        forkSession({
          sourceSessionId: original.id,
          nativeEntryId,
          nativeDialogue: { forkNativeSession },
        }),
      ).rejects.toThrow('projection-unavailable');
      expect(forkNativeSession).not.toHaveBeenCalled();
      expect(original.children).toEqual([]);
    },
  );

  it('retains the original projection and creates no business branch on native refusal', async () => {
    const original = source();
    const forkNativeSession = vi.fn<NonNullable<NativeDialoguePorts['forkNativeSession']>>(
      async () => ({ status: 'error', error: 'original-source-cancelled' }),
    );
    await expect(
      forkSession({
        sourceSessionId: original.id,
        nativeEntryId: 'native-opaque-47',
        nativeDialogue: { forkNativeSession },
      }),
    ).rejects.toThrow('original-source-cancelled');
    expect(original.children).toEqual([]);
    expect(original.messages).toHaveLength(3);
  });

  it('refuses a running source and unavailable port before native effects', async () => {
    const original = source();
    const forkNativeSession = admitted();
    original.status = 'running';
    await expect(
      forkSession({
        sourceSessionId: original.id,
        nativeEntryId: 'native-opaque-47',
        nativeDialogue: { forkNativeSession },
      }),
    ).rejects.toThrow('source-running');
    expect(forkNativeSession).not.toHaveBeenCalled();
    original.status = 'idle';
    await expect(
      forkSession({
        sourceSessionId: original.id,
        nativeEntryId: 'native-opaque-47',
        nativeDialogue: {},
      }),
    ).rejects.toThrow('port-unavailable');
    expect(original.children).toEqual([]);
  });

  it('native continuation restores its saved point instead of the latest business tail', async () => {
    const original = source();
    const forkNativeSession = admitted();
    const generate = vi.fn(async () => {
      throw new Error('No provider permitted in continuation');
    });
    const runtime = createWorkflowRuntime({
      nativeDialogue: { ...scriptedNativePorts(generate), forkNativeSession },
    });
    const snapshot = runtime.createContinuationSnapshot(original.id, {
      activeSkill: 'original-skill',
      checkpoints: [],
    });
    persistContinuation(projectPath, {
      continuationId: 'saved',
      sessionId: original.id,
      createdAt: 1,
      snapshot,
    });
    addMessage(original.id, {
      id: 'new-projection',
      nativeEntryId: 'new-native-point',
      role: 'assistant',
      content: 'Newer answer',
      createdAt: 4,
    });
    const restored = await runtime.restoreContinuation(original.id, 'saved');
    expect(forkNativeSession.mock.calls[0][0].entryId).toBe('native-opaque-47');
    expect(restored.session.messages).toEqual(original.messages.slice(0, 2));
    expect(restored.session.messages[1].reasoningSignature).toBe('exact-signature');
    expect(restored.workflowState.activeSkill).toBe('original-skill');
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(['missing', 'foreign-session'])(
    'native continuation refuses %s original anchors before effects',
    async (damage) => {
      const original = source();
      const forkNativeSession = admitted();
      const generate = vi.fn(async () => {
        throw new Error('No provider permitted in continuation');
      });
      const runtime = createWorkflowRuntime({
        nativeDialogue: { ...scriptedNativePorts(generate), forkNativeSession },
      });
      const snapshot = runtime.createContinuationSnapshot(original.id, { checkpoints: [] });
      if (damage === 'missing') delete snapshot.nativeEntryId;
      else snapshot.sessionId = 'another-business-session';
      persistContinuation(projectPath, {
        continuationId: 'damaged',
        sessionId: original.id,
        createdAt: 1,
        snapshot,
      });
      await expect(runtime.restoreContinuation(original.id, 'damaged')).rejects.toThrow(
        'original-entry-unavailable',
      );
      expect(forkNativeSession).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect(original.children).toEqual([]);
    },
  );
});
