import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type {
  CliPreparedTurn,
  CliTurnCallbacks,
  CliTurnInput,
  ThinkingControl,
} from '@closure/shared-contracts';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import {
  createClaudeProfile,
  resolveClaudeExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { OwnedClaudeProcesses } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import { createClaudeTurn, loadClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import {
  api,
  cleanup,
  type FixtureResponse,
  type RequestBody,
} from './claudeCodeCliQualificationFixture';

const enabled = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1';
const receipts: Record<string, unknown>[] = [];
const report =
  '# Owned book report\n\n## Structure\n\nA witnessed choice closes the owned fixture.';
const proof = { version: 1 as const, source: 'decon-p5-book-reading' as const };
const callbacks = (): CliTurnCallbacks => ({
  onDelta: vi.fn(),
  onVisibleRound: vi.fn(),
  onUsage: vi.fn(),
  onAssistant: vi.fn(async () => []),
});
afterAll(async () => {
  if (!enabled) return;
  const directory = 'tmp-profiles/claude-loopback/p5-markdown-allocation-20261017';
  const target = process.env.CLOSURE_P5_RECEIPT ?? directory + '/prepared-sdk-receipts.json';
  if (path.dirname(path.resolve(target)) !== path.resolve(directory))
    throw new Error('owned-receipt-path-mismatch');
  await writeFile(
    target,
    JSON.stringify(
      {
        scope:
          'Synthetic isolated settings and loopback; actual installed SDK/CLI; no historical wire claim',
        receipts,
      },
      null,
      2,
    ) + '\n',
  );
});
async function fixture(
  plan: readonly FixtureResponse[] = [{ text: report, stopReason: 'end_turn' }],
  suppliedRemote?: Pick<Awaited<ReturnType<typeof api>>, 'url' | 'requests'>,
) {
  const remote = suppliedRemote ?? (await api('text', undefined, plan));
  const root = await mkdtemp(path.join(tmpdir(), 'closure-p5-markdown-prepared-'));
  const settings = path.join(root, 'settings.json');
  const data = {
    env: { ANTHROPIC_BASE_URL: remote.url, ANTHROPIC_API_KEY: 'owned-p5-loopback-key' },
  };
  await writeFile(settings, JSON.stringify(data));
  const executable = await resolveClaudeExecutable();
  if (!executable) throw new Error('installed-claude-missing');
  const sdk = await loadClaudeSdk(),
    children = new Set<ChildProcess>();
  const profiles: Awaited<ReturnType<typeof createClaudeProfile>>[] = [];
  const adapter = createClaudeCodeCliAdapter({
    createProfile: async (reference) => {
      const p = await createClaudeProfile(reference, { home: root, env: {} });
      profiles.push(p);
      return p;
    },
    createProcesses: () => {
      const owned = new OwnedClaudeProcesses(),
        spawn = owned.spawn;
      owned.spawn = (value) => {
        const child = spawn(value);
        children.add(child as ChildProcess);
        return child;
      };
      return owned;
    },
    loadSdk: async () => ({
      ...sdk,
      query: (args) => {
        const spawn = args.options!.spawnClaudeCodeProcess!;
        return sdk.query({
          ...args,
          options: {
            ...args.options,
            spawnClaudeCodeProcess: (value) => {
              const child = spawn(value);
              children.add(child as ChildProcess);
              return child;
            },
          },
        });
      },
    }),
  });
  let lease: CliPreparedTurn | undefined;
  const prepare = async (modelId = 'haiku') => {
    lease = await adapter.prepareTurn!({
      protocol: 'claude-code-cli',
      executable,
      configRef: settings,
      modelId,
    });
    return lease;
  };
  const input = (extra: Partial<CliTurnInput> = {}): CliTurnInput => ({
    protocol: 'claude-code-cli',
    executable,
    configRef: settings,
    keyId: 'owned-p5',
    modelId: 'haiku',
    projectPath: root,
    sessionId: 'owned-p5-session',
    requestId: 'owned-p5-request',
    mode: 'text-only',
    system: 'Owned Markdown book-reading fixture. No real service.',
    messages: [{ role: 'user', content: 'An owned witnessed choice.' }],
    tools: [],
    thinking: { level: 'auto' },
    generation: { thinking: { level: 'auto' } },
    markdownOutputAllocation: proof,
    maxOutputTokens: 8192,
    maxRounds: 1,
    budget: {
      mode: 'cli-observed',
      maxVisibleRounds: 1,
      deadlineMs: Date.now() + 30000,
      reservationTokens: 65536,
    },
    nativeReference: {
      conversationId: 'owned-p5',
      taskId: 'owned-task',
      attemptId: 'owned-attempt',
      originalRequestId: 'owned-p5-request',
    },
    signal: new AbortController().signal,
    ...extra,
  });
  cleanup.push(async () => {
    await lease?.close();
    for (const p of profiles) {
      await p.close();
      await expect(access(p.cwd)).rejects.toThrow();
    }
    for (const child of children)
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    receipts.push({
      wire: remote.requests.map((request) => ({
        model: request.model,
        max_tokens: request.max_tokens,
        thinking: request.thinking,
        output_config: request.output_config,
        tools: request.tools?.map((tool) => tool.name) ?? [],
      })),
      processes: [...children].map((child) => ({
        pid: child.pid,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      })),
    });
    if (
      path.dirname(root) !== tmpdir() ||
      !path.basename(root).startsWith('closure-p5-markdown-prepared-')
    )
      throw new Error('owned-fixture-root-mismatch');
    await rm(root, { recursive: true, force: true });
  });
  return { remote, root, settings, data, prepare, input };
}

async function allocationSensitiveRemote() {
  const requests: RequestBody[] = [];
  const responseIds: string[] = [];
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8');
    let text = '';
    for await (const part of request) text += part;
    if (!request.url?.includes('/messages') || request.url.includes('count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"input_tokens":10}');
      return;
    }
    const body = JSON.parse(text) as RequestBody;
    requests.push(body);
    if (requests.length > 2) {
      response.writeHead(409);
      response.end('owned response plan exhausted');
      return;
    }
    const dominates =
      body.thinking?.type !== 'disabled' &&
      (body.thinking?.budget_tokens ?? Infinity) > Math.floor((body.max_tokens ?? 0) / 4);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, fields: object) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    const responseId = 'owned-allocation-response-' + requests.length;
    responseIds.push(responseId);
    event('message_start', {
      message: {
        id: responseId,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 10,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', {
      index: 0,
      delta: { type: 'text_delta', text: dominates ? 'Owned incomplete report.' : report },
    });
    event('content_block_stop', { index: 0 });
    event('message_delta', {
      delta: { stop_reason: dominates ? 'max_tokens' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 6 },
    });
    event('message_stop', {});
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('owned-loopback-address');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${address.port}`, requests, responseIds };
}

describe.runIf(enabled)('prepared installed SDK P5 Markdown allocation', () => {
  it('completes under the original cap/bound for a controlled allocation-sensitive provider while ordinary auto still refuses', async () => {
    for (const qualified of [false, true]) {
      const remote = await allocationSensitiveRemote(),
        f = await fixture(undefined, remote),
        lease = await f.prepare(),
        observed = callbacks();
      const running = lease.run(
        f.input({ markdownOutputAllocation: qualified ? proof : undefined }),
        observed,
      );
      if (qualified) {
        const result = await running;
        expect(result.text).toBe(report);
        expect(remote.requests).toHaveLength(1);
        expect(remote.requests[0].thinking).toEqual({ type: 'disabled' });
        expect(observed.onVisibleRound).toHaveBeenCalledTimes(1);
        receipts.push({
          case: 'allocation-sensitive-qualified',
          actualInternalHttpCount: remote.requests.length,
          responseIds: remote.responseIds,
          usage: result.usage,
          usageComplete: result.usageComplete,
        });
      } else {
        const failure = await running.then(
          () => {
            throw new Error('expected fixture provider rejection after continued output');
          },
          (error: unknown) => error,
        );
        expect(failure).toMatchObject({ usageComplete: false, usage: { totalTokens: 32 } });
        expect((failure as Error).message).not.toContain('visible-round-limit-exceeded');
        expect(remote.requests).toHaveLength(3);
        expect(remote.responseIds).toHaveLength(2);
        expect(remote.requests[0].thinking).toEqual({ type: 'enabled', budget_tokens: 8191 });
        expect(observed.onVisibleRound).toHaveBeenCalledTimes(2);
        const observedFailure = failure as { usage?: unknown; usageComplete?: boolean };
        receipts.push({
          case: 'allocation-sensitive-ordinary-auto',
          actualInternalHttpCount: remote.requests.length,
          responseIds: remote.responseIds,
          usage: observedFailure.usage,
          usageComplete: observedFailure.usageComplete,
        });
      }
      expect(
        remote.requests.every((request) => request.max_tokens === 8192 && !request.tools?.length),
      ).toBe(true);
      expect(observed.onAssistant).not.toHaveBeenCalled();
    }
  }, 45000);
  it.each([
    {
      name: 'auto',
      modelId: 'haiku',
      cap: 8192,
      thinking: { level: 'auto' },
      expected: { type: 'disabled' },
    },
    {
      name: 'adaptive-auto',
      modelId: 'sonnet',
      cap: 8192,
      thinking: { level: 'auto' },
      expected: { type: 'disabled' },
    },
    {
      name: 'low-cap',
      modelId: 'haiku',
      cap: 512,
      thinking: { level: 'auto' },
      expected: { type: 'disabled' },
    },
    {
      name: 'off',
      modelId: 'haiku',
      cap: 8192,
      thinking: { level: 'off' },
      expected: { type: 'disabled' },
    },
    {
      name: 'numeric',
      modelId: 'haiku',
      cap: 8192,
      thinking: { level: 'custom', custom: '1024' },
      expected: { type: 'enabled', budget_tokens: 1024 },
    },
    ...(['low', 'medium', 'high', 'max'] as const).map((level) => ({
      name: level,
      modelId: 'sonnet',
      cap: 8192,
      thinking: { level },
      expected: { type: 'adaptive' },
    })),
  ] satisfies {
    name: string;
    modelId: string;
    cap: number;
    thinking: ThinkingControl;
    expected: object;
  }[])(
    'preserves $name in the actual finite wire',
    async (row) => {
      const f = await fixture(),
        lease = await f.prepare(row.modelId),
        observed = callbacks();
      const value = await lease.run(
        f.input({
          modelId: row.modelId,
          maxOutputTokens: row.cap,
          thinking: row.thinking,
          generation: { thinking: row.thinking },
        }),
        observed,
      );
      expect(value.text).toBe(report);
      expect(value.usageComplete).toBe(true);
      expect(observed.onVisibleRound).toHaveBeenCalledTimes(1);
      expect(observed.onAssistant).not.toHaveBeenCalled();
      expect(f.remote.requests).toHaveLength(1);
      expect(f.remote.requests[0].max_tokens).toBe(row.cap);
      expect(f.remote.requests[0].thinking).toEqual(row.expected);
      expect(f.remote.requests[0].tools ?? []).toEqual([]);
      if (['low', 'medium', 'high', 'max'].includes(row.thinking.level))
        expect(f.remote.requests[0].output_config?.effort).toBe(row.thinking.level);
      receipts.push({
        case: row.name,
        usage: value.usage,
        usageComplete: value.usageComplete,
        visible: 1,
      });
    },
    45000,
  );

  it('keeps ordinary auto unchanged and preserves the exact first Markdown text once', async () => {
    const f = await fixture(),
      lease = await f.prepare(),
      observed = callbacks();
    const input = f.input({ markdownOutputAllocation: undefined });
    const value = await lease.run(input, observed);
    expect(value.text).toBe(report);
    expect(f.remote.requests[0].thinking).toEqual({ type: 'enabled', budget_tokens: 8191 });
    expect(
      vi
        .mocked(observed.onDelta)
        .mock.calls.filter((call) => call[0] === 'text')
        .map((call) => call[1])
        .join(''),
    ).toBe(report);
    await expect(lease.run(input, callbacks())).rejects.toThrow(/consumed|closed/);
    expect(f.remote.requests).toHaveLength(1);
  }, 45000);

  it('keeps the same SDK auto mapping without a finite original cap and never invents one', async () => {
    const wires: { max_tokens: number | undefined; thinking: unknown }[] = [];
    for (const qualified of [false, true]) {
      const f = await fixture(),
        lease = await f.prepare(),
        observed = callbacks();
      const result = await lease.run(
        f.input({
          maxOutputTokens: undefined,
          markdownOutputAllocation: qualified ? proof : undefined,
        }),
        observed,
      );
      expect(result.text).toBe(report);
      expect(result.usageComplete).toBe(true);
      expect(f.remote.requests).toHaveLength(1);
      expect(observed.onVisibleRound).toHaveBeenCalledTimes(1);
      expect(observed.onAssistant).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(observed.onDelta)
          .mock.calls.filter((call) => call[0] === 'text')
          .map((call) => call[1])
          .join(''),
      ).toBe(report);
      const wire = f.remote.requests[0];
      expect(wire.tools ?? []).toEqual([]);
      wires.push({ max_tokens: wire.max_tokens, thinking: wire.thinking });
    }
    expect(wires[1]).toEqual(wires[0]);
    receipts.push({ case: 'no-original-cap-preserves-sdk-default', wires });
  }, 45000);

  it('completes a real second response when a provider continues beyond the observed allocation', async () => {
    const f = await fixture([
      { text: 'Owned incomplete report.', stopReason: 'max_tokens' },
      { text: 'Forbidden second response.', stopReason: 'end_turn' },
    ]);
    const lease = await f.prepare(),
      observed = callbacks();
    expect(await lease.run(f.input(), observed)).toMatchObject({
      text: 'Owned incomplete report.Forbidden second response.',
      usageComplete: true,
      usage: { promptTokens: 20, completionTokens: 12, totalTokens: 32 },
    });
    expect(f.remote.requests).toHaveLength(2);
    expect(observed.onVisibleRound).toHaveBeenCalledTimes(2);
    expect(observed.onAssistant).not.toHaveBeenCalled();
    for (const request of f.remote.requests) {
      expect(request.max_tokens).toBe(8192);
      expect(request.thinking).toEqual({ type: 'disabled' });
    }
  }, 45000);

  it('refuses a selected source change before model release even with a qualified P5 hint', async () => {
    const f = await fixture(),
      lease = await f.prepare();
    await writeFile(
      f.settings,
      JSON.stringify({ env: { ...f.data.env, ANTHROPIC_API_KEY: 'changed-owned-fixture-key' } }),
    );
    await expect(lease.run(f.input(), callbacks())).rejects.toThrow('claude-cli-source-changed');
    expect(f.remote.requests).toHaveLength(0);
  }, 45000);

  it('refuses forged or mixed purposes and effect faces before any SDK query', async () => {
    const f = await fixture(),
      profile = await createClaudeProfile(f.settings, { home: f.root, env: {} });
    cleanup.push(profile.close);
    const owned = new OwnedClaudeProcesses();
    cleanup.push(() => owned.close());
    const actual = await loadClaudeSdk(),
      query = vi.fn(() => {
        throw new Error('unexpected SDK release');
      });
    const variants: Partial<CliTurnInput>[] = [
      { markdownOutputAllocation: { version: 2, source: proof.source } as never },
      { markdownOutputAllocation: { ...proof, extra: true } as never },
      { jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' } },
      { generation: { thinking: { level: 'auto' }, outputSchema: { type: 'object' } } },
      { mode: 'closure-tools' },
      {
        tools: [
          { id: 'owned_effect', description: 'Never released', parametersJson: { type: 'object' } },
        ],
      },
      {
        maxOutputTokens: undefined,
        markdownOutputAllocation: { version: 2, source: proof.source } as never,
      },
    ];
    for (const variant of variants)
      await expect(
        createClaudeTurn({ ...actual, query }, f.input(variant), callbacks(), profile, owned).run(),
      ).rejects.toThrow('claude-cli-markdown-output-purpose-unqualified');
    expect(query).not.toHaveBeenCalled();
    expect(f.remote.requests).toHaveLength(0);
  });

  it.each(['cancel', 'deadline'] as const)(
    'keeps the original %s admission boundary',
    async (kind) => {
      const f = await fixture(),
        lease = await f.prepare();
      const controller = new AbortController();
      if (kind === 'cancel') controller.abort(new Error('owned-p5-cancelled'));
      const input = f.input({
        signal: controller.signal,
        ...(kind === 'deadline'
          ? {
              budget: {
                mode: 'cli-observed',
                maxVisibleRounds: 1,
                deadlineMs: Date.now() - 1,
                reservationTokens: 65536,
              },
            }
          : {}),
      });
      await expect(lease.run(input, callbacks())).rejects.toThrow(
        kind === 'cancel' ? /owned-p5-cancelled/ : /deadline-exceeded/,
      );
      expect(f.remote.requests).toHaveLength(0);
    },
    45000,
  );
});
