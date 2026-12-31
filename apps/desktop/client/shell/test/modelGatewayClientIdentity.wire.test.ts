/**
 * D3 model-gateway client identity — wire-level validation (Leaf B, tests only).
 *
 * Every HTTP fixture is a local node:http server on 127.0.0.1 started in-test.
 * The server captures the RAW request-head bytes of every request (socket-level
 * 'data' tap), so User-Agent assertions count real wire header lines — never a
 * merged Headers object. Requests are driven through the real gateway entries
 * (handleGenerateText / handleGenerateTextStream → resolveModel → createProvider
 * / postJson / postSse) exactly as the gateway builds them, with the model
 * config seeded on disk through the real `config:save-model` IPC handler.
 *
 * AC map: CI-02 (exact wire UA + only-UA-slot diff), CI-03 (nonstream + stream
 * both protocols, native-lane seam), CI-04 (custom user-agent override, one UA
 * line), CI-05 (concurrency / fallback / config-reopen), CI-06 (legacy read +
 * CLI rejection), secret hygiene (console output carries no key material),
 * no-auth-switch (401 → no identity switch; retries keep the same UA).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';

const { handle, safeStorage } = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf8')),
    decryptString: vi.fn((buf: Buffer) => buf.toString('utf8')),
  },
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data` },
}));

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { registerConfigIpc } from '../main/ipc/configIpc';
import {
  _setGatewayRetryPolicyForTest,
  handleGenerateText,
  handleGenerateTextStream,
  resolveModel,
} from '../main/ipc/modelGatewayIpc';
import { _resetBreakerForTest } from '@closure/shell-core/ipc/circuitBreaker';
import {
  setClientIdentityVersionsForTest,
  resetClientIdentityVersionsForTest,
} from '../main/ipc/clientIdentity';
import { realKeyIdOf } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { apiKeyEntrySchema, modelConfigSchema } from '@closure/shared-contracts';
import { ProtocolHttpError } from '@closure/model-protocols';

const TEST_MODEL_DIR = path.join(process.cwd(), 'test-tmp-client-identity-wire');
const MODEL_ID = 'm-text';

// Pinned through the production test seam setClientIdentityVersionsForTest —
// proves the Closure UA versions are injected (not fabricated) on the wire.
const TEST_APP_VERSION = '9.9.9-ci';
const TEST_PI_VERSION = '1.2.3-ci';
const PLATFORM = os.platform();
const RELEASE = os.release();
const ARCH = os.arch();
const PI_DEFAULT_UA = `pi (${PLATFORM} ${RELEASE}; ${ARCH})`;
const CLOSURE_UA = `Closure/${TEST_APP_VERSION} (Pi AI/${TEST_PI_VERSION}; ${PLATFORM} ${RELEASE}; ${ARCH})`;

// Shared API keys per protocol family so the header-set diff across identity
// modes compares byte-identical Authorization slots (identity is per-key, so
// the three modes of one family must share one key value for a clean diff).
const OAI_SHARED_KEY = 'sk-ciw-shared-openai';
const ANT_SHARED_KEY = 'sk-ciw-shared-anthropic';
const SECRET_MATERIALS = [
  OAI_SHARED_KEY,
  ANT_SHARED_KEY,
  'sk-ciw-con-a',
  'sk-ciw-con-b',
  'sk-ciw-fb-a',
  'sk-ciw-fb-b',
  'sk-ciw-reopen',
  'sk-ciw-auth-401',
  'sk-ciw-auth-429',
  'sk-ciw-legacy',
];

const PROBE = process.env.CIW_PROBE === '1';
function probe(line: string): void {
  // Diagnostics only; written via stdout so the console-hygiene spies (which
  // replace console.*) stay in force. Never logs header VALUES beyond the UA.
  if (PROBE) process.stdout.write(`CIW-PROBE ${line}\n`);
}

/**
 * Stock (pre-D3 / ABSENT-identity) OpenAI-path wire UA, as captured from the
 * frozen basis: the ai-SDK family's own default — `ai/<v>` (nonstream, the
 * `ai` package's fetch wrapper) or `ai-sdk/openai/<v>` (stream, the provider
 * wrapper), both suffixed `ai-sdk/provider-utils/<v> runtime/node.js/<v>`.
 * Pinned so ABSENT mode is proven byte-stable stock behavior with NO Closure
 * injection and no fabricated Pi identity (the pi-default string is absent).
 */
const STOCK_OPENAI_UA_RE = /^node$/;

/**
 * Stock (pre-D3 / ABSENT-identity) Anthropic-path wire UA, as captured from the
 * frozen basis: the hand-written postJson/postSse headers carry no User-Agent
 * and the runtime's undici adds its own default — exactly one line, value
 * `node`. Zero Closure injection = the stock runtime default, byte-stable.
 */
const STOCK_ANTHROPIC_UA = 'node';

/* ── Local fixture server (127.0.0.1) with raw head-byte capture ── */

type WireRequest = {
  seq: number;
  method: string;
  url: string;
  /** lower-cased name → value (duplicate lines joined) — parsed from raw head. */
  headers: Record<string, string>;
  body: string;
};

type StatusOverride = { status: number; body?: string } | null;

class WireFixtureServer {
  readonly requests: WireRequest[] = [];
  readonly rawHeads: string[] = [];
  /** Per-request status override (e.g. 401/429/502 routing by auth header). */
  statusFor: ((r: WireRequest) => StatusOverride) | null = null;
  /** Hold responses until releaseHeld() (in-flight / concurrency fixtures). */
  hold = false;
  port = 0;
  private server: http.Server | null = null;
  private heldResponders: Array<() => void> = [];

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawHead = ''; // paired later by arrival index (see headOf)
        const headers: Record<string, string> = {};
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const name = (req.rawHeaders[i] ?? '').toLowerCase();
          const value = req.rawHeaders[i + 1] ?? '';
          headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
        }
        const captured: WireRequest = {
          seq: this.requests.length + 1,
          method: req.method ?? '',
          url: req.url ?? '',
          headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        void rawHead;
        this.requests.push(captured);
        const respond = () => this.respond(captured, res);
        if (this.hold) this.heldResponders.push(respond);
        else respond();
      });
    });
    // Socket-level tap: multiple 'data' listeners each receive the same chunks,
    // so every literal request-head byte sequence is recorded in arrival order.
    // (JSON bodies cannot contain literal CR LF CR LF, so the first \r\n\r\n
    // per request always ends its head, including across keep-alive reuse.)
    server.on('connection', (socket) => {
      let buf = Buffer.alloc(0);
      let cursor = 0;
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          const idx = buf.indexOf('\r\n\r\n', cursor);
          if (idx === -1) break;
          this.rawHeads.push(buf.subarray(cursor, idx).toString('latin1'));
          cursor = idx + 4;
        }
        if (cursor === buf.length) {
          buf = Buffer.alloc(0);
          cursor = 0;
        }
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.port = (server.address() as AddressInfo).port;
  }

  private respond(r: WireRequest, res: http.ServerResponse): void {
    const override = this.statusFor?.(r) ?? null;
    if (override) {
      res.writeHead(override.status, { 'content-type': 'application/json' });
      res.end(
        override.body ??
          JSON.stringify({ error: { message: `fixture status ${override.status}` } }),
      );
      return;
    }
    let wantsStream = false;
    try {
      wantsStream = (JSON.parse(r.body || '{}') as { stream?: unknown }).stream === true;
    } catch {
      wantsStream = false;
    }
    const sse = new URL(r.url, 'http://127.0.0.1').pathname.replace(/\/$/, '').endsWith('/messages')
      ? ANTHROPIC_SSE
      : OPENAI_SSE;
    const json = new URL(r.url, 'http://127.0.0.1').pathname
      .replace(/\/$/, '')
      .endsWith('/messages')
      ? ANTHROPIC_JSON
      : OPENAI_CHAT_RESPONSE;
    if (wantsStream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(json);
    }
  }

  releaseHeld(): void {
    for (const respond of this.heldResponders.splice(0)) {
      try {
        respond();
      } catch {
        /* socket already gone during teardown */
      }
    }
  }

  async waitForRequests(n: number): Promise<void> {
    await vi.waitFor(
      () => {
        if (this.requests.length < n)
          throw new Error(`waiting for ${n} requests, got ${this.requests.length}`);
      },
      { timeout: 5_000, interval: 20 },
    );
  }

  async close(): Promise<void> {
    this.releaseHeld();
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/* ── Fixture response bodies (small, local-only) ── */

const OPENAI_CHAT_RESPONSE = JSON.stringify({
  id: 'chatcmpl-ciw',
  object: 'chat.completion',
  created: 0,
  model: MODEL_ID,
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

function openAiSseChunk(delta: Record<string, unknown>, finishReason: string | null): string {
  return (
    'data: ' +
    JSON.stringify({
      id: 'chatcmpl-ciw',
      object: 'chat.completion.chunk',
      created: 0,
      model: MODEL_ID,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) +
    '\n\n'
  );
}

const OPENAI_SSE =
  openAiSseChunk({ content: 'ok' }, null) + openAiSseChunk({}, 'stop') + 'data: [DONE]\n\n';

function anthEvent(type: string, payload: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

const ANTHROPIC_JSON = JSON.stringify({
  id: 'msg-ciw',
  type: 'message',
  role: 'assistant',
  model: MODEL_ID,
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});

const ANTHROPIC_SSE =
  anthEvent('message_start', { message: { usage: { input_tokens: 1 } } }) +
  anthEvent('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
  anthEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } }) +
  anthEvent('content_block_stop', { index: 0 }) +
  anthEvent('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }) +
  anthEvent('message_stop');

/* ── Raw-head parsing helpers (assert against literal wire bytes) ── */

function headOf(server: WireFixtureServer, i: number): string {
  expect(server.rawHeads.length, 'raw head capture aligns with captured requests').toBe(
    server.requests.length,
  );
  const head = server.rawHeads[i];
  if (head === undefined)
    throw new Error(`raw head ${i} not captured (heads=${server.rawHeads.length})`);
  return head;
}

function uaLinesOf(head: string): string[] {
  return head
    .split('\r\n')
    .slice(1)
    .filter((line) => /^user-agent:/i.test(line));
}

function uaValueOf(head: string): string | undefined {
  const lines = uaLinesOf(head);
  if (lines.length !== 1) return undefined;
  return lines[0]!.slice(lines[0]!.indexOf(':') + 1).trim();
}

function headerMapOf(head: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of head.split('\r\n').slice(1)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).toLowerCase();
    const value = line.slice(idx + 1).trim();
    map[name] = map[name] === undefined ? value : `${map[name]}, ${value}`;
  }
  return map;
}

function diffHeaderNames(a: Record<string, string>, b: Record<string, string>): string[] {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].filter((n) => a[n] !== b[n]).sort();
}

/* ── Config seeding + gateway drivers ── */

let server: WireFixtureServer;
let saveModel: ((event: unknown, payload: unknown) => Promise<unknown>) | null = null;

function textModel() {
  return { id: MODEL_ID, alias: 'M Text', capability: 'text' as const, enabled: true };
}

function oaiKey(id: string, apiKey: string, extra: Partial<ApiKeyEntry> = {}): ApiKeyEntry {
  return {
    id,
    name: id,
    protocol: 'openai-compatible',
    apiKey,
    baseUrl: `http://127.0.0.1:${server.port}`,
    models: [textModel()],
    ...extra,
  };
}

function antKey(id: string, apiKey: string, extra: Partial<ApiKeyEntry> = {}): ApiKeyEntry {
  return {
    id,
    name: id,
    protocol: 'anthropic-compatible',
    apiKey,
    baseUrl: `http://127.0.0.1:${server.port}`,
    models: [textModel()],
    ...extra,
  };
}

async function seedKeys(keys: ApiKeyEntry[]): Promise<void> {
  registerConfigIpc();
  const saveCall = handle.mock.calls.find((c) => c[0] === 'config:save-model');
  if (!saveCall) throw new Error('config:save-model handler not registered');
  const rawSave = saveCall[1] as (event: unknown, payload: unknown) => Promise<unknown>;
  const mainFrame = { isDestroyed: () => false };
  const mainEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  saveModel = (event: unknown, payload: unknown) => {
    const normalized =
      event && typeof event === 'object' && 'senderFrame' in (event as Record<string, unknown>)
        ? event
        : mainEvent;
    return rawSave(normalized, payload);
  };
  await saveModel(mainEvent, { keys });
}

type GenPayload = Parameters<typeof handleGenerateText>[0];

function genPayload(keyId: string): GenPayload {
  return {
    ref: { keyId, modelId: MODEL_ID },
    request: { model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] },
  };
}

async function genOnce(keyId: string): Promise<{ text: string }> {
  return (await handleGenerateText(genPayload(keyId))) as { text: string };
}

async function genStreamOnce(keyId: string): Promise<{ text: string }> {
  return (await handleGenerateTextStream(genPayload(keyId), undefined, () => {})) as {
    text: string;
  };
}

/* ── Console hygiene (secret-leak tripwire across every test) ── */

let consoleSink: string[] = [];
const CONSOLE_LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const;

beforeEach(async () => {
  _resetBreakerForTest();
  _setGatewayRetryPolicyForTest({ delaysMs: [] });
  handle.mockReset();
  _setModelConfigDirForTest(TEST_MODEL_DIR);
  rmBestEffort(TEST_MODEL_DIR);
  setClientIdentityVersionsForTest({ appVersion: TEST_APP_VERSION, piVersion: TEST_PI_VERSION });
  saveModel = null;

  server = new WireFixtureServer();
  server.requests.length = 0;
  server.rawHeads.length = 0;
  await server.start();

  consoleSink = [];
  for (const level of CONSOLE_LEVELS) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      consoleSink.push(
        args
          .map((a) => {
            if (typeof a === 'string') return a;
            try {
              return JSON.stringify(a);
            } catch {
              return String(a);
            }
          })
          .join(' '),
      );
    });
  }
});

afterEach(async () => {
  // Secret hygiene: nothing any test printed may carry key material.
  const allOutput = consoleSink.join('\n');
  for (const secret of SECRET_MATERIALS) {
    expect(allOutput, `console output must not leak ${secret.slice(0, 12)}…`).not.toContain(secret);
  }
  vi.restoreAllMocks();

  await server.close();
  _setGatewayRetryPolicyForTest(null);
  resetClientIdentityVersionsForTest();
  _setModelConfigDirForTest(null);
  rmBestEffort(TEST_MODEL_DIR);
});

/* ── CI-02: exact wire UA + only-the-UA-slot diff ── */

describe('CI-02 wire User-Agent per identity', () => {
  it('pi-default: wire UA is exactly the stock pi-ai adapter default format on both protocol paths (os.*-computed, no fabricated version)', async () => {
    await seedKeys([
      oaiKey('key-oai-pi', OAI_SHARED_KEY, { clientIdentity: 'pi-default' }),
      antKey('key-ant-pi', ANT_SHARED_KEY, { clientIdentity: 'pi-default' }),
    ]);

    const oai = await genOnce('key-oai-pi');
    expect(oai.text).toBe('ok');
    const oaiHead = headOf(server, 0);
    expect(uaLinesOf(oaiHead)).toHaveLength(1);
    expect(uaValueOf(oaiHead)).toBe(PI_DEFAULT_UA);
    expect(headerMapOf(oaiHead)['authorization']).toBe(`Bearer ${OAI_SHARED_KEY}`);

    const ant = await genOnce('key-ant-pi');
    expect(ant.text).toBe('ok');
    const antHead = headOf(server, 1);
    expect(uaLinesOf(antHead)).toHaveLength(1);
    expect(uaValueOf(antHead)).toBe(PI_DEFAULT_UA);
    const antMap = headerMapOf(antHead);
    expect(antMap['x-api-key']).toBe(ANT_SHARED_KEY);
    expect(antMap['anthropic-version']).toBe('2023-06-01');
  });

  it('closure: wire UA is the pinned-version Closure format on both protocol paths', async () => {
    await seedKeys([
      oaiKey('key-oai-cl', OAI_SHARED_KEY, { clientIdentity: 'closure' }),
      antKey('key-ant-cl', ANT_SHARED_KEY, { clientIdentity: 'closure' }),
    ]);

    const oai = await genOnce('key-oai-cl');
    expect(oai.text).toBe('ok');
    const oaiHead = headOf(server, 0);
    expect(uaLinesOf(oaiHead)).toHaveLength(1);
    expect(uaValueOf(oaiHead)).toBe(CLOSURE_UA);
    expect(headerMapOf(oaiHead)['authorization']).toBe(`Bearer ${OAI_SHARED_KEY}`);

    const ant = await genOnce('key-ant-cl');
    expect(ant.text).toBe('ok');
    const antHead = headOf(server, 1);
    expect(uaLinesOf(antHead)).toHaveLength(1);
    expect(uaValueOf(antHead)).toBe(CLOSURE_UA);
    const antMap = headerMapOf(antHead);
    expect(antMap['x-api-key']).toBe(ANT_SHARED_KEY);
    expect(antMap['anthropic-version']).toBe('2023-06-01');
  });

  it('ABSENT field (legacy key): zero injection on both paths — no pi/Closure identity, stock adapter default preserved', async () => {
    await seedKeys([oaiKey('key-oai-abs', OAI_SHARED_KEY), antKey('key-ant-abs', ANT_SHARED_KEY)]);

    const oai = await genOnce('key-oai-abs');
    expect(oai.text).toBe('ok');
    const oaiHead = headOf(server, 0);
    const oaiUa = uaValueOf(oaiHead);
    probe(`openai-absent UA=${JSON.stringify(uaLinesOf(oaiHead))}`);
    // Stock ai-SDK adapter default (pre-D3 wire bytes — see STOCK_OPENAI_UA_RE):
    // SDK's own UA family, no Closure injection, no fabricated Pi identity.
    expect(oaiUa, 'stock adapter default shape').toMatch(STOCK_OPENAI_UA_RE);
    expect(oaiUa).not.toBe(PI_DEFAULT_UA);
    expect(oaiUa!.startsWith('Closure/')).toBe(false);
    expect(headerMapOf(oaiHead)['authorization']).toBe(`Bearer ${OAI_SHARED_KEY}`);

    const ant = await genOnce('key-ant-abs');
    expect(ant.text).toBe('ok');
    const antHead = headOf(server, 1);
    probe(`anthropic-absent UA=${JSON.stringify(uaLinesOf(antHead))}`);
    // Hand-written postJson headers set no UA; the runtime default (`node`)
    // is the byte-stable stock wire — zero identity injection.
    expect(uaLinesOf(antHead)).toHaveLength(1);
    expect(uaValueOf(antHead)).toBe(STOCK_ANTHROPIC_UA);
    expect(uaValueOf(antHead)!.startsWith('pi (')).toBe(false);
    expect(uaValueOf(antHead)!.startsWith('Closure/')).toBe(false);
    expect(headerMapOf(antHead)['x-api-key']).toBe(ANT_SHARED_KEY);
  });

  it('selecting an identity changes ONLY the User-Agent slot (full wire header diff; Authorization byte-identical)', async () => {
    await seedKeys([
      oaiKey('key-oai-pi', OAI_SHARED_KEY, { clientIdentity: 'pi-default' }),
      oaiKey('key-oai-cl', OAI_SHARED_KEY, { clientIdentity: 'closure' }),
      oaiKey('key-oai-abs', OAI_SHARED_KEY),
      antKey('key-ant-pi', ANT_SHARED_KEY, { clientIdentity: 'pi-default' }),
      antKey('key-ant-cl', ANT_SHARED_KEY, { clientIdentity: 'closure' }),
      antKey('key-ant-abs', ANT_SHARED_KEY),
    ]);

    // Identical payloads across modes; the only per-key difference is the
    // identity (same apiKey → byte-identical Authorization).
    await genOnce('key-oai-pi');
    await genOnce('key-oai-cl');
    await genOnce('key-oai-abs');
    await genOnce('key-ant-pi');
    await genOnce('key-ant-cl');
    await genOnce('key-ant-abs');
    expect(server.requests).toHaveLength(6);

    const oaiMaps = [0, 1, 2].map((i) => headerMapOf(headOf(server, i)));
    const antMaps = [3, 4, 5].map((i) => headerMapOf(headOf(server, i)));

    // Authorization/protocol/body/host headers are identical across modes.
    expect(oaiMaps[0]!['authorization']).toBe(`Bearer ${OAI_SHARED_KEY}`);
    expect(antMaps[0]!['x-api-key']).toBe(ANT_SHARED_KEY);
    expect(antMaps[0]!['anthropic-version']).toBe('2023-06-01');
    expect(diffHeaderNames(oaiMaps[0]!, oaiMaps[1]!)).toEqual(['user-agent']);
    expect(diffHeaderNames(oaiMaps[2]!, oaiMaps[0]!)).toEqual(['user-agent']);
    expect(diffHeaderNames(oaiMaps[2]!, oaiMaps[1]!)).toEqual(['user-agent']);
    expect(diffHeaderNames(antMaps[0]!, antMaps[1]!)).toEqual(['user-agent']);
    expect(diffHeaderNames(antMaps[2]!, antMaps[0]!)).toEqual(['user-agent']);
    expect(diffHeaderNames(antMaps[2]!, antMaps[1]!)).toEqual(['user-agent']);
  });
});

/* ── CI-03: nonstream + streaming wire on both adapters, native-lane seam ── */

describe('CI-03 call-path coverage', () => {
  const EXPECTED_UA: Record<string, string> = {
    'key-oai-pi': PI_DEFAULT_UA,
    'key-oai-cl': CLOSURE_UA,
    'key-oai-abs': 'stock-openai-default',
    'key-ant-pi': PI_DEFAULT_UA,
    'key-ant-cl': CLOSURE_UA,
    'key-ant-abs': 'stock-node-runtime',
  };

  async function seedSix(): Promise<void> {
    await seedKeys([
      oaiKey('key-oai-pi', OAI_SHARED_KEY, { clientIdentity: 'pi-default' }),
      oaiKey('key-oai-cl', OAI_SHARED_KEY, { clientIdentity: 'closure' }),
      oaiKey('key-oai-abs', OAI_SHARED_KEY),
      antKey('key-ant-pi', ANT_SHARED_KEY, { clientIdentity: 'pi-default' }),
      antKey('key-ant-cl', ANT_SHARED_KEY, { clientIdentity: 'closure' }),
      antKey('key-ant-abs', ANT_SHARED_KEY),
    ]);
  }

  function assertUa(i: number, keyId: string): void {
    const head = headOf(server, i);
    expect(uaLinesOf(head)).toHaveLength(1);
    const ua = uaValueOf(head)!;
    const expected = EXPECTED_UA[keyId]!;
    if (expected === 'stock-openai-default') {
      expect(ua).toMatch(STOCK_OPENAI_UA_RE);
    } else if (expected === 'stock-node-runtime') {
      expect(ua).toBe(STOCK_ANTHROPIC_UA);
    } else {
      expect(ua).toBe(expected);
    }
  }

  it('generateText (nonstream JSON): both adapters capture the expected UA per identity per protocol', async () => {
    await seedSix();
    const keyIds = [
      'key-oai-pi',
      'key-oai-cl',
      'key-oai-abs',
      'key-ant-pi',
      'key-ant-cl',
      'key-ant-abs',
    ];
    for (let i = 0; i < keyIds.length; i += 1) {
      const keyId = keyIds[i]!;
      const result = await genOnce(keyId);
      expect(result.text).toBe('ok');
      if (keyId === 'key-ant-abs') {
        // zero injection: stock runtime default, no identity
        expect(uaLinesOf(headOf(server, i))).toHaveLength(1);
        expect(uaValueOf(headOf(server, i))).toBe(STOCK_ANTHROPIC_UA);
      } else {
        assertUa(i, keyId);
      }
    }
  });

  it('generateTextStream (SSE): both adapters capture the expected UA per identity per protocol', async () => {
    await seedSix();
    const keyIds = [
      'key-oai-pi',
      'key-oai-cl',
      'key-oai-abs',
      'key-ant-pi',
      'key-ant-cl',
      'key-ant-abs',
    ];
    for (let i = 0; i < keyIds.length; i += 1) {
      const keyId = keyIds[i]!;
      const result = await genStreamOnce(keyId);
      expect(result.text).toBe('ok');
      const head = headOf(server, i);
      probe(`stream ${keyId} UA=${JSON.stringify(uaLinesOf(head))}`);
      if (keyId === 'key-ant-abs') {
        // zero injection: stock runtime default, no identity
        expect(uaLinesOf(head)).toHaveLength(1);
        expect(uaValueOf(head)).toBe(STOCK_ANTHROPIC_UA);
      } else {
        expect(uaLinesOf(head)).toHaveLength(1);
        const ua = uaValueOf(head)!;
        const expected = EXPECTED_UA[keyId]!;
        if (expected === 'stock-openai-default') {
          expect(ua).toMatch(STOCK_OPENAI_UA_RE);
        } else {
          expect(ua).toBe(expected);
        }
      }
    }
  });

  it('native lane: ::bg / ::fb<hash> provider ids reduce to the same key config; dialogue and child/summary lanes resolve the same clientUserAgent', async () => {
    await seedKeys([oaiKey('key-native', 'sk-ciw-legacy', { clientIdentity: 'pi-default' })]);
    // The native modelsGateway funnels BOTH the dialogue lane and the ::bg twin
    // (child/summary lane) through buildPayload → realKeyIdOf(providerId) → the
    // same handleGenerateText → resolveModel seam. Reduction first:
    expect(realKeyIdOf('key-native')).toBe('key-native');
    expect(realKeyIdOf('key-native::bg')).toBe('key-native');
    expect(realKeyIdOf('key-native::fb1a2b3c4d')).toBe('key-native');
    // Then the seam both lanes resolve through:
    const config = readModelConfigFromDisk();
    const dialogue = resolveModel({ keyId: realKeyIdOf('key-native'), modelId: MODEL_ID }, config);
    const background = resolveModel(
      { keyId: realKeyIdOf('key-native::bg'), modelId: MODEL_ID },
      config,
    );
    expect(dialogue.clientUserAgent).toBe(PI_DEFAULT_UA);
    expect(background.clientUserAgent).toBe(PI_DEFAULT_UA);
  });
});

/* ── CI-04: explicit custom user-agent overrides the selected identity ── */

describe('CI-04 custom User-Agent override', () => {
  it("explicit customHeaders {'User-Agent': x} overrides the closure identity; exactly one UA line; auth/protocol headers unchanged", async () => {
    const custom = 'ClosureCustom-Pascal/7';
    await seedKeys([
      oaiKey('key-oai-ua-p', OAI_SHARED_KEY, {
        clientIdentity: 'closure',
        customHeaders: { 'User-Agent': custom },
      }),
      antKey('key-ant-ua-p', ANT_SHARED_KEY, {
        clientIdentity: 'closure',
        customHeaders: { 'User-Agent': custom },
      }),
    ]);

    const oai = await genOnce('key-oai-ua-p');
    expect(oai.text).toBe('ok');
    const oaiHead = headOf(server, 0);
    expect(uaLinesOf(oaiHead)).toHaveLength(1);
    expect(uaValueOf(oaiHead)).toBe(custom);
    expect(headerMapOf(oaiHead)['authorization']).toBe(`Bearer ${OAI_SHARED_KEY}`);
    expect(headerMapOf(oaiHead)['content-type']).toBe('application/json');

    const ant = await genOnce('key-ant-ua-p');
    expect(ant.text).toBe('ok');
    const antHead = headOf(server, 1);
    expect(uaLinesOf(antHead)).toHaveLength(1);
    expect(uaValueOf(antHead)).toBe(custom);
    const antMap = headerMapOf(antHead);
    expect(antMap['x-api-key']).toBe(ANT_SHARED_KEY);
    expect(antMap['anthropic-version']).toBe('2023-06-01');
    expect(antMap['content-type']).toBe('application/json');
  });

  it("explicit customHeaders {'user-agent': x} (lowercase) overrides the pi-default identity; single UA line; auth unchanged", async () => {
    const custom = 'ClosureCustom-Kebab/8';
    await seedKeys([
      oaiKey('key-oai-ua-k', OAI_SHARED_KEY, {
        clientIdentity: 'pi-default',
        customHeaders: { 'user-agent': custom },
      }),
      antKey('key-ant-ua-k', ANT_SHARED_KEY, {
        clientIdentity: 'pi-default',
        customHeaders: { 'user-agent': custom },
      }),
    ]);

    const oai = await genOnce('key-oai-ua-k');
    expect(oai.text).toBe('ok');
    const oaiHead = headOf(server, 0);
    expect(uaLinesOf(oaiHead)).toHaveLength(1);
    expect(uaValueOf(oaiHead)).toBe(custom);
    expect(headerMapOf(oaiHead)['authorization']).toBe(`Bearer ${OAI_SHARED_KEY}`);

    const ant = await genOnce('key-ant-ua-k');
    expect(ant.text).toBe('ok');
    const antHead = headOf(server, 1);
    expect(uaLinesOf(antHead)).toHaveLength(1);
    expect(uaValueOf(antHead)).toBe(custom);
    expect(headerMapOf(antHead)['x-api-key']).toBe(ANT_SHARED_KEY);
  });
});

/* ── CI-05: concurrency, fallback, config reopen ── */

describe('CI-05 isolation across connections and config changes', () => {
  it('two connections with different identities used concurrently: each request carries its own identity (no cross-contamination)', async () => {
    await seedKeys([
      oaiKey('key-con-a', 'sk-ciw-con-a', { clientIdentity: 'pi-default' }),
      oaiKey('key-con-b', 'sk-ciw-con-b', { clientIdentity: 'closure' }),
    ]);

    server.hold = true;
    const first = genOnce('key-con-a');
    const second = genOnce('key-con-b');
    await server.waitForRequests(2);
    server.releaseHeld();
    server.hold = false;

    const [a, b] = await Promise.all([first, second]);
    expect(a.text).toBe('ok');
    expect(b.text).toBe('ok');
    expect(server.requests).toHaveLength(2);

    const byAuth = new Map(server.requests.map((r) => [r.headers['authorization'], r]));
    const reqA = byAuth.get('Bearer sk-ciw-con-a');
    const reqB = byAuth.get('Bearer sk-ciw-con-b');
    expect(reqA, 'request for key-con-a arrived').toBeDefined();
    expect(reqB, 'request for key-con-b arrived').toBeDefined();
    const headA = headOf(server, server.requests.indexOf(reqA!));
    const headB = headOf(server, server.requests.indexOf(reqB!));
    expect(uaValueOf(headA)).toBe(PI_DEFAULT_UA);
    expect(uaValueOf(headB)).toBe(CLOSURE_UA);
  });

  it('fallback switch carries the fallback connection identity, never the primary’s', async () => {
    await seedKeys([
      oaiKey('key-fb-a', 'sk-ciw-fb-a', { clientIdentity: 'pi-default' }),
      oaiKey('key-fb-b', 'sk-ciw-fb-b', { clientIdentity: 'closure' }),
    ]);
    // Primary connection answers 502 (retryable → its own 2 attempts, both
    // carrying the primary identity); the fallback entry resolves key-fb-b
    // through the same resolveModel seam and must carry key-fb-b's identity.
    server.statusFor = (r) =>
      r.headers['authorization'] === 'Bearer sk-ciw-fb-a' ? { status: 502 } : null;

    const fallbackEvents: unknown[] = [];
    const result = (await handleGenerateText(
      {
        ref: { keyId: 'key-fb-a', modelId: MODEL_ID },
        request: { model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] },
        fallbacks: [{ ref: { keyId: 'key-fb-b', modelId: MODEL_ID } }],
      },
      undefined,
      (e) => {
        fallbackEvents.push(e);
      },
    )) as { text: string };
    expect(result.text).toBe('ok');

    // One physical primary attempt + one successful fallback attempt; no implicit transport retry.
    expect(server.requests).toHaveLength(2);
    const uas = server.requests.map((_, i) => uaValueOf(headOf(server, i)));
    expect(uas[0]).toBe(PI_DEFAULT_UA);
    expect(uas[1]).toBe(CLOSURE_UA);
    // All primary-attempt traffic stayed under the primary identity — no
    // request was ever re-sent under the other identity before the switch.
    const primaryAuths = server.requests.filter(
      (r) => r.headers['authorization'] === 'Bearer sk-ciw-fb-a',
    );
    expect(primaryAuths).toHaveLength(1);
    for (const r of primaryAuths) {
      expect(uaValueOf(headOf(server, server.requests.indexOf(r)))).toBe(PI_DEFAULT_UA);
    }
    const switched = fallbackEvents.filter(
      (e) => (e as { to?: { keyId?: string } }).to?.keyId === 'key-fb-b',
    );
    expect(switched.length).toBeGreaterThanOrEqual(1);
  });

  it('config reopen: in-flight request keeps its resolved identity; the next request carries the new mode; the switch itself issues no traffic', async () => {
    await seedKeys([oaiKey('key-reopen', 'sk-ciw-reopen', { clientIdentity: 'closure' })]);

    server.hold = true;
    const inFlight = genOnce('key-reopen');
    await server.waitForRequests(1);
    expect(server.requests).toHaveLength(1);

    // Rewrite the key with the other identity while the request is in flight.
    await saveModel!(
      {},
      { keys: [oaiKey('key-reopen', 'sk-ciw-reopen', { clientIdentity: 'pi-default' })] },
    );
    // The switch is a pure config write: no extra request was issued by it.
    expect(server.requests).toHaveLength(1);

    server.releaseHeld();
    server.hold = false;
    const first = await inFlight;
    expect(first.text).toBe('ok');
    // In-flight bytes were captured before the switch: old identity.
    expect(uaValueOf(headOf(server, 0))).toBe(CLOSURE_UA);

    const second = await genOnce('key-reopen');
    expect(second.text).toBe('ok');
    expect(uaValueOf(headOf(server, 1))).toBe(PI_DEFAULT_UA);
    expect(server.requests).toHaveLength(2);
  });
});

/* ── CI-06: read-side legacy compatibility + CLI rejection ── */

describe('CI-06 read side', () => {
  it('legacy key file without clientIdentity parses, keeps customHeaders, resolves with zero injection (clientUserAgent ABSENT) and a stock wire', async () => {
    await seedKeys([
      oaiKey('key-legacy', 'sk-ciw-legacy', {
        clientIdentity: 'closure', // stripped below to fabricate a true legacy file
        customHeaders: { 'X-Tag': 'legacy-keep' },
      }),
    ]);

    // Build the legacy file from the app's OWN write format: delete just the
    // clientIdentity line, leave every other byte untouched.
    const keyFile = path.join(TEST_MODEL_DIR, 'keys', 'key-legacy.yaml');
    const written = readFileSync(keyFile, 'utf8');
    expect(written).toContain('clientIdentity: closure');
    writeFileSync(keyFile, written.replace(/^clientIdentity:.*$\r?\n?/m, ''));

    const config = readModelConfigFromDisk();
    expect(modelConfigSchema.safeParse(config).success).toBe(true);
    const key = config.keys.find((k) => k.id === 'key-legacy');
    expect(key, 'legacy key still parses').toBeDefined();
    expect('clientIdentity' in key!).toBe(false);
    expect(key!.customHeaders).toEqual({ 'X-Tag': 'legacy-keep' });

    const resolved = resolveModel({ keyId: 'key-legacy', modelId: MODEL_ID }, config);
    expect('clientUserAgent' in resolved).toBe(false);

    // Wire stays stock (zero injection) for the legacy key.
    const result = await genOnce('key-legacy');
    expect(result.text).toBe('ok');
    const head = headOf(server, 0);
    const ua = uaValueOf(head);
    expect(ua).toMatch(STOCK_OPENAI_UA_RE);
    expect(ua!.startsWith('pi (')).toBe(false);
    expect(ua!.startsWith('Closure/')).toBe(false);
    expect(headerMapOf(head)['x-tag']).toBe('legacy-keep');
  });

  it("clientIdentity on an antigravity-cli key is REJECTED by the schema (parse error path ['clientIdentity'])", async () => {
    const cliBase = {
      id: 'key-cli-bad',
      name: 'CLI bad',
      protocol: 'antigravity-cli' as const,
      cliExecutable: 'C:\\agy\\bin\\agy.exe',
      models: [textModel()],
    };
    // Control: the same CLI key WITHOUT clientIdentity parses.
    const control = apiKeyEntrySchema.safeParse(cliBase);
    expect(control.success).toBe(true);

    const rejected = apiKeyEntrySchema.safeParse({ ...cliBase, clientIdentity: 'closure' });
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      const paths = rejected.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('clientIdentity');
    }
  });

  it('belt: hand-edited CLI key file carrying clientIdentity never yields clientUserAgent at resolveModel (protocol gate)', async () => {
    await seedKeys([
      {
        id: 'key-cli-belt',
        name: 'CLI belt',
        protocol: 'antigravity-cli',
        apiKey: '',
        cliExecutable: 'C:\\agy\\bin\\agy.exe',
        models: [textModel()],
      },
    ]);
    // Hand-edit the disk file (the lenient reader accepts the value — the gate
    // under test is resolveModel's protocol check, not the reader).
    const keyFile = path.join(TEST_MODEL_DIR, 'keys', 'key-cli-belt.yaml');
    writeFileSync(keyFile, `${readFileSync(keyFile, 'utf8')}clientIdentity: closure\n`);

    const config = readModelConfigFromDisk();
    const key = config.keys.find((k) => k.id === 'key-cli-belt');
    expect(key, 'CLI key parses from disk').toBeDefined();
    expect(key!.clientIdentity).toBe('closure'); // lenient read keeps the value…

    const resolved = resolveModel({ keyId: 'key-cli-belt', modelId: MODEL_ID }, config);
    expect(resolved.protocol).toBe('antigravity-cli');
    expect('clientUserAgent' in resolved).toBe(false); // …but the gate never attaches it
  });
});

/* ── No-auth-switch ── */

describe('no auth-failure identity switching', () => {
  it('401 fixture: no retry, no identity switch — exactly one request, same identity UA', async () => {
    await seedKeys([oaiKey('key-auth-401', 'sk-ciw-auth-401', { clientIdentity: 'closure' })]);
    server.statusFor = () => ({
      status: 401,
      body: JSON.stringify({ error: { message: 'fixture bad key' } }),
    });

    let err: unknown;
    try {
      await genOnce('key-auth-401');
      throw new Error('expected rejection');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProtocolHttpError);
    expect((err as ProtocolHttpError).status).toBe(401);
    // Error diagnostics carry no key material.
    expect(String((err as Error).message)).not.toContain('sk-ciw-auth-401');
    expect(String((err as ProtocolHttpError).bodyExcerpt ?? '')).not.toContain('sk-ciw-auth-401');

    // 401 is not retryable: single attempt, closure identity, no re-send under
    // any other identity.
    expect(server.requests).toHaveLength(1);
    expect(uaValueOf(headOf(server, 0))).toBe(CLOSURE_UA);
  });

  it('429 fixture: one dispatch per explicit request; an explicit retry retains the SAME identity UA', async () => {
    await seedKeys([antKey('key-auth-429', 'sk-ciw-auth-429', { clientIdentity: 'pi-default' })]);
    server.statusFor = () => ({
      status: 429,
      body: JSON.stringify({ error: { message: 'fixture rate limited' } }),
    });

    await expect(genOnce('key-auth-429')).rejects.toThrow();
    expect(server.requests).toHaveLength(1);
    await expect(genOnce('key-auth-429')).rejects.toThrow();

    // Two explicit requests keep the same identity; the stock carrier does not add a hidden retry. All use the SAME
    // identity, none under the other.
    expect(server.requests).toHaveLength(2);
    for (let i = 0; i < server.requests.length; i += 1) {
      const head = headOf(server, i);
      expect(uaLinesOf(head)).toHaveLength(1);
      expect(uaValueOf(head)).toBe(PI_DEFAULT_UA);
    }
    expect(uaValueOf(headOf(server, 0))).toBe(
      uaValueOf(headOf(server, server.requests.length - 1)),
    );
  });
});
