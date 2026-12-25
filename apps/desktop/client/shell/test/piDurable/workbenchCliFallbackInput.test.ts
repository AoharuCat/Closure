// Actual native SQLite scheduler; SDK/provider/process/auth are fully mocked.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { ProtocolHttpError } from '@closure/model-protocols';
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
      throw new Error('unexpected image access');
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
      throw new Error('inject exact fixture selection');
    },
  })),
);
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
const hosts: ClosureDialogueHost[] = [],
  unregister: Array<() => void> = [],
  cleanup: Array<() => void> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0)) done();
  while (hosts.length) await hosts.pop()!.close();
  while (unregister.length) unregister.pop()!();
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
it.each([
  'natural-final',
  'parallel-tools',
  'consecutive-input',
  'selected-source-changed',
  'selected-capabilities-changed',
] as const)(
  'retains the actual selected fallback at the %s input boundary',
  async (kind) => {
    const root = mkdtempSync(path.join(tmpdir(), 'workbench-fallback-'));
    saveProject(root, createEmptyProjectDocument('Owned fallback fixture'));
    const waiting = deferred(),
      release = deferred(),
      waitingSecond = deferred(),
      releaseSecond = deferred(),
      abort = new AbortController();
    cleanup.push(() => {
      release.resolve();
      releaseSecond.resolve();
      abort.abort();
    });
    const calls: CliTurnInput[] = [],
      closed: boolean[] = [],
      events: string[] = [];
    let primaryCalls = 0,
      toolCount = 0;
    const caps: CliProviderAdapter['capabilities'] = {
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
    const primary: CliProviderAdapter = {
      protocol: 'antigravity-cli',
      capabilities: caps,
      discover: async () => ({
        protocol: 'antigravity-cli',
        status: 'ready',
        checkedAt: 0,
        models: [],
      }),
      runTurn: async () => {
        throw new Error('prepared only');
      },
      prepareTurn: async () => ({
        qualification: caps,
        assertCurrent: async (signal) => {
          signal.throwIfAborted();
        },
        close: async () => undefined,
        run: async () => {
          primaryCalls++;
          throw new ProtocolHttpError('controlled eligible primary failure', 503, 'fixture');
        },
      }),
    };
    const selected: CliProviderAdapter = {
      protocol: 'claude-code-cli',
      capabilities: caps,
      discover: async () => ({
        protocol: 'claude-code-cli',
        status: 'ready',
        checkedAt: 0,
        models: [],
      }),
      runTurn: async () => {
        throw new Error('prepared only');
      },
      prepareTurn: async () => {
        let used = false;
        const lease = closed.push(false) - 1;
        return {
          qualification:
            calls.length && kind === 'selected-capabilities-changed'
              ? { ...caps, vision: true }
              : caps,
          assertCurrent: async (signal) => {
            signal.throwIfAborted();
            if (closed[lease]) throw new Error('closed source');
          },
          close: async () => {
            closed[lease] = true;
          },
          run: async (input, callbacks) => {
            if (used || closed[lease]) throw new Error('physical source reused');
            used = true;
            calls.push(input);
            callbacks.onVisibleRound(`selected-${calls.length}`);
            callbacks.onUsage({ totalTokens: 3 }, `usage-${calls.length}`);
            if (calls.length === 1) {
              waiting.resolve();
              if (kind === 'parallel-tools') {
                await callbacks.onAssistant({
                  id: 'pair',
                  text: 'Read both notes.',
                  boundary: 'tool-boundary',
                  toolCalls: [
                    { id: 'a', name: 'read_note', arguments: {} },
                    { id: 'b', name: 'read_note', arguments: {} },
                  ],
                });
                throw new Error('retired carrier cannot receive replies');
              }
              await release.promise;
              return { text: 'Selected answer.', usage: { totalTokens: 3 }, usageComplete: true };
            }
            expect(input.protocol).toBe('claude-code-cli');
            expect(input.keyId).toBe('selected');
            expect(input.modelId).toBe('selected-model');
            expect(
              input.messages.filter(
                (message) =>
                  message.role === 'user' && message.content === 'Revise the selected answer.',
              ),
            ).toHaveLength(1);
            if (kind === 'parallel-tools') {
              expect(toolCount).toBe(2);
              expect(input.messages.filter((message) => message.role === 'tool')).toHaveLength(2);
            }
            if (kind === 'consecutive-input' && calls.length === 2) {
              waitingSecond.resolve();
              await releaseSecond.promise;
            }
            if (calls.length === 3)
              expect(
                input.messages.filter(
                  (message) =>
                    message.role === 'user' && message.content === 'Keep the exact selected model.',
                ),
              ).toHaveLength(1);
            return {
              text: 'Selected response to author input.',
              usage: { totalTokens: 3 },
              usageComplete: true,
            };
          },
        };
      },
      cancel: async (_id, reason) => {
        events.push(reason);
      },
    };
    unregister.push(registerCliProviderAdapter(primary), registerCliProviderAdapter(selected));
    let executable = 'selected-fixture-no-process';
    const resolve = (ref: { keyId: string; modelId: string }): ResolvedModel =>
      ({
        ...ref,
        protocol: ref.keyId === 'primary' ? 'antigravity-cli' : 'claude-code-cli',
        cliExecutable: ref.keyId === 'primary' ? 'primary-fixture-no-process' : executable,
      }) as ResolvedModel;
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway: createGatewayModels({
        gatewayDispatch: async () => {
          throw new Error('unexpected HTTP');
        },
      }),
      qualifyExternalTurn: () => undefined,
      resolveExternalTurnMode: () => 'closure-tools',
      resolveExternalModel: resolve,
    });
    hosts.push(host);
    const run = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 's',
        requestId: 'actual-author-turn',
        userContent: 'Read the notes.',
        permissionMode: 'discussion',
        modelRef: { keyId: 'primary', modelId: 'primary-model' },
        fallbacks: [{ ref: { keyId: 'selected', modelId: 'selected-model' } }],
        maxRounds: 8,
        tools: [
          {
            id: 'read_note',
            description: 'Read fixture note',
            parametersJson: { type: 'object', properties: {} },
          },
        ],
        abort: abort.signal,
        onEvent: (event) => {
          events.push(JSON.stringify(event));
        },
      },
      async () => {
        toolCount++;
        events.push(`tool:${toolCount}`);
        await release.promise;
        return { output: 'Exact readonly note.' };
      },
    );
    void run.catch(() => undefined);
    await waiting.promise;
    if (kind === 'parallel-tools') await vi.waitFor(() => expect(toolCount).toBe(2));
    const target = await host.ports.readNativeWorkbenchTarget!({
      projectPath: root,
      sessionId: 's',
    });
    expect(target).toBeDefined();
    const input: WorkbenchMessageInput = {
      id: 'fallback-supplement',
      target: target!,
      text: 'Revise the selected answer.',
    };
    expect(
      await Promise.race([
        host.ports.sendNativeWorkbenchMessage!(input),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => {
            abort.abort();
            reject(
              new Error(
                JSON.stringify({
                  reason: 'intake timeout',
                  toolCount,
                  calls: calls.length,
                  events,
                }),
              ),
            );
          }, 8_000);
          cleanup.push(() => clearTimeout(timer));
        }),
      ]),
    ).toMatchObject({ state: 'queued' });
    if (kind === 'selected-source-changed') executable = 'selected-fixture-changed';
    release.resolve();
    if (kind === 'consecutive-input') {
      await waitingSecond.promise;
      const nextTarget = await host.ports.readNativeWorkbenchTarget!({
        projectPath: root,
        sessionId: 's',
      });
      expect(nextTarget?.attemptId).not.toBe(target!.attemptId);
      await host.ports.sendNativeWorkbenchMessage!({
        id: 'second-supplement',
        target: nextTarget!,
        text: 'Keep the exact selected model.',
      });
      releaseSecond.resolve();
    }
    const result = await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => {
          abort.abort();
          reject(
            new Error(
              JSON.stringify({
                reason: 'fixture boundary timeout',
                toolCount,
                calls: calls.length,
                events,
              }),
            ),
          );
        }, 12_000);
        cleanup.push(() => clearTimeout(timer));
      }),
    ]);
    if (kind.endsWith('changed')) {
      expect(result.status).not.toBe('completed');
      expect(calls).toHaveLength(1);
      expect(await host.ports.readNativeWorkbenchMessage!(input)).toMatchObject({
        state: 'recovery',
      });
    } else {
      if (result.status !== 'completed')
        throw new Error(JSON.stringify({ result, calls: calls.length, events }));
      expect(calls).toHaveLength(kind === 'consecutive-input' ? 3 : 2);
      expect(calls[1].sessionId).not.toBe(calls[0].sessionId);
      expect(calls[1].nativeReference?.originalRequestId).toBe('actual-author-turn');
      expect(await host.ports.readNativeWorkbenchMessage!(input)).toMatchObject({
        state: 'responded',
      });
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const rows = db
          .prepare(
            "SELECT attempt_id,task_id,status,outcome_json FROM closure_pi_attempts WHERE phase='generation' ORDER BY admitted_at_ms,attempt_id",
          )
          .all() as { attempt_id: string; task_id: string; status: string; outcome_json: string }[];
        expect(rows).toHaveLength(kind === 'consecutive-input' ? 4 : 3);
        const facts = rows.map((row) => JSON.parse(row.outcome_json));
        expect(facts[0].cliFallbackRetired).toBeDefined();
        expect(rows[0].status).toBe('unknown');
        expect(facts[2].cliInvocation.target).toEqual({
          ...facts[1].cliInvocation.target,
          previousAttemptId: rows[1].attempt_id,
        });
        expect(
          facts[2].workbenchInputOrigin.inputs.some(
            (item: { supplement: boolean }) => item.supplement,
          ),
        ).toBe(true);
        expect(rows[2].task_id).not.toBe(rows[1].task_id);
        if (kind === 'consecutive-input') {
          expect(facts[3].cliInvocation.target).toEqual({
            ...facts[2].cliInvocation.target,
            previousAttemptId: rows[2].attempt_id,
          });
          expect(facts[3].workbenchInputOrigin.originalRequestId).toBe('actual-author-turn');
        }
      } finally {
        db.close();
      }
    }
    expect(primaryCalls).toBe(1);
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    expect(closed.every(Boolean)).toBe(true);
  },
  30_000,
);
