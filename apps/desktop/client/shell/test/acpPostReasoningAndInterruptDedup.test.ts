import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { methods } from '@agentclientprotocol/sdk';
import {
  WORKSPACE_DIRECTORY_NAME,
  type CliProviderAdapter,
  type CliTurnCallbacks,
  type PiNativeTurnInput,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  AntigravityAcpStreamIdleTimeoutError,
  createAntigravityAcpTurn,
  DEFAULT_ACP_POST_REASONING_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_PRE_TEXT_IDLE_TIMEOUT_MS,
  MAX_ACP_POST_REASONING_IDLE_TIMEOUT_MS,
  resolvePostReasoningIdleTimeoutMs,
  type AcpStreamIdleTimeoutEvent,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { acpAgent, acpInput, acpMemoryWire, deferred } from './antigravityAcpFixture';

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: async (): Promise<never> => {
    throw new Error('unexpected HTTP dispatch');
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error('unexpected HTTP dispatch');
  },
  resolveModel: () => ({
    keyId: 'dedup-key',
    modelId: 'dedup-model',
    protocol: 'antigravity-cli',
    capability: 'text',
  }),
  resolveSummaryModel: () => ({
    keyId: 'dedup-key',
    modelId: 'dedup-model',
    protocol: 'antigravity-cli',
    capability: 'text',
  }),
}));

const openedHosts: ClosureDialogueHost[] = [];
const registrations: (() => void)[] = [];
const tempDirs: string[] = [];
const allowedPaths: string[] = [];

const modelConfigDir = mkdtempSync(join(tmpdir(), 'acp-dedup-modelcfg-'));
tempDirs.push(modelConfigDir);
_setModelConfigDirForTest(modelConfigDir);

afterEach(async () => {
  delete process.env.CLOSURE_ACP_POST_REASONING_IDLE_TIMEOUT_MS;
  while (openedHosts.length) {
    try {
      await openedHosts.pop()!.close();
    } catch {}
  }
  while (registrations.length) registrations.pop()!();
  while (allowedPaths.length) revokePath(allowedPaths.pop()!);
});

afterAll(() => {
  _setModelConfigDirForTest(null);
  while (tempDirs.length) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {}
  }
});

function makeTurnCallbacks(overrides: Partial<CliTurnCallbacks> = {}): CliTurnCallbacks {
  return {
    onDelta: vi.fn(),
    onUsage: vi.fn(),
    onVisibleRound: vi.fn(),
    onAssistant: vi.fn<CliTurnCallbacks['onAssistant']>(async (batch) =>
      batch.toolCalls.map((c) => ({ id: c.id, output: 'ok', isError: false })),
    ),
    ...overrides,
  };
}

describe('ACP post-reasoning idle watchdog & PiDurable onInterrupt deduplication', () => {
  describe('1. pre-text vs post-reasoning-pre-text idle watchdog', () => {
    it('resolves DEFAULT_ACP_POST_REASONING_IDLE_TIMEOUT_MS = 360s, supports env override, and clamps safely', () => {
      expect(DEFAULT_ACP_PRE_TEXT_IDLE_TIMEOUT_MS).toBe(180_000);
      expect(DEFAULT_ACP_POST_REASONING_IDLE_TIMEOUT_MS).toBe(360_000);

      expect(resolvePostReasoningIdleTimeoutMs(undefined, 180_000)).toBe(360_000);

      process.env.CLOSURE_ACP_POST_REASONING_IDLE_TIMEOUT_MS = '480000';
      expect(resolvePostReasoningIdleTimeoutMs(undefined, 180_000)).toBe(480_000);

      // Lower bound never drops below preTextIdleTimeoutMs
      process.env.CLOSURE_ACP_POST_REASONING_IDLE_TIMEOUT_MS = '30000';
      expect(resolvePostReasoningIdleTimeoutMs(undefined, 180_000)).toBe(180_000);

      // Upper bound clamps runaway env values
      process.env.CLOSURE_ACP_POST_REASONING_IDLE_TIMEOUT_MS = '999999999';
      expect(resolvePostReasoningIdleTimeoutMs(undefined, 180_000)).toBe(
        MAX_ACP_POST_REASONING_IDLE_TIMEOUT_MS,
      );

      // Explicit preText timeout above default still enforces lower bound
      delete process.env.CLOSURE_ACP_POST_REASONING_IDLE_TIMEOUT_MS;
      expect(resolvePostReasoningIdleTimeoutMs(undefined, 500_000)).toBe(500_000);
    });

    it('keeps !hadReasoning opening stalls on fast pre-text watchdog', async () => {
      const hungPrompt = deferred<{ stopReason: 'end_turn' }>();
      const app = acpAgent(async () => hungPrompt.promise);
      const wire = acpMemoryWire(app);
      const events: AcpStreamIdleTimeoutEvent[] = [];
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(),
        callbacks: makeTurnCallbacks(),
        assertCurrent: async () => {},
        preTextIdleTimeoutMs: 70,
        postReasoningIdleTimeoutMs: 320,
        postTextIdleTimeoutMs: 60,
        onStreamIdleTimeout: (event) => events.push(event),
      });

      const startedAt = Date.now();
      try {
        await expect(turn.run()).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof AntigravityAcpStreamIdleTimeoutError &&
            err.phase === 'pre-text' &&
            err.timeoutMs === 70 &&
            err.retryable === true,
        );
        expect(Date.now() - startedAt).toBeLessThan(260);
        expect(events).toEqual([
          expect.objectContaining({
            phase: 'pre-text',
            timeoutMs: 70,
            hadText: false,
            hadReasoning: false,
            hadToolCall: false,
          }),
        ]);
      } finally {
        hungPrompt.resolve({ stopReason: 'end_turn' });
        turn.close();
        wire.connection.close();
      }
    });

    it('uses postReasoningIdleTimeoutMs after reasoning so large tool-arg silence past preTextIdleTimeoutMs is not killed', async () => {
      const app = acpAgent(async ({ client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: 'synthetic-session',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Planning three large parallel tool calls...' },
          },
        });
        // Silent gap exceeds preTextIdleTimeoutMs (70ms) but stays within postReasoningIdleTimeoutMs (320ms)
        await new Promise((r) => setTimeout(r, 150));
        await client.notify(methods.client.session.update, {
          sessionId: 'synthetic-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Completed after long tool-argument synthesis.' },
          },
        });
        return { stopReason: 'end_turn' as const };
      });
      const wire = acpMemoryWire(app);
      const events: AcpStreamIdleTimeoutEvent[] = [];
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(),
        callbacks: makeTurnCallbacks(),
        assertCurrent: async () => {},
        preTextIdleTimeoutMs: 70,
        postReasoningIdleTimeoutMs: 320,
        postTextIdleTimeoutMs: 60,
        onStreamIdleTimeout: (event) => events.push(event),
      });

      try {
        const result = await turn.run();
        expect(result.text).toBe('Completed after long tool-argument synthesis.');
        expect(events).toHaveLength(0);
      } finally {
        turn.close();
        wire.connection.close();
      }
    });

    it('triggers post-reasoning-pre-text timeout at postReasoningIdleTimeoutMs and preserves Fail-Closed retryable=false after tool call', async () => {
      const hungPrompt = deferred<{ stopReason: 'end_turn' }>();
      const app = acpAgent(async ({ client }) => {
        const toolRes = await turn.nativeDispatch('c1', 'read_note', { id: 'n1' });
        expect(toolRes.ok).toBe(true);
        await client.notify(methods.client.session.update, {
          sessionId: 'synthetic-session',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Reasoning after tool call before stall...' },
          },
        });
        return hungPrompt.promise;
      });
      const wire = acpMemoryWire(app);
      const events: AcpStreamIdleTimeoutEvent[] = [];
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput({
          mode: 'closure-tools',
          tools: [
            {
              id: 'read_note',
              description: 'read note',
              parametersJson: { type: 'object', properties: { id: { type: 'string' } } },
            },
          ],
        }),
        callbacks: makeTurnCallbacks(),
        assertCurrent: async () => {},
        preTextIdleTimeoutMs: 60,
        postReasoningIdleTimeoutMs: 190,
        postTextIdleTimeoutMs: 50,
        onStreamIdleTimeout: (event) => events.push(event),
      });

      const startedAt = Date.now();
      try {
        await expect(
          turn.run([
            { type: 'http', name: 'novel-writing', url: 'http://127.0.0.1:1/mcp', headers: [] },
          ]),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof AntigravityAcpStreamIdleTimeoutError &&
            err.phase === 'post-reasoning-pre-text' &&
            err.timeoutMs === 190 &&
            err.hadToolCall === true &&
            err.retryable === false,
        );
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(160);
        expect(events).toEqual([
          expect.objectContaining({
            phase: 'post-reasoning-pre-text',
            timeoutMs: 190,
            hadText: false,
            hadReasoning: true,
            hadToolCall: true,
          }),
        ]);
      } finally {
        hungPrompt.resolve({ stopReason: 'end_turn' });
        turn.close();
        wire.connection.close();
      }
    });
  });

  describe('2. PiDurable hostTurnEngine onInterrupt assistant deduplication', () => {
    async function openCliHostFixture(runTurn: CliProviderAdapter['runTurn']): Promise<{
      projectPath: string;
      host: ClosureDialogueHost;
      makeInput: (abort?: AbortSignal) => PiNativeTurnInput;
    }> {
      const projectPath = mkdtempSync(join(tmpdir(), 'acp-interrupt-dedup-'));
      tempDirs.push(projectPath);
      allowPath(projectPath);
      allowedPaths.push(projectPath);

      const adapter: CliProviderAdapter = {
        protocol: 'antigravity-cli',
        capabilities: {
          text: true,
          closureTools: true,
          streaming: true,
          structuredOutput: false,
          vision: false,
          toolIsolation: 'verified',
          dynamicTools: 'live',
          roundLimit: 'provider',
          usage: 'turn',
          exactResume: false,
        },
        discover: async () => ({
          protocol: 'antigravity-cli',
          status: 'ready',
          checkedAt: Date.now(),
          models: [],
        }),
        runTurn,
        cancel: vi.fn(),
      };
      registrations.push(registerCliProviderAdapter(adapter));

      const resolvedModel = {
        protocol: 'antigravity-cli',
        cliExecutable: 'synthetic-agy-cli',
      } as ResolvedModel;
      const gateway = createGatewayModels({
        gatewayDispatch: async () => {
          throw new Error('unexpected HTTP dispatch');
        },
      });
      const host = await openClosureDialogueHost({
        projectPath,
        qualifyExternalTurn: () => undefined,
        resolveExternalTurnMode: () => 'text-only',
        gateway,
        resolveExternalModel: (ref) => ({ ...resolvedModel, ...ref }),
      });
      openedHosts.push(host);

      const makeInput = (abort = new AbortController().signal): PiNativeTurnInput => ({
        projectPath,
        sessionId: 'dedup-session-1',
        requestId: 'turn:dedup-session-1:1',
        userContent: '开始写吧',
        externalMode: 'text-only',
        modelRef: { keyId: 'dedup-key', modelId: 'dedup-model' },
        permissionMode: 'suggest',
        maxRounds: 2,
        tools: [],
        abort,
        onEvent: () => {},
      });

      return { projectPath, host, makeInput };
    }

    function readAssistantEntries(projectPath: string) {
      const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
      const db = openManagedSqliteDatabase(dbPath, { readonly: true });
      try {
        const rows = db
          .prepare(
            "SELECT id, record FROM entries WHERE json_extract(record, '$.kind') = 'pi.assistant' ORDER BY id ASC",
          )
          .all() as Array<{ id: number; record: string }>;
        return rows.map((row) => ({
          id: row.id,
          parsed: JSON.parse(row.record) as {
            kind: string;
            byTaskId?: number;
            data?: {
              externalProjection?: { metadata?: { kind?: string; generationTaskId?: string } };
            };
            model?: Array<{
              api?: string;
              stopReason?: string;
              errorMessage?: string;
              content?: Array<{ type: string; thinking?: string; text?: string }>;
            }>;
          },
        }));
      } finally {
        db.close();
      }
    }

    it('skips duplicate native-cli-partial when pi-durable already persisted pi.assistant for the same byTaskId on stream error', async () => {
      const reasoningBody = '深度思考过程：准备并行更新设定、成长曲线与分集大纲。'.repeat(20);
      const { projectPath, host, makeInput } = await openCliHostFixture(async (_input, cb) => {
        cb.onDelta('reasoning', reasoningBody);
        // Wait past pi-durable's partial persistence interval (100ms) so stream error / partial commits with byTaskId
        await new Promise((r) => setTimeout(r, 160));
        throw new AntigravityAcpStreamIdleTimeoutError(
          'post-reasoning-pre-text',
          360_000,
          0,
          undefined,
          true,
        );
      });

      const result = await host.ports.runNativeTurn(makeInput(), async () => ({ output: 'ok' }));
      expect(result.status).toBe('error');

      // Allow any trailing microtasks to settle
      await new Promise((r) => setTimeout(r, 40));

      const assistants = readAssistantEntries(projectPath);
      expect(assistants).toHaveLength(1);
      const only = assistants[0]!.parsed;
      expect(typeof only.byTaskId).toBe('number');
      expect(only.data?.externalProjection?.metadata?.kind).toBeUndefined();
      const msg = only.model?.[0];
      expect(msg?.content?.some((p) => p.type === 'thinking' && p.thinking === reasoningBody)).toBe(
        true,
      );
      expect(['error', 'aborted']).toContain(msg?.stopReason);
      if (msg?.stopReason === 'error') {
        expect(msg.errorMessage).toContain('cli-acp-stream-idle-timeout:post-reasoning-pre-text');
      }
    });

    it('preserves native-cli-partial fallback write when pi-durable aborts before committing a pi.assistant entry for that task', async () => {
      const abortController = new AbortController();
      const reasoningBody = '早停前的思考过程，必须通过兜底保留。';
      const { projectPath, host, makeInput } = await openCliHostFixture(async (input, cb) => {
        cb.onDelta('reasoning', reasoningBody);
        cb.onDelta('text', '已经写出的半段正文');
        // Abort immediately (well inside pi-durable's 100ms partial persistence throttle)
        abortController.abort(new DOMException('user-stop', 'AbortError'));
        await new Promise((_resolve, reject) => {
          if (input.signal.aborted) return reject(input.signal.reason);
          input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
        });
        return { text: '', usageComplete: false };
      });

      const result = await host.ports.runNativeTurn(
        makeInput(abortController.signal),
        async () => ({ output: 'ok' }),
      );
      expect(result.status).toBe('aborted');

      await new Promise((r) => setTimeout(r, 40));

      const assistants = readAssistantEntries(projectPath);
      expect(assistants).toHaveLength(1);
      const only = assistants[0]!.parsed;
      expect(only.data?.externalProjection?.metadata?.kind).toBe('native-cli-partial');
      const msg = only.model?.[0];
      expect(msg?.content?.some((p) => p.type === 'thinking' && p.thinking === reasoningBody)).toBe(
        true,
      );
      expect(msg?.content?.some((p) => p.type === 'text' && p.text === '已经写出的半段正文')).toBe(
        true,
      );
    });
  });
});
