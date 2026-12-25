import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TextGenerationResponse } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { createWorkflowRuntime } from '@closure/desktop-agent';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveEffectiveTurnThinking } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/turnThinkingControl';
import {
  isLikelyReadonlyToolName,
  wrapPreWriteBackupExecutor,
} from '../../main/runtime/piDurable/dialogueHost/preWriteCheckpoint';
import { ShowcaseSandboxReadonlyError } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
    resolveModel: () => {
      throw new Error('fixture must inject model');
    },
  })),
);

const roots: string[] = [];
const hosts: ClosureDialogueHost[] = [];

afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== path.resolve(tmpdir())) throw new Error('unowned cleanup');
    rmBestEffort(root);
  }
});

const ref = { keyId: 'offline', modelId: 'gemini-2.5-pro' };
function okReply(text: string): TextGenerationResponse {
  return {
    model: ref.modelId,
    text,
    finishReason: 'stop',
    usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
  };
}

describe('Composer Step 1 backend: thinking fixes, 2-tier permissions & pre-write checkpoint', () => {
  it('clears sticky thinkingLevel when switching back to auto and flows thinkingOverride (including custom) to gateway', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'composer-thinking-'));
    roots.push(root);
    saveProject(root, createEmptyProjectDocument('Thinking fixture'));
    const calls: GatewayDispatchCall[] = [];
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        calls.push(call);
        return okReply(`reply-${calls.length}`);
      },
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      resolveExternalModel: finiteHttpModelResolver([ref]),
    });
    hosts.push(host);

    const abort = new AbortController().signal;
    const exec = async () => ({ output: 'unused' });

    // Turn 1: explicit 'high' thinkingLevel
    const r1 = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'think-s1',
        requestId: 'req-1',
        userContent: 'turn 1',
        permissionMode: 'discussion',
        modelRef: ref,
        thinkingLevel: 'high',
        tools: [],
        abort,
        onEvent: () => undefined,
      },
      exec,
    );
    expect(r1.status).toBe('completed');
    expect(calls[0].payload.request.thinking).toEqual({ level: 'high' });

    // Turn 2: switch to 'auto' -> MUST clear persisted 'high' (thinking omitted, NOT sticky 'high'!)
    const r2 = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'think-s1',
        requestId: 'req-2',
        userContent: 'turn 2',
        permissionMode: 'discussion',
        modelRef: ref,
        thinkingLevel: 'auto',
        tools: [],
        abort,
        onEvent: () => undefined,
      },
      exec,
    );
    expect(r2.status).toBe('completed');
    expect(calls[1].payload.request.thinking).toBeUndefined();

    // Turn 3: thinkingOverride with custom budget flows via assignment-isolated providerGeneration.thinking
    const r3 = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'think-s1',
        requestId: 'req-3',
        userContent: 'turn 3',
        permissionMode: 'discussion',
        modelRef: ref,
        thinkingOverride: { level: 'custom', custom: 4096 },
        tools: [],
        abort,
        onEvent: () => undefined,
      },
      exec,
    );
    expect(r3.status).toBe('completed');
    expect(calls[2].payload.request.thinking).toEqual({ level: 'custom', custom: '4096' });

    // Turn 4: thinkingOverride 'auto' clears thinking again
    const r4 = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'think-s1',
        requestId: 'req-4',
        userContent: 'turn 4',
        permissionMode: 'discussion',
        modelRef: ref,
        thinkingOverride: { level: 'auto' },
        tools: [],
        abort,
        onEvent: () => undefined,
      },
      exec,
    );
    expect(r4.status).toBe('completed');
    expect(calls[3].payload.request.thinking).toBeUndefined();
  });

  it('resolveEffectiveTurnThinking normalizes override variants cleanly', () => {
    expect(resolveEffectiveTurnThinking({ thinkingLevel: 'auto' })).toEqual({
      thinkingLevelForAgent: 'off',
      effectiveGeneration: undefined,
    });
    expect(resolveEffectiveTurnThinking({ thinkingOverride: { level: 'minimal' } })).toEqual({
      thinkingLevelForAgent: 'off',
      effectiveGeneration: { thinking: { level: 'low' } },
    });
    expect(
      resolveEffectiveTurnThinking({
        thinkingOverride: { level: 'auto' },
        generation: { temperature: 0.7, thinking: { level: 'max' } },
      }),
    ).toEqual({
      thinkingLevelForAgent: 'off',
      effectiveGeneration: { temperature: 0.7 },
    });
  });

  it('supports direct workbench:set-mode persistent execution <-> discussion brake, keeps execution across turns, and blocks 00000 sandbox', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'composer-perm-'));
    roots.push(root);
    saveProject(root, createEmptyProjectDocument('Perm fixture'));
    const gateway = createGatewayModels({ gatewayDispatch: async () => okReply('done') });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      resolveExternalModel: finiteHttpModelResolver([ref]),
    });
    hosts.push(host);

    // Direct switch to persistent execution without pending question or 5-key scope card
    const execAuth = await host.ports.setNativeWorkbenchMode!({
      projectPath: root,
      sessionId: 'perm-s1',
      state: 'execution',
    });
    expect(execAuth.state).toBe('execution');
    expect(execAuth.grant?.scope.termination.kind).toBe('manual');

    // Run a full turn -> turn end MUST NOT auto-revoke persistent execution back to discussion
    const turn = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'perm-s1',
        requestId: 'perm-req-1',
        userContent: 'edit',
        permissionMode: 'execution',
        modelRef: ref,
        tools: [],
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => ({ output: 'ok' }),
    );
    expect(turn.status).toBe('completed');
    const afterTurn = await host.ports.readNativeWorkbench!({
      projectPath: root,
      sessionId: 'perm-s1',
    });
    expect(afterTurn?.state).toBe('execution');

    // Effect check passes for arbitrary write targets under persistent manual execution
    await expect(
      host.ports.assertNativeWorkbenchEffect!({
        projectPath: root,
        sessionId: 'perm-s1',
        originalRequestId: 'perm-req-1',
        effect: {
          taskId: 'perm-req-1',
          toolId: 'chapter_write',
          targets: [{ domain: 'chapter', id: 'ch-1' }],
        },
      }),
    ).resolves.toBeUndefined();

    // Human flips brake to discussion -> immediately revokes write authority
    const discAuth = await host.ports.setNativeWorkbenchMode!({
      projectPath: root,
      sessionId: 'perm-s1',
      state: 'discussion',
    });
    expect(discAuth.state).toBe('discussion');
    await expect(
      host.ports.assertNativeWorkbenchEffect!({
        projectPath: root,
        sessionId: 'perm-s1',
        originalRequestId: 'perm-req-1',
        effect: {
          taskId: 'perm-req-1',
          toolId: 'chapter_write',
          targets: [{ domain: 'chapter', id: 'ch-1' }],
        },
      }),
    ).rejects.toThrow('workbench-discussion');

    // Non-sandbox workflow runtime defaults new sessions to execution; 00000 sandbox forces discussion
    const runtime = createWorkflowRuntime({ nativeDialogue: host.ports });
    const normalSession = runtime.createSession({ agentName: 'writer', projectPath: root });
    expect(normalSession.permissionMode).toBe('execution');
    const sandboxParent = mkdtempSync(path.join(tmpdir(), 'composer-sandbox-'));
    roots.push(sandboxParent);
    const sandboxDir = path.join(sandboxParent, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(sandboxDir, { recursive: true });
    saveProject(sandboxDir, createEmptyProjectDocument('Sandbox fixture'));
    const sandboxSession = runtime.createSession({ agentName: 'writer', projectPath: sandboxDir });
    expect(sandboxSession.permissionMode).toBe('discussion');
    expect(runtime.setSessionPermissionMode(sandboxSession.id, 'execution')).toBe(false);

    // Sandbox host unconditionally refuses switching to execution
    const sandboxHost = await openClosureDialogueHost({
      projectPath: sandboxDir,
      gateway,
      resolveExternalModel: finiteHttpModelResolver([ref]),
    });
    hosts.push(sandboxHost);
    await expect(
      sandboxHost.ports.setNativeWorkbenchMode!({
        projectPath: sandboxDir,
        sessionId: 'sb-s1',
        state: 'execution',
      }),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);
  });

  it('preWriteCheckpoint classifies readonly/meta tools and blocks historical readonly escalation', async () => {
    for (const readonlyTool of [
      'recall_story',
      'inspect_world',
      'ask_author',
      'discover_tools',
      'query_app_help',
      'git_status',
      'workbench_read',
    ]) {
      expect(isLikelyReadonlyToolName(readonlyTool)).toBe(true);
    }
    // Fail-Closed (b64cd49): meta/skill/dispatch/phantom/write tools are not in STRICT_READONLY_TOOL_NAMES.
    for (const nonStrictTool of [
      'present_result',
      'load_skill',
      'skill',
      'skill_resource',
      'workbench_plan_discussion',
      'dispatch_researcher',
      'dispatch_council_member',
      'run_critic',
      'chapter_write',
      'write_file',
    ]) {
      expect(isLikelyReadonlyToolName(nonStrictTool)).toBe(false);
    }

    const root = mkdtempSync(path.join(tmpdir(), 'composer-prewrite-'));
    roots.push(root);
    saveProject(root, createEmptyProjectDocument('Readonly guard fixture'));
    writeFileSync(path.join(root, 'note.txt'), 'hi');
    const executed: string[] = [];
    const wrapped = wrapPreWriteBackupExecutor({
      projectPath: root,
      permissionMode: 'execution',
      executeTool: async (call) => {
        executed.push(call.toolName);
        return { output: 'ok' };
      },
    });
    await wrapped({
      callId: 'c0',
      toolName: 'ask_author',
      args: {},
      sourceMessageId: 'msg-1',
      callIndex: 0,
    });
    await wrapped({
      callId: 'c1',
      toolName: 'read_chapters',
      args: {},
      sourceMessageId: 'msg-1',
      callIndex: 1,
    });
    await wrapped({
      callId: 'c2',
      toolName: 'chapter_write',
      args: {},
      sourceMessageId: 'msg-1',
      callIndex: 2,
    });
    expect(executed).toEqual(['ask_author', 'read_chapters', 'chapter_write']);

    // P2-4: historical readonly session cannot be escalated via workflow or native workbenchHost
    const gateway = createGatewayModels({ gatewayDispatch: async () => okReply('done') });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      resolveExternalModel: finiteHttpModelResolver([ref]),
    });
    hosts.push(host);
    const runtime = createWorkflowRuntime({ nativeDialogue: host.ports });
    const roSession = runtime.createSession({
      agentName: 'writer',
      projectPath: root,
      mode: 'readonly',
    });
    expect(roSession.capabilityMode).toBe('readonly');
    expect(runtime.setSessionPermissionMode(roSession.id, 'execution')).toBe(false);

    // Native conversation recorded with readonly permission cannot be escalated by setNativeWorkbenchMode
    const roTurn = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'ro-native-s1',
        requestId: 'ro-req-1',
        userContent: 'inspect only',
        permissionMode: 'readonly',
        modelRef: ref,
        tools: [],
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => ({ output: 'ok' }),
    );
    expect(roTurn.status).toBe('completed');
    await expect(
      host.ports.setNativeWorkbenchMode!({
        projectPath: root,
        sessionId: 'ro-native-s1',
        state: 'execution',
      }),
    ).rejects.toThrow('workbench-readonly-session-cannot-escalate');
  });
});
