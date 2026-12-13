import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import {
  qualifyCodexProtocolSchemas,
  type CodexProtocolSchemas,
} from '@closure/model-protocols/codex-cli';
import type { CliGenerationMessage } from '@closure/shared-contracts';
import { CodexStdioConnection } from '../main/runtime/cliBridge/codex/process';
import { freezeCodexOriginalImages } from '../main/runtime/cliBridge/codex/originalImages';

const data = Buffer.alloc(8 * 1024 * 1024).toString('base64');
const url = `data:image/png;base64,${data}`;
const messages: readonly CliGenerationMessage[] = [
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Frozen author text 中文' },
      { type: 'image', image: { mimeType: 'image/png', b64Json: data } },
    ],
  },
];
const input = [
  { type: 'text', text: 'Frozen author text 中文' },
  { type: 'image', url, detail: 'original' },
];
const echo = (method = 'item/started', change?: (value: Record<string, unknown>) => void) => {
  const frame = {
    method,
    params: {
      threadId: 'thread',
      turnId: 'turn',
      startedAtMs: 1,
      item: { id: 'user-item', type: 'userMessage', content: structuredClone(input) },
    },
  };
  change?.(frame as Record<string, unknown>);
  return frame;
};
const window = () => {
  const value = freezeCodexOriginalImages(messages).echo('thread', input)!;
  value.observe({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'turn' } } });
  return value;
};
describe('finite original-image echo proof', () => {
  it('allows exactly one started/completed pair and preserves original strings', () => {
    const value = window(),
      before = structuredClone(input);
    for (const method of ['item/started', 'item/completed'])
      expect(value.accept(echo(method), Buffer.byteLength(JSON.stringify(echo(method))))).toBe(
        true,
      );
    expect(value.accept(echo(), 12_000_000)).toBe(false);
    expect(input).toEqual(before);
    expect(value.maxFrameBytes).toBeLessThan(12 * 1024 * 1024);
  });
  it.each([
    'foreign-thread',
    'foreign-turn',
    'wrong-image',
    'wrong-mime',
    'extra-image',
    'missing-image',
    'wrong-detail',
    'changed-text',
    'large-metadata',
    'unknown-key',
    'unknown-param-key',
    'unknown-top-key',
    'wrong-item',
    'wrong-method',
    'request-id',
    'item-id',
    'too-large',
  ])('rejects %s without borrowing the image window', (kind) => {
    const value = window(),
      frame = echo() as Record<string, unknown>,
      params = frame.params as Record<string, unknown>;
    const item = params.item as Record<string, unknown>,
      content = item.content as Record<string, unknown>[];
    if (kind === 'foreign-thread') params.threadId = 'foreign';
    if (kind === 'foreign-turn') params.turnId = 'foreign';
    if (kind === 'wrong-image') content[1].url = url.replace('base64,A', 'base64,B');
    if (kind === 'wrong-mime') content[1].url = url.replace('image/png', 'image/jpeg');
    if (kind === 'extra-image') content.push(content[1]);
    if (kind === 'missing-image') content.pop();
    if (kind === 'wrong-detail') content[1].detail = 'high';
    if (kind === 'changed-text') content[0].text = 'different';
    if (kind === 'large-metadata') content[0].text = 'x'.repeat(20_000);
    if (kind === 'unknown-key') item.toolArguments = { payload: 'unqualified' };
    if (kind === 'unknown-param-key') params.toolArguments = 'unqualified';
    if (kind === 'unknown-top-key') frame.toolArguments = 'unqualified';
    if (kind === 'wrong-item') item.type = 'dynamicToolCall';
    if (kind === 'wrong-method') frame.method = 'item/tool/call';
    if (kind === 'request-id') frame.id = 'unsolicited';
    if (kind === 'item-id') item.id = 'x'.repeat(257);
    expect(
      value.accept(
        frame as ReturnType<typeof echo>,
        kind === 'too-large' ? value.maxFrameBytes + 1 : 11_000_000,
      ),
    ).toBe(false);
  });
  it('revokes terminal, cancellation/close and replaced epochs permanently', () => {
    for (const terminal of [false, true]) {
      const value = window();
      if (terminal)
        value.observe({
          method: 'turn/completed',
          params: { threadId: 'thread', turn: { id: 'turn' } },
        });
      else value.revoke();
      value.observe({
        method: 'turn/started',
        params: { threadId: 'thread', turn: { id: 'turn' } },
      });
      expect(value.accept(echo(), 11_000_000)).toBe(false);
    }
    const value = window();
    value.observe({
      method: 'turn/started',
      params: { threadId: 'thread', turn: { id: 'new-turn' } },
    });
    expect(value.accept(echo(), 11_000_000)).toBe(false);
  });
  it('refuses unknown, missing, additional and noncanonical originals before a window exists', () => {
    const originals = freezeCodexOriginalImages(messages);
    expect(() => originals.echo('thread', [...input, input[1]])).toThrow(
      'codex-original-image-echo-input-invalid',
    );
    expect(() =>
      originals.echo('thread', [
        { type: 'image', url: 'https://example.invalid/image', detail: 'original' },
      ]),
    ).toThrow('codex-original-image-echo-input-invalid');
    expect(() =>
      freezeCodexOriginalImages([
        {
          role: 'tool',
          toolCallId: 'call',
          content: '',
          parts: [{ type: 'image', mimeType: 'text/plain', data: 'AA==' }],
        },
      ]),
    ).toThrow('codex-original-image-invalid');
    expect(() =>
      freezeCodexOriginalImages([
        {
          role: 'user',
          content: [{ type: 'image', image: { mimeType: 'image/png', b64Json: 'AB==' } }],
        },
      ]),
    ).toThrow('codex-original-image-invalid');
    expect(() => freezeCodexOriginalImages([...messages, ...messages])).toThrow(
      'codex-original-image-limit-exceeded',
    );
    expect(() =>
      freezeCodexOriginalImages([
        {
          role: 'user',
          content: Array.from({ length: 9 }, () => ({
            type: 'image' as const,
            image: { mimeType: 'image/png', b64Json: 'AA==' },
          })),
        },
      ]),
    ).toThrow('codex-original-image-limit-exceeded');
  });
  it.each(['missing-detail', 'missing-original'])(
    'refuses a public schema with %s before any input',
    (kind) => {
      const schemas = JSON.parse(
        readFileSync(path.resolve('test/fixtures/codexContractSchemas.json'), 'utf8'),
      ) as CodexProtocolSchemas;
      const definitions = (
        schemas['ClientRequest.json'] as { definitions: Record<string, unknown> }
      ).definitions;
      if (kind === 'missing-original')
        (definitions.ImageDetail as { enum: string[] }).enum = ['auto', 'low', 'high'];
      else {
        const userInput = definitions.UserInput as {
          oneOf: { properties: Record<string, unknown> }[];
        };
        for (const branch of userInput.oneOf) delete branch.properties.detail;
      }
      expect(() => qualifyCodexProtocolSchemas(schemas)).toThrow(
        'codex-protocol-incompatible|contract=client-method|field=turn/start.input',
      );
    },
  );
});

const connections: CodexStdioConnection[] = [];
afterEach(async () => {
  while (connections.length) {
    const rpc = connections.pop()!;
    await rpc.close();
    if (rpc.pid !== undefined) expect(() => process.kill(rpc.pid!, 0)).toThrow();
  }
});
describe('owned stdio original-image frame boundary', () => {
  it.each(['valid', 'no-window', 'wrong-image', 'late'])(
    '%s keeps exact finite frame admission and owned cleanup',
    async (scenario) => {
      const fixture = path.resolve('test/fixtures/codexOriginalEchoServer.mjs');
      const rpc = new CodexStdioConnection(
        { executable: process.execPath, command: process.execPath, prefix: [fixture, scenario] },
        [],
        process.cwd(),
        { ELECTRON_RUN_AS_NODE: '1' },
      );
      connections.push(rpc);
      if (scenario !== 'no-window')
        rpc.expectOriginalImageEcho(freezeCodexOriginalImages(messages).echo('thread', input));
      const closed = new Promise<Error>((resolve) => rpc.onClose(resolve));
      const finished = new Promise<void>((resolve) =>
        rpc.subscribe((frame) => {
          if ('method' in frame && frame.method === 'turn/completed') resolve();
        }),
      );
      const running = rpc.request('turn/start', { threadId: 'thread', input });
      if (scenario === 'valid') {
        await expect(running).resolves.toEqual({ turn: { id: 'turn' } });
        await finished;
        await rpc.close();
        expect(() => rpc.expectOriginalImageEcho(window())).toThrow('codex-process-exited');
      } else if (scenario === 'late') {
        await running;
        await finished;
        expect((await closed).message).toBe('codex-protocol-frame-too-large');
      } else await expect(running).rejects.toThrow('codex-protocol-frame-too-large');
    },
    20_000,
  );
  it.each(['cancel', 'timeout'])(
    '%s revokes capacity before an abandoned late echo',
    async (scenario) => {
      const fixture = path.resolve('test/fixtures/codexOriginalEchoServer.mjs'),
        controller = new AbortController();
      const rpc = new CodexStdioConnection(
        { executable: process.execPath, command: process.execPath, prefix: [fixture, scenario] },
        [],
        process.cwd(),
        { ELECTRON_RUN_AS_NODE: '1' },
        scenario === 'timeout' ? 10 : undefined,
      );
      connections.push(rpc);
      rpc.expectOriginalImageEcho(freezeCodexOriginalImages(messages).echo('thread', input));
      const failed = new Promise<Error>((resolve) => rpc.onClose(resolve));
      rpc.subscribe((frame) => {
        if (scenario === 'cancel' && 'method' in frame && frame.method === 'turn/started')
          controller.abort();
      });
      await expect(
        rpc.request('turn/start', { threadId: 'thread', input }, controller.signal),
      ).rejects.toMatchObject(
        scenario === 'cancel' ? { name: 'AbortError' } : { code: 'codex-rpc-timeout' },
      );
      expect((await failed).message).toBe('codex-protocol-frame-too-large');
    },
    20_000,
  );
});
