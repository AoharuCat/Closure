// Audited native-storage integration. Provider/process/auth/SDK execution wholly mocked.
// Only a fresh root below the wrapper's redirected TMP is written; no App entry is imported.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  CliProviderAdapter,
  CliTurnInput,
  ResolvedModel,
  WorkbenchMessageInput,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected native image access');
    },
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('unexpected HTTP');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected HTTP');
    },
    resolveModel: () => {
      throw new Error('fixture must inject selected model');
    },
  })),
);
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { rmBestEffort } from './piDurableFixture';
const cleanups: Array<() => void> = [];
const roots: string[] = [],
  hosts: ClosureDialogueHost[] = [],
  unregister: Array<() => void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  while (hosts.length) await hosts.pop()!.close();
  while (unregister.length) unregister.pop()!();
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== path.resolve(tmpdir()))
      throw new Error('refusing unowned fixture cleanup');
    rmBestEffort(root);
  }
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
it.each(['parallel-tools', 'natural-final', 'continued-tool', 'source-changed'] as const)(
  'delivers one durable supplement after %s through a fresh qualified physical invocation',
  async (boundary) => {
    const root = mkdtempSync(path.join(tmpdir(), 'workbench-cli-'));
    roots.push(root);
    saveProject(root, createEmptyProjectDocument('Owned synthetic native-input fixture'));
    const waiting = deferred(),
      release = deferred();
    const abort = new AbortController();
    cleanups.push(() => {
      release.resolve();
      abort.abort();
    });
    const calls: CliTurnInput[] = [];
    const events: string[] = [];
    const leases: Array<() => boolean> = [];
    let toolCount = 0;
    const capabilities: CliProviderAdapter['capabilities'] = {
      text: true,
      streaming: true,
      closureTools: true,
      structuredOutput: false,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'live',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
    };
    const adapter: CliProviderAdapter = {
      protocol: 'claude-code-cli',
      capabilities,
      discover: async () => ({
        protocol: 'claude-code-cli',
        status: 'ready',
        checkedAt: 0,
        models: [],
      }),
      runTurn: async () => {
        throw new Error('prepared route required');
      },
      prepareTurn: async () => {
        let closed = false,
          used = false;
        leases.push(() => closed);
        return {
          qualification: capabilities,
          assertCurrent: async (signal) => {
            signal.throwIfAborted();
            if (closed) throw new Error('source anchor closed');
          },
          close: async () => {
            closed = true;
          },
          run: async (input, callbacks) => {
            if (used || closed) throw new Error('physical lease reused');
            used = true;
            calls.push(input);
            const index = calls.length;
            events.push(`physical-${index}`);
            callbacks.onVisibleRound(`response-${index}`);
            callbacks.onUsage({ totalTokens: 3 }, `usage-${index}`);
            if (index === 1) {
              waiting.resolve();
              if (boundary === 'parallel-tools') {
                await callbacks.onAssistant({
                  id: 'batch',
                  text: 'Read the current pair.',
                  boundary: 'tool-boundary',
                  toolCalls: [
                    { id: 'a', name: 'read_note', arguments: {} },
                    { id: 'b', name: 'read_note', arguments: {} },
                  ],
                });
                throw new Error('old provider must not receive replies or start a next action');
              }
              await release.promise;
              return {
                text: 'First natural answer.',
                usage: { totalTokens: 3 },
                usageComplete: true,
              };
            }
            expect(
              input.messages.filter(
                (message) =>
                  message.role === 'user' && message.content === 'Only change the final sentence.',
              ),
            ).toHaveLength(1);
            if (boundary === 'parallel-tools') {
              expect(toolCount).toBe(2);
              expect(input.messages.filter((message) => message.role === 'tool')).toHaveLength(2);
              expect(events).toContain('cancel:native-boundary-ended');
            } else
              expect(
                input.messages.some(
                  (message) =>
                    message.role === 'assistant' && message.content === 'First natural answer.',
                ),
              ).toBe(true);
            if (boundary === 'continued-tool') {
              await callbacks.onAssistant({
                id: 'second-batch',
                text: 'Read before applying the supplement.',
                boundary: 'tool-boundary',
                toolCalls: [{ id: 'c', name: 'read_note', arguments: {} }],
              });
            }
            return {
              text: 'Response to the precise supplement.',
              usage: { totalTokens: 3 },
              usageComplete: true,
            };
          },
        };
      },
      cancel: async (_id, reason) => {
        events.push(`cancel:${reason}`);
      },
    };
    unregister.push(registerCliProviderAdapter(adapter));
    let executable = 'owned-fixture-no-execution';
    const model = { protocol: 'claude-code-cli', cliExecutable: executable } as ResolvedModel;
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway: createGatewayModels({
        gatewayDispatch: async () => {
          throw new Error('unexpected HTTP');
        },
      }),
      qualifyExternalTurn: () => undefined,
      resolveExternalTurnMode: () => 'closure-tools',
      resolveExternalModel: (ref) => ({ ...model, ...ref, cliExecutable: executable }),
    });
    hosts.push(host);
    const run = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 's',
        requestId: 'turn:s:author',
        userContent: 'Read the current notes.',
        permissionMode: 'discussion',
        modelRef: { keyId: 'owned', modelId: 'fixture' },
        maxRounds: 5,
        tools: [
          {
            id: 'read_note',
            description: 'Read fixture notes',
            parametersJson: { type: 'object', properties: {} },
          },
        ],
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async () => {
        toolCount++;
        if (toolCount === 2) waiting.resolve();
        await release.promise;
        events.push(`tool-${toolCount}-finished`);
        return { output: 'Exact readonly result.' };
      },
    );
    void run.catch(() => undefined);
    await waiting.promise;
    if (boundary === 'parallel-tools') await vi.waitFor(() => expect(toolCount).toBe(2));
    const target = await host.ports.readNativeWorkbenchTarget!({
      projectPath: root,
      sessionId: 's',
    });
    expect(target).toBeDefined();
    const input: WorkbenchMessageInput = {
      id: 'supplement',
      target: target!,
      text: 'Only change the final sentence.',
    };
    const queued = await host.ports.sendNativeWorkbenchMessage!(input);
    expect(queued.state).toBe('queued');
    expect(calls).toHaveLength(1);
    if (boundary === 'source-changed') executable = 'owned-fixture-changed';
    release.resolve();
    const outcome = await run;
    if (boundary === 'source-changed') {
      expect(outcome.status).not.toBe('completed');
      expect(calls).toHaveLength(1);
      const recovery = await host.ports.readNativeWorkbenchMessage!(input);
      expect(recovery).toMatchObject({ state: 'recovery' });
      expect(recovery.intakeEntryId).toBeDefined();
      const retained = JSON.parse(
        await host.ports.readNativeWorkbenchDiscussion!({
          projectPath: root,
          sessionId: 's',
          ref: { conversationId: input.target.conversationId, entryId: recovery.intakeEntryId! },
        }),
      );
      expect(retained.data.input).toEqual(input);
      await host.ports.sendNativeWorkbenchMessage!(input);
      expect(calls).toHaveLength(1);
      await host.close();
      hosts.splice(hosts.indexOf(host), 1);
      expect(leases.every((closed) => closed())).toBe(true);
      return;
    }
    if (outcome.status !== 'completed')
      throw new Error(JSON.stringify({ outcome, events, physicalCalls: calls.length }));
    expect(outcome).toMatchObject({ status: 'completed' });
    expect(calls).toHaveLength(2);
    expect(calls[0].sessionId).not.toBe(calls[1].sessionId);
    const receipt = await host.ports.readNativeWorkbenchMessage!(input);
    expect(receipt).toMatchObject({ state: 'responded' });
    await host.ports.sendNativeWorkbenchMessage!(input);
    expect(calls).toHaveLength(2);
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const rows = db
        .prepare(
          "SELECT task_id,outcome_json,status FROM closure_pi_attempts WHERE phase='generation'",
        )
        .all() as { task_id: string; outcome_json: string; status: string }[];
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.task_id)).size).toBe(2);
      expect(
        rows.every(
          (row) => JSON.parse(row.outcome_json).cliInvocation.originalRequestId === 'turn:s:author',
        ),
      ).toBe(true);
      if (boundary === 'parallel-tools') expect(rows[0].status).toBe('unknown');
    } finally {
      db.close();
    }
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    expect(leases.every((closed) => closed())).toBe(true);
  },
  30_000,
);
