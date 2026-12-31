import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultAgyPoolDeps,
  installAgyBridgeCore,
  uninstallAgyBridgeCoreForTest,
  renderAgentMarkdown,
  CLOSURE_BRIDGE_AGENT,
} from '@closure/model-protocols';
import type {
  CliAssistantBatch,
  CliTurnInput,
  GenerationUsage,
  PiNativeToolCall,
  PiNativeToolSpec,
  PiNativeTurnEvent,
  ResolvedModel,
} from '@closure/shared-contracts';
import { spawnRealCli } from '../../../../../packages/model-protocols/src/antigravityCli/driver';
import {
  createAgyBridgeRegistry,
  prepareBridgeHome,
  type AgyBridgeRegistry,
} from '../main/ipc/agyBridge';
import { createAntigravityCliAdapter } from '../main/runtime/cliBridge/antigravityAdapter';

const nativeLogger = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => nativeLogger }));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: vi.fn(() => {
    throw new Error('legacy tool executor must not run');
  }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('unexpected HTTP dispatch');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected HTTP dispatch');
  },
  resolveModel: () => {
    throw new Error('native fixture injects resolution');
  },
}));

const executable = process.env.CLOSURE_AGY_BIN || 'C:/Users/testuser/AppData/Local/agy/bin/agy.exe';
const mcpServerPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../resources/agy-bridge/mcpServer.mjs',
);
const tool = (id: string): PiNativeToolSpec => ({
  id,
  description: `Owned fixture ${id}`,
  parametersJson: {
    type: 'object',
    properties: { marker: { type: 'string' } },
    required: ['marker'],
  },
});
const tools = [tool('qualification_echo'), tool('present_result')];
const info = { toolSummary: 'Closure fixture', toolAction: 'Checking owned bridge' };
const call = (name: string, args: Record<string, unknown>) => ({
  functionCall: { name, args: { ...args, ...info } },
});
const mcpCall = (id: string, marker: string) =>
  call('call_mcp_tool', { ServerName: 'novel-writing', ToolName: id, Arguments: { marker } });
type Wire = {
  url: string;
  body: { systemInstruction?: unknown; contents?: Array<{ parts?: unknown[] }>; tools?: unknown };
};
let root: string, registry: AgyBridgeRegistry, server: http.Server;
let wire: Wire[], responses: unknown[][], children: Array<ReturnType<typeof spawnRealCli>>;
let hold: (() => void) | undefined;
let routingFailure: Error | undefined;
let responseScript: ((body: Wire['body'], mainIndex: number) => unknown[] | undefined) | undefined;
let responseFailure: string | undefined;
let transformProtocolLine: ((line: string) => string | undefined) | undefined;
let mainIndex: number;
const imageBytes =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
// A valid ancillary PNG text chunk makes the history witness byte-distinct.
const historyImageBytes = (() => {
  const png = Buffer.from(imageBytes, 'base64'),
    type = Buffer.from('tEXt'),
    data = Buffer.from('History\0owned-witness');
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([type, data])) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const size = Buffer.alloc(4),
    checksum = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([
    png.subarray(0, -12),
    size,
    type,
    data,
    checksum,
    png.subarray(-12),
  ]).toString('base64');
})();
function inputImageCall(body: Wire['body']) {
  const text = (body.contents ?? [])
    .flatMap((content) => content.parts ?? [])
    .map((part) => (part as { text?: string }).text ?? '')
    .join('\n');
  const match = /with token ([0-9a-f-]+) and imageIds (\[[^\n]+\])/.exec(text);
  if (!match) throw new Error('Image transport prompt is missing its closed index');
  return call('call_mcp_tool', {
    ServerName: 'novel-writing',
    ToolName: 'closure_input_images',
    Arguments: { token: match[1], imageIds: JSON.parse(match[2]) },
  });
}

function input(overrides: Partial<CliTurnInput> = {}): CliTurnInput {
  return {
    protocol: 'antigravity-cli',
    executable,
    configRef: path.join(root, 'selected-auth-fixture/.gemini'),
    keyId: 'fixture',
    modelId: 'gemini-3.8-flash-low',
    projectPath: root,
    sessionId: 'fixture-session',
    requestId: 'fixture-request',
    mode: 'text-only',
    system: 'Current trusted instructions.',
    nativeReference: {
      conversationId: 'native-fixture',
      originalRequestId: 'original-fixture',
      taskId: 'task-fixture',
      attemptId: 'attempt-fixture',
      entryId: 'exact-cutoff',
    },
    messages: [{ role: 'user', content: 'CURRENT_REQUEST' }],
    tools: [],
    signal: new AbortController().signal,
    maxRounds: 10,
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 45_000,
      maxVisibleRounds: 10,
      reservationTokens: 5000,
    },
    ...overrides,
  };
}

beforeEach(async () => {
  if (routingFailure) throw routingFailure;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-native-fixture-'));
  const realHome = path.join(root, 'selected-auth-fixture');
  await fs.mkdir(path.join(realHome, '.gemini/antigravity-cli'), { recursive: true });
  await fs.writeFile(
    path.join(realHome, '.gemini/antigravity-cli/settings.json'),
    JSON.stringify({ modelProvider: 'gemini' }),
  );
  await fs.writeFile(path.join(realHome, '.gemini/PRIVATE_SESSION_CANARY'), 'DO_NOT_IMPORT');
  wire = [];
  responses = [];
  children = [];
  hold = undefined;
  responseScript = undefined;
  mainIndex = 0;
  responseFailure = undefined;
  transformProtocolLine = undefined;
  vi.clearAllMocks();
  server = http.createServer(async (request, response) => {
    if (
      request.method !== 'POST' ||
      !request.url?.includes('/models/') ||
      !/:(?:streamGenerateContent|generateContent)(?:\?|$)/.test(request.url)
    ) {
      routingFailure = new Error('Unexpected loopback route; installed CLI suite stopped');
      children.forEach((child) => {
        if (!child.hasExited()) child.kill();
      });
      response.writeHead(400);
      response.end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk.toString();
    const parsed = JSON.parse(body);
    wire.push({ url: request.url!, body: parsed });
    const title = JSON.stringify(parsed.systemInstruction).includes('conversation title generator');
    if (!title && responseFailure) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: { code: 400, status: 'INVALID_ARGUMENT', message: responseFailure },
        }),
      );
      return;
    }
    const parts = title
      ? [{ text: 'Owned fixture' }]
      : (responseScript?.(parsed, mainIndex++) ?? responses.shift() ?? [{ text: 'AGY_NATIVE_OK' }]);
    if (parts.length === 0) {
      hold = () => {
        response.end();
      };
      return;
    }
    const result = {
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 5, totalTokenCount: 16 },
    };
    if (request.url!.includes('streamGenerateContent')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(result)}\n\n`);
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  registry = createAgyBridgeRegistry({ warn: () => {} });
  const poolDeps = defaultAgyPoolDeps();
  installAgyBridgeCore({
    homeRoot: path.join(root, 'homes'),
    bridgeAgentMarkdown: renderAgentMarkdown(CLOSURE_BRIDGE_AGENT),
    poolDeps: {
      ...poolDeps,
      spawn: (exe, args, opts) => {
        const ownedSettings = JSON.parse(
          readFileSync(path.join(opts.env!.HOME!, '.gemini/antigravity-cli/settings.json'), 'utf8'),
        );
        if (ownedSettings.modelProvider !== 'gemini') {
          routingFailure = new Error(
            'Owned loopback Gemini route missing; installed CLI suite stopped before spawn',
          );
          throw routingFailure;
        }
        for (const relative of [
          'oauth_creds.json',
          'google_accounts.json',
          'antigravity-cli/antigravity-oauth-token',
          'antigravity-cli/installation_id',
        ]) {
          try {
            readFileSync(path.join(opts.env!.HOME!, '.gemini', relative));
            routingFailure = new Error('Unexpected first-party credentials in loopback fixture');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          if (routingFailure) throw routingFailure;
        }
        const child = spawnRealCli(exe, args, {
          ...opts,
          replaceEnv: true,
          env: {
            ...opts.env,
            GEMINI_API_KEY: 'synthetic-no-real-key',
            GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
          },
        });
        children.push(child);
        return {
          ...child,
          onStdoutLine: (callback) =>
            child.onStdoutLine((line) => {
              const next = transformProtocolLine ? transformProtocolLine(line) : line;
              if (next !== undefined) callback(next);
            }),
        };
      },
    },
    openBridgeSession: async (value) => registry.openSession(value),
    warn: () => {},
    writeHomePayload: (value) =>
      prepareBridgeHome({
        ...value,
        realHome,
        homeRoot: path.join(root, 'homes'),
        mcpServerPath,
        execPath: process.execPath,
        pid: process.pid,
      }),
  });
});
afterEach(async () => {
  children.forEach((child) => {
    if (!child.hasExited()) child.kill();
  });
  if (children.length)
    await vi.waitFor(() => expect(children.every((child) => child.hasExited())).toBe(true), {
      timeout: 10_000,
    });
  uninstallAgyBridgeCoreForTest();
  registry.disposeAll();
  hold?.();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const canonical = await fs.realpath(root);
  expect(path.dirname(canonical).toLowerCase()).toBe(
    (await fs.realpath(os.tmpdir())).toLowerCase(),
  );
  expect(path.basename(canonical)).toMatch(/^closure-agy-native-fixture-/);
  if (process.env.ORISON_AGY_EVIDENCE_DIR) {
    await fs.mkdir(process.env.ORISON_AGY_EVIDENCE_DIR, { recursive: true });
    await fs.writeFile(
      path.join(process.env.ORISON_AGY_EVIDENCE_DIR, path.basename(root) + '.json'),
      JSON.stringify(
        {
          wire,
          processCount: children.length,
          processesExited: children.every((child) => child.hasExited()),
        },
        null,
        2,
      ),
    );
  }
  await fs.rm(canonical, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

describe.skipIf(process.env.ORISON_TEST_AGY133 !== '1')(
  'installed 1.3.3 production native adapter (loopback only)',
  () => {
    function run(
      value: CliTurnInput,
      onAssistant?: (
        batch: CliAssistantBatch,
      ) => Promise<readonly { id: string; output: string; isError: boolean }[]>,
      mediaGate = async () => {},
    ) {
      const adapter = createAntigravityCliAdapter({ registry: () => registry } as Parameters<
        typeof createAntigravityCliAdapter
      >[0]);
      const usage: GenerationUsage[] = [],
        visible: string[] = [],
        deltas: string[] = [],
        batches: CliAssistantBatch[] = [];
      const result = adapter.runTurn(value, {
        onVisibleRound: (id) => {
          visible.push(id);
        },
        onUsage: (value) => usage.push(value),
        onInputMediaAccess: mediaGate,
        onDelta: (field, text) => {
          deltas.push(text);
          const observed = deltas.join('');
          if (
            field === 'text' &&
            !'AGY_NATIVE_OK'.startsWith(observed) &&
            !observed.startsWith('AGY_NATIVE_OK')
          ) {
            routingFailure = new Error('Unexpected non-fixture text; installed CLI suite stopped');
            adapter.cancel!(value.sessionId, routingFailure.message);
            throw routingFailure;
          }
        },
        onAssistant: async (batch) => {
          batches.push(batch);
          return onAssistant
            ? onAssistant(batch)
            : batch.toolCalls.map((call) => ({
                id: call.id,
                output: `HOST_ECHO:${call.arguments.marker}`,
                isError: false,
              }));
        },
      });
      return { adapter, result, usage, visible, deltas, batches };
    }
    it('qualifies exact executable and reconstructs history/cutoff/media; synchronous transport stays text', async () => {
      const value = input({
        generation: { responseMode: 'json' },
        messages: [
          {
            role: 'assistant',
            content: 'PAST_DECISION',
            toolCalls: [{ id: 'exact-old-call', name: 'old_tool', arguments: '{"x":1}' }],
          },
          {
            role: 'tool',
            toolCallId: 'exact-old-call',
            content: 'PAST_ERROR',
            isError: true,
            metadata: { authorDecision: 'declined', mediaRef: 'PAST_MEDIA_REFERENCE' },
          },
          { role: 'user', content: 'CURRENT_REQUEST' },
        ],
      });
      const check = run(value);
      const result = await check.result;
      expect(
        (
          await check.adapter.qualifyTurn!({
            protocol: 'antigravity-cli',
            executable,
            configRef: value.configRef,
            modelId: value.modelId,
          })
        ).toolIsolation,
      ).toBe('verified');
      expect(result.text.trim()).toBe('AGY_NATIVE_OK');
      expect(result.usage?.totalTokens).toBe(16);
      expect(result.usageComplete).toBe(false);
      expect(check.usage.map((u) => u.totalTokens)).toEqual([16]);
      expect(check.visible).toHaveLength(1);
      const payload = JSON.stringify(
        wire.filter(
          (item) =>
            !JSON.stringify(item.body.systemInstruction).includes('conversation title generator'),
        ),
      );
      for (const fact of [
        'PAST_DECISION',
        'exact-old-call',
        'PAST_ERROR',
        'declined',
        'PAST_MEDIA_REFERENCE',
        'CURRENT_REQUEST',
      ])
        expect(payload).toContain(fact);
      expect(payload).not.toContain('PRIVATE_SESSION_CANARY');
      expect(payload).not.toContain('LATER_BRANCH');
      const declarations = JSON.stringify(
        wire.find(
          (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
        )!.body.tools,
      );
      expect(declarations).toContain('manage_task');
      expect(declarations).not.toContain('run_command');
      expect(declarations).not.toContain('call_mcp_tool');
      expect(check.batches).toHaveLength(0);
      expect(children.every((child) => child.hasExited())).toBe(true);
    }, 60_000);
    it('returns only the requested structured result via finish, without CLI metadata', async () => {
      responses = [[call('finish', { closureResult: { ok: true, label: 'SCHEMA_OK' } })]];
      const check = run(
        input({
          generation: {
            outputSchema: {
              type: 'object',
              properties: { ok: { type: 'boolean' }, label: { type: 'string' } },
              required: ['ok', 'label'],
              additionalProperties: false,
            },
          },
        }),
      );
      const result = await check.result;
      expect(JSON.parse(result.text)).toEqual({ ok: true, label: 'SCHEMA_OK' });
      expect(check.deltas).toEqual([]);
      expect(check.visible).toHaveLength(1);
      expect(result.usageComplete).toBe(false);
      expect(check.batches).toHaveLength(0);
    }, 60_000);
    it('refuses terminal SUCCESS lacking structured_output rather than accepting concatenated JSON', async () => {
      const check = run(input({ generation: { outputSchema: { type: 'object' } } }));
      await expect(check.result).rejects.toThrow('structured-result-missing');
      expect(check.batches).toHaveLength(0);
    }, 60_000);
    it('preserves schema fields named like CLI metadata inside the result envelope', async () => {
      responses = [
        [
          call('finish', {
            closureResult: { toolAction: 'USER_FIELD', toolSummary: 'USER_SUMMARY' },
          }),
        ],
      ];
      const check = run(
        input({
          generation: {
            outputSchema: {
              type: 'object',
              properties: { toolAction: { type: 'string' }, toolSummary: { type: 'string' } },
              required: ['toolAction', 'toolSummary'],
              additionalProperties: false,
            },
          },
        }),
      );
      expect(JSON.parse((await check.result).text)).toEqual({
        toolAction: 'USER_FIELD',
        toolSummary: 'USER_SUMMARY',
      });
    }, 60_000);
    it('orders serial RPCs and sends present_result through the native callback', async () => {
      responses = [[mcpCall('qualification_echo', 'A'), mcpCall('present_result', 'B')]];
      const check = run(input({ mode: 'closure-tools', tools }));
      const result = await check.result;
      expect(check.batches.map((b) => b.toolCalls[0].name)).toEqual([
        'qualification_echo',
        'present_result',
      ]);
      expect(check.batches.every((b) => b.boundary === 'tool-boundary')).toBe(true);
      expect(new Set(check.batches.map((b) => b.id)).size).toBe(2);
      expect(result.usage?.totalTokens).toBe(32);
      expect(result.usageComplete).toBe(false);
      const payload = JSON.stringify(wire);
      expect(payload).toContain('HOST_ECHO:A');
      expect(payload).toContain('HOST_ECHO:B');
    }, 60_000);
    it('rebuilds after a changed face without releasing the old reply or executing a hidden queued RPC', async () => {
      responses = [
        [mcpCall('qualification_echo', 'FIRST'), mcpCall('present_result', 'HIDDEN_OLD')],
        [mcpCall('new_tool', 'NEW_FACE')],
      ];
      const check = run(input({ mode: 'closure-tools', tools }), async (batch) => {
        if (batch.toolCalls[0].arguments.marker === 'FIRST')
          await check.adapter.refreshTools!('fixture-session', [tool('new_tool')]);
        return batch.toolCalls.map((call) => ({
          id: call.id,
          output: `HOST_ECHO:${call.arguments.marker}`,
          isError: false,
        }));
      });
      const result = await check.result;
      expect(children).toHaveLength(2);
      expect(children.every((child) => child.hasExited())).toBe(true);
      expect(check.batches.map((b) => b.toolCalls[0].arguments.marker)).toEqual([
        'FIRST',
        'NEW_FACE',
      ]);
      expect(result.usage?.totalTokens).toBe(48);
      expect(result.usageComplete).toBe(false);
      const rebuilt = JSON.stringify(
        wire.find(
          (w) =>
            JSON.stringify(w.body.contents).includes('Closure committed native history (JSON)') &&
            JSON.stringify(w.body.contents).includes('HOST_ECHO:FIRST'),
        ),
      );
      expect(rebuilt).toContain('HOST_ECHO:FIRST');
      expect(rebuilt).not.toContain('HIDDEN_OLD');
    }, 60_000);
    it('continues the qualified tool reply after observed token overrun and preserves actual usage', async () => {
      responses = [[mcpCall('qualification_echo', 'MUST_NOT_EXECUTE')]];
      const value = input({ mode: 'closure-tools', tools });
      const check = run({ ...value, budget: { ...value.budget, softTokenLimit: 10 } });
      expect((await check.result).text.trim()).toBe('AGY_NATIVE_OK');
      expect(check.usage.at(-1)?.totalTokens).toBeGreaterThan(10);
      expect(check.batches).toHaveLength(1);
    }, 60_000);
    it('cancels a silent model and starts the next turn with fresh state', async () => {
      responses = [[]];
      const controller = new AbortController();
      const check = run(input({ signal: controller.signal }));
      const rejected = expect(check.result).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(hold).toBeDefined(), { timeout: 10_000 });
      controller.abort();
      await rejected;
      expect(check.usage).toEqual([]);
      expect(children.every((child) => child.hasExited())).toBe(true);
      const next = run(input({ requestId: 'next-request' }));
      expect((await next.result).text.trim()).toBe('AGY_NATIVE_OK');
    }, 60_000);
    it('starts and completes after an expired observed generation deadline', async () => {
      const value = input();
      const check = run({ ...value, budget: { ...value.budget, deadlineMs: Date.now() - 1 } });
      expect((await check.result).text.trim()).toBe('AGY_NATIVE_OK');
      expect(check.usage.at(-1)?.totalTokens).toBe(16);
      expect(children.every((child) => child.hasExited())).toBe(true);
    }, 60_000);
    it('cancels during the native author/tool wait without releasing a result', async () => {
      responses = [[mcpCall('qualification_echo', 'AUTHOR_WAIT')]];
      const controller = new AbortController();
      let started = false;
      const check = run(
        input({ mode: 'closure-tools', tools, signal: controller.signal }),
        () =>
          new Promise((_, reject) => {
            started = true;
            controller.signal.addEventListener('abort', () => reject(abortError()), { once: true });
          }),
      );
      const rejected = expect(check.result).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(started).toBe(true), { timeout: 10_000 });
      controller.abort();
      await rejected;
      expect(check.batches).toHaveLength(1);
      expect(check.usage.at(-1)?.totalTokens).toBe(16);
      expect(
        wire.filter(
          (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
        ),
      ).toHaveLength(1);
    }, 60_000);
    it('delivers an original image to the selected model in text-only mode without Closure effects or relay', async () => {
      responseScript = (body, index) => (index === 0 ? [inputImageCall(body)] : undefined);
      let gates = 0;
      const check = run(
        input({
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'CURRENT_REQUEST image' },
                { type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } },
              ],
            },
          ],
        }),
        undefined,
        async () => {
          gates++;
        },
      );
      expect((await check.result).text.trim()).toBe('AGY_NATIVE_OK');
      expect(gates).toBe(1);
      expect(check.batches).toHaveLength(0);
      expect(check.visible).toHaveLength(2);
      const main = wire.filter(
        (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
      );
      expect(main).toHaveLength(2);
      expect(main.every((w) => w.url.includes('/models/gemini-3.8-flash:'))).toBe(true);
      expect(JSON.stringify(main[0].body)).not.toContain(imageBytes);
      const imageParts: unknown[] = [];
      const collect = (value: unknown) => {
        if (value && typeof value === 'object')
          for (const [key, entry] of Object.entries(value)) {
            if (key === 'inlineData') imageParts.push(entry);
            collect(entry);
          }
      };
      collect(main[1].body);
      expect(imageParts).toEqual([{ data: imageBytes, mimeType: 'image/png' }]);
      const declared = JSON.stringify(main[0].body.tools);
      for (const forbidden of [
        'run_command',
        'view_file',
        'write_to_file',
        'read_url_content',
        'invoke_subagent',
      ])
        expect(declared).not.toContain(forbidden);
      expect(children).toHaveLength(1);
    }, 60_000);
    it('fails closed on forced builtin attempts in image text-only mode without Closure effects or image bytes', async () => {
      const forbiddenWrite = path.join(root, 'forbidden-native-effect.txt');
      const canary = path.join(root, 'owned-input-canary.txt');
      await fs.writeFile(canary, 'OWNED_INPUT_ONLY');
      responseScript = (body, index) =>
        index === 0
          ? [
              call('view_file', { AbsolutePath: canary, StartLine: 1, EndLine: 5 }),
              call('write_to_file', {
                TargetFile: forbiddenWrite,
                CodeContent: 'UNEXPECTED_EFFECT',
                Overwrite: false,
              }),
              call('run_command', {
                CommandLine: `echo UNEXPECTED_EFFECT > "${forbiddenWrite}"`,
                Cwd: root,
                SafeToAutoRun: true,
                WaitMsBeforeAsync: 100,
              }),
              call('read_url_content', {
                Url: `http://127.0.0.1:${(server.address() as { port: number }).port}/forbidden-reader`,
              }),
              call('invoke_subagent', { name: 'not-installed-owned-fixture', prompt: 'No action' }),
              call('call_mcp_tool', {
                ServerName: 'foreign-owned-fixture',
                ToolName: 'read_file',
                Arguments: { path: canary },
              }),
            ]
          : index === 1
            ? [inputImageCall(body)]
            : undefined;
      const check = run(
        input({
          messages: [
            {
              role: 'user',
              content: [{ type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } }],
            },
          ],
        }),
      );
      await expect(check.result).rejects.toThrow('unqualified built-in tool');
      expect(check.batches).toHaveLength(0);
      expect(
        await fs.stat(forbiddenWrite).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      const main = wire.filter(
        (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
      );
      expect(main.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(main)).not.toContain(imageBytes);
    }, 60_000);
    it('redelivers exact current and historical images after a fresh tool-face rebuild', async () => {
      responseScript = (body, index) =>
        index === 0 || index === 2
          ? [inputImageCall(body)]
          : index === 1
            ? [mcpCall('qualification_echo', 'IMAGE_REBUILD')]
            : undefined;
      let gates = 0;
      const check = run(
        input({
          mode: 'closure-tools',
          tools,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image', image: { b64Json: historyImageBytes, mimeType: 'image/png' } },
              ],
            },
            { role: 'assistant', content: 'PAST_AUTHOR_IMAGE_DECISION' },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'CURRENT_REQUEST image' },
                { type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } },
              ],
            },
          ],
        }),
        async (batch) => {
          await check.adapter.refreshTools!('fixture-session', [tool('new_tool')]);
          return batch.toolCalls.map((call) => ({
            id: call.id,
            output: 'IMAGE_REBUILD_COMMITTED',
            isError: false,
          }));
        },
        async () => {
          gates++;
        },
      );
      expect((await check.result).text.trim()).toBe('AGY_NATIVE_OK');
      expect(gates).toBe(3);
      expect(children).toHaveLength(2);
      expect(check.batches).toHaveLength(1);
      expect(check.visible).toHaveLength(4);
      const main = wire.filter(
        (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
      );
      expect(main).toHaveLength(4);
      expect(JSON.stringify(main[1].body).match(/inlineData/g) ?? []).toHaveLength(2);
      expect(JSON.stringify(main[3].body).match(/inlineData/g) ?? []).toHaveLength(2);
      for (const body of [main[1].body, main[3].body]) {
        expect(JSON.stringify(body)).toContain(historyImageBytes);
        expect(JSON.stringify(body)).toContain(imageBytes);
      }
      expect(JSON.stringify(main[2].body)).toContain('IMAGE_REBUILD_COMMITTED');
      expect(inputImageCall(main[0].body)).not.toEqual(inputImageCall(main[2].body));
    }, 60_000);
    it('releases zero late image bytes when cancelled during the native media source gate', async () => {
      responseScript = (body, index) => (index === 0 ? [inputImageCall(body)] : undefined);
      const controller = new AbortController();
      let started = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const check = run(
        input({
          signal: controller.signal,
          messages: [
            {
              role: 'user',
              content: [{ type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } }],
            },
          ],
        }),
        undefined,
        async () => {
          started = true;
          await gate;
        },
      );
      const rejected = expect(check.result).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(started).toBe(true), { timeout: 10_000 });
      controller.abort();
      await rejected;
      release();
      expect(check.batches).toHaveLength(0);
      expect(JSON.stringify(wire)).not.toContain(imageBytes);
      expect(
        wire.filter(
          (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
        ),
      ).toHaveLength(1);
    }, 60_000);
    it('releases qualified image input beyond an observed one-round allocation', async () => {
      responseScript = (body, index) => (index === 0 ? [inputImageCall(body)] : undefined);
      const value = input({
        messages: [
          {
            role: 'user',
            content: [{ type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } }],
          },
        ],
      });
      let gates = 0;
      const check = run(
        { ...value, budget: { ...value.budget, maxVisibleRounds: 1 } },
        undefined,
        async () => {
          gates++;
        },
      );
      expect((await check.result).text.trim()).toBe('AGY_NATIVE_OK');
      expect(gates).toBeGreaterThan(0);
      expect(JSON.stringify(wire)).toContain(imageBytes);
      expect(check.batches).toHaveLength(0);
    }, 60_000);
    it('preserves a failed native image source gate during a simultaneous face change without starting another CLI', async () => {
      responseScript = (body, index) => (index === 0 ? [inputImageCall(body)] : undefined);
      const check = run(
        input({
          mode: 'closure-tools',
          tools,
          messages: [
            {
              role: 'user',
              content: [{ type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } }],
            },
          ],
        }),
        undefined,
        async () => {
          await check.adapter.refreshTools!('fixture-session', [tool('new_tool')]);
          throw new Error('fixture-native-image-source-stale');
        },
      );
      await expect(check.result).rejects.toThrow('fixture-native-image-source-stale');
      expect(children).toHaveLength(1);
      expect(check.batches).toHaveLength(0);
      expect(
        wire.filter(
          (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
        ),
      ).toHaveLength(1);
      expect(JSON.stringify(wire)).not.toContain(imageBytes);
    }, 60_000);
    it('rechecks native image authority after old process exit before starting a rebuilt CLI', async () => {
      responseScript = (body, index) =>
        index === 0
          ? [inputImageCall(body)]
          : index === 1
            ? [mcpCall('qualification_echo', 'IMAGE_REBUILD')]
            : undefined;
      let gates = 0;
      const check = run(
        input({
          mode: 'closure-tools',
          tools,
          messages: [
            {
              role: 'user',
              content: [{ type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } }],
            },
          ],
        }),
        async (batch) => {
          await check.adapter.refreshTools!('fixture-session', [tool('new_tool')]);
          return batch.toolCalls.map((call) => ({
            id: call.id,
            output: 'committed-before-authority-change',
            isError: false,
          }));
        },
        async () => {
          if (++gates === 2) throw new Error('fixture-native-image-authority-revoked-after-exit');
        },
      );
      await expect(check.result).rejects.toThrow(
        'fixture-native-image-authority-revoked-after-exit',
      );
      expect(gates).toBe(2);
      expect(children).toHaveLength(1);
      expect(children[0].hasExited()).toBe(true);
      expect(
        wire.filter(
          (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
        ),
      ).toHaveLength(2);
    }, 60_000);
    it('refuses an image answer when the original input was never delivered', async () => {
      const check = run(
        input({
          messages: [
            {
              role: 'user',
              content: [{ type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } }],
            },
          ],
        }),
      );
      await expect(check.result).rejects.toThrow('images-not-delivered');
      expect(check.batches).toHaveLength(0);
      expect(JSON.stringify(wire)).not.toContain(imageBytes);
    }, 60_000);
    it('diagnoses the installed CLI error field before image delivery without leaking echoed request data', async () => {
      responseFailure =
        'InvalidArgument: image input rejected CANARY_FULL_PROMPT Bearer CANARY_TOKEN';
      const check = run(
        input({
          messages: [
            {
              role: 'user',
              content: [{ type: 'image', image: { b64Json: imageBytes, mimeType: 'image/png' } }],
            },
          ],
        }),
      );
      await expect(check.result).rejects.toMatchObject({
        name: 'ProtocolHttpError',
        status: 502,
        message: 'antigravity-cli provider failure (status=ERROR, reason=invalid-argument)',
      });
      expect(check.usage).toEqual([]);
      expect(check.batches).toHaveLength(0);
      expect(children).toHaveLength(1);
      expect(children[0].hasExited()).toBe(true);
      expect(JSON.stringify(wire)).not.toContain(imageBytes);
      const logs = JSON.stringify(nativeLogger.info.mock.calls);
      expect(logs).toContain('epoch-failed');
      expect(logs).not.toContain('CANARY');
      expect(logs).not.toContain(imageBytes);
    }, 60_000);
    it('aborts a failed native tool callback during a face change without waiting for the deadline or rebuilding', async () => {
      responses = [[mcpCall('qualification_echo', 'FAILED_NATIVE_CALLBACK')]];
      const check = run(input({ mode: 'closure-tools', tools }), async () => {
        await check.adapter.refreshTools!('fixture-session', [tool('new_tool')]);
        throw new Error('fixture-native-source-failure');
      });
      await expect(check.result).rejects.toThrow('fixture-native-source-failure');
      expect(children).toHaveLength(1);
      expect(children[0].hasExited()).toBe(true);
      expect(
        wire.filter(
          (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
        ),
      ).toHaveLength(1);
      expect(check.batches).toHaveLength(1);
      expect(check.usage.at(-1)?.totalTokens).toBe(16);
    }, 60_000);
    it('aborts a mismatched RPC stdout barrier before a Closure callback or successor request', async () => {
      responses = [[mcpCall('qualification_echo', 'MISMATCHED_STEP')]];
      transformProtocolLine = (line) => {
        const frame = JSON.parse(line);
        const step = frame.step_update;
        if (
          frame.event === 'step_update' &&
          step?.state === 'ACTIVE' &&
          step.step_type === 'tool' &&
          step.tool_info?.parameters?.ToolName === 'qualification_echo'
        )
          step.tool_info.parameters.ToolName = 'different_owned_fixture';
        return JSON.stringify(frame);
      };
      const check = run(input({ mode: 'closure-tools', tools }));
      await expect(check.result).rejects.toThrow('cli-native-tool-step-mismatch');
      expect(check.batches).toHaveLength(0);
      expect(children).toHaveLength(1);
      expect(children[0].hasExited()).toBe(true);
      expect(
        wire.filter(
          (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
        ),
      ).toHaveLength(1);
      expect(check.usage.at(-1)?.totalTokens).toBe(16);
    }, 60_000);
    it('bounds a missing stdout tool barrier and stops the owned CLI without releasing an RPC result', async () => {
      responses = [[mcpCall('qualification_echo', 'MISSING_STEP')]];
      transformProtocolLine = (line) => {
        const frame = JSON.parse(line);
        const step = frame.step_update;
        return frame.event === 'step_update' &&
          step?.state === 'ACTIVE' &&
          step.step_type === 'tool'
          ? undefined
          : line;
      };
      const check = run(input({ mode: 'closure-tools', tools }));
      await expect(check.result).rejects.toThrow('cli-native-tool-step-timeout');
      expect(check.batches).toHaveLength(0);
      expect(children).toHaveLength(1);
      expect(children[0].hasExited()).toBe(true);
      expect(
        wire.filter(
          (w) => !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
        ),
      ).toHaveLength(1);
      expect(check.usage.at(-1)?.totalTokens).toBe(16);
    }, 60_000);
    it('binds the installed CLI and real native tool/entry facts to one admitted SQLite attempt', async () => {
      const { openClosureDialogueHost } = await import('../main/runtime/piDurable/dialogueHost');
      const { createGatewayModels } = await import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway');
      const { registerCliProviderAdapter } = await import(
        '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry'
      );
      const { _setModelConfigDirForTest } = await import(
        '@closure/shell-core/config/configPathsAndSecrets'
      );
      const { default: Database } = await import('better-sqlite3');
      _setModelConfigDirForTest(path.join(root, 'model-config'));
      responses = [[mcpCall('qualification_echo', 'REAL_NATIVE_OCCURRENCE')]];
      const adapter = createAntigravityCliAdapter({ registry: () => registry } as Parameters<
        typeof createAntigravityCliAdapter
      >[0]);
      const dispatched: CliTurnInput[] = [];
      const actualRun = adapter.runTurn;
      adapter.runTurn = (value, callbacks) => {
        dispatched.push(value);
        return actualRun(value, callbacks);
      };
      const unregister = registerCliProviderAdapter(adapter);
      const host = await openClosureDialogueHost({
        projectPath: root,
        qualifyExternalTurn: () => undefined,
        resolveExternalTurnMode: (_model, hasTools) => (hasTools ? 'closure-tools' : 'text-only'),
        resolveExternalModel: () =>
          ({
            protocol: 'antigravity-cli',
            cliExecutable: executable,
            cliConfigRef: path.join(root, 'selected-auth-fixture/.gemini'),
          }) as ResolvedModel,
        runBudgetPlans: {
          resolve: (id) => (id === 'owned-plan' ? { ceilingTokens: 1000 } : undefined),
        },
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('CLI must never dispatch HTTP');
          },
        }),
      });
      const events: PiNativeTurnEvent[] = [],
        calls: PiNativeToolCall[] = [];
      try {
        const result = await host.ports.runNativeTurn(
          {
            projectPath: root,
            sessionId: 'native-agy-session',
            requestId: 'native-agy-original',
            userContent: 'CURRENT_NATIVE_REQUEST',
            externalMode: 'closure-tools',
            modelRef: { keyId: 'agy-fixture', modelId: 'gemini-3.8-flash-low' },
            tools: [tool('qualification_echo')],
            permissionMode: 'suggest',
            maxRounds: 5,
            runPlan: { planId: 'owned-plan' },
            abort: new AbortController().signal,
            onEvent: (event) => {
              events.push(event);
            },
          },
          async (call) => {
            calls.push(call);
            const args = call.args as { marker: string };
            return {
              output: `HOST_ECHO:${args.marker}`,
              metadata: { fixtureSource: 'owned-native' },
            };
          },
        );
        expect(result, JSON.stringify(events)).toMatchObject({ status: 'completed' });
        expect(dispatched).toHaveLength(1);
        expect(calls).toHaveLength(1);
        expect(dispatched[0].nativeReference.originalRequestId).toBe('native-agy-original');
        expect(calls[0].sourceMessageId).toMatch(/^pi@\d+$/);
        expect(calls[0].callIndex).toBe(0);
        const db = new Database(path.join(root, '.orison/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          const attempts = db.prepare('SELECT * FROM closure_pi_attempts').all() as Record<
            string,
            unknown
          >[];
          expect(attempts).toHaveLength(1);
          expect(Object.values(attempts[0])).toContain(dispatched[0].nativeReference.attemptId);
          expect(JSON.parse(attempts[0].usage_json as string).totalTokens).toBe(32);
          const outcome = JSON.parse(attempts[0].outcome_json as string);
          expect(outcome.cliUsageComplete).toBe(false);
          expect(outcome.runBudget.observedTokens).toBe(32);
          expect(outcome.runBudget.settledTokens).toBeUndefined();
          const entries = db.prepare('SELECT record FROM entries').all() as { record: string }[];
          expect(entries.some((entry) => entry.record.includes('REAL_NATIVE_OCCURRENCE'))).toBe(
            true,
          );
          expect(
            events.some(
              (event) => event.kind === 'assistant' && /^\d+$/.test(event.nativeEntryId ?? ''),
            ),
          ).toBe(true);
        } finally {
          db.close();
        }
      } finally {
        await host.close();
        unregister();
        _setModelConfigDirForTest(null);
      }
    }, 60_000);
    it.each(['one-shot', 'dialogue'] as const)(
      'sends native %s input pixels under the original SQLite attempt',
      async (mode) => {
        const { openClosureDialogueHost } = await import('../main/runtime/piDurable/dialogueHost');
        const { createGatewayModels } = await import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway');
        const { registerCliProviderAdapter } = await import(
          '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry'
        );
        const { _setModelConfigDirForTest } = await import(
          '@closure/shell-core/config/configPathsAndSecrets'
        );
        const {
          __getAgentImagePartsCoreForTest,
          __setAgentImagePartsCoreForTest,
          installAgentImagePartsCore,
        } = await import('../main/ipc/agentImageParts');
        const { default: Database } = await import('better-sqlite3');
        const previous = __getAgentImagePartsCoreForTest();
        const bytes = Buffer.from(imageBytes, 'base64');
        await fs.writeFile(path.join(root, 'original-input.png'), bytes);
        _setModelConfigDirForTest(path.join(root, 'model-config'));
        installAgentImagePartsCore({
          prepareImage: (data, mimeType) => ({
            ok: true,
            buffer: Buffer.from(data, 'base64'),
            mimeType,
          }),
          resolveModelRef: () => {
            throw new Error('Original AGY images must not use another vision role');
          },
          readModelConfig: () => ({ keys: [] }),
        });
        responseScript = (body, index) => (index === 0 ? [inputImageCall(body)] : undefined);
        const adapter = createAntigravityCliAdapter({ registry: () => registry } as Parameters<
          typeof createAntigravityCliAdapter
        >[0]);
        const dispatched: CliTurnInput[] = [];
        const actualRun = adapter.runTurn;
        adapter.runTurn = (value, callbacks) => {
          dispatched.push(value);
          return actualRun(value, callbacks);
        };
        const unregister = registerCliProviderAdapter(adapter);
        const host = await openClosureDialogueHost({
          projectPath: root,
          qualifyExternalTurn: () => undefined,
          resolveExternalTurnMode: () => 'text-only',
          resolveExternalModel: () =>
            ({
              protocol: 'antigravity-cli',
              cliExecutable: executable,
              cliConfigRef: path.join(root, 'selected-auth-fixture/.gemini'),
            }) as ResolvedModel,
          gateway: createGatewayModels({
            gatewayDispatch: async () => {
              throw new Error('No API/vision relay dispatch');
            },
          }),
        });
        try {
          const userContent = [
            { type: 'text' as const, text: 'Describe original input' },
            {
              type: 'image-reference' as const,
              path: 'original-input.png',
              sha256: createHash('sha256').update(bytes).digest('hex'),
              expectedBytes: bytes.length,
            },
          ];
          if (mode === 'one-shot') {
            const result = await host.ports.runNativeOneShot({
              projectPath: root,
              source: 'owned-original-image',
              invocationKey: 'original-image-1',
              attempt: 1,
              modelRef: { keyId: 'agy-fixture', modelId: 'gemini-3.8-flash-low' },
              userContent,
            });
            expect(result.content).toBe('AGY_NATIVE_OK\n');
            expect(result.nativeEntryId).toMatch(/^\d+$/);
          } else {
            const events: PiNativeTurnEvent[] = [];
            const result = await host.ports.runNativeTurn(
              {
                projectPath: root,
                sessionId: 'native-image-dialogue',
                requestId: 'original-image-dialogue',
                modelRef: { keyId: 'agy-fixture', modelId: 'gemini-3.8-flash-low' },
                userContent,
                externalMode: 'text-only',
                tools: [],
                permissionMode: 'suggest',
                maxRounds: 2,
                abort: new AbortController().signal,
                onEvent: (event) => {
                  events.push(event);
                },
              },
              async () => {
                throw new Error('Input images must not execute a project effect');
              },
            );
            expect(result, JSON.stringify(events)).toMatchObject({ status: 'completed' });
            expect(events.filter((event) => event.kind === 'assistant')).toContainEqual(
              expect.objectContaining({
                text: 'AGY_NATIVE_OK\n',
                nativeEntryId: expect.stringMatching(/^\d+$/),
              }),
            );
          }
          expect(dispatched).toHaveLength(1);
          expect(dispatched[0].budget.maxVisibleRounds).toBe(2);
          expect(dispatched[0].tools).toEqual([]);
          const main = wire.filter(
            (w) =>
              !JSON.stringify(w.body.systemInstruction).includes('conversation title generator'),
          );
          expect(main).toHaveLength(2);
          expect(JSON.stringify(main[0].body)).not.toContain(imageBytes);
          expect(JSON.stringify(main[1].body)).toContain(imageBytes);
          const db = new Database(path.join(root, '.orison/runtime/pi-durable.sqlite'), {
            readonly: true,
          });
          try {
            const attempts = db.prepare('SELECT * FROM closure_pi_attempts').all() as Record<
              string,
              unknown
            >[];
            expect(attempts).toHaveLength(1);
            expect(Object.values(attempts[0])).toContain(dispatched[0].nativeReference.attemptId);
            expect(JSON.parse(attempts[0].usage_json as string).totalTokens).toBe(32);
            expect(JSON.parse(attempts[0].outcome_json as string).cliUsageComplete).toBe(false);
            const entries = db.prepare('SELECT record FROM entries').all() as { record: string }[];
            expect(entries.some((entry) => entry.record.includes('closure_input_images'))).toBe(
              false,
            );
            expect(entries.some((entry) => entry.record.includes('"type":"toolCall"'))).toBe(false);
          } finally {
            db.close();
          }
        } finally {
          await host.close();
          unregister();
          _setModelConfigDirForTest(null);
          __setAgentImagePartsCoreForTest(previous);
        }
      },
      60_000,
    );
  },
);
function abortError() {
  return new DOMException('Owned fixture cancelled', 'AbortError');
}
