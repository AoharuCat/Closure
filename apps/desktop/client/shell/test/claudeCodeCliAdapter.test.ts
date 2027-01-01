import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  CliAssistantBatch,
  CliTurnCallbacks,
  CliTurnInput,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import type {
  HookCallback,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from '@closure/claude-cli-sdk';
import { CLAUDE_CALL_TOKEN } from '../../../../../packages/model-protocols/src/claudeCodeCli/protocol';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import { getCachedDarwinHydratedPath as darwinPath } from '@closure/shell-core/platform/adapter/darwin/shellPath';
import {
  claudeEnvironment,
  createClaudeProfile,
  resolveClaudeExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import {
  abortable,
  abortError,
  killOwnedClaudeProcess,
  OwnedClaudeProcesses,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import {
  ClaudeCliTurnError,
  ClaudeToolReplies,
  createClaudeTurn,
  type ClaudeSdk,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { claudeStructuredOutput } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/structuredOutput';
import { createClaudeImageBodyBinding } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/imageRequestBody';
const qualifyFixtureCompatibility = async () => ({
  identity: 'fixture-compatible-code',
  artifacts: [],
  assertCurrent: async () => undefined,
});
const tool: PiNativeToolSpec = {
  id: 'read_fixture',
  description: 'Read fixture',
  parametersJson: {
    type: 'object',
    properties: { value: { type: 'string' } },
    additionalProperties: false,
  },
};
const batch: CliAssistantBatch = {
  id: 'response',
  text: '',
  boundary: 'assistant-round',
  toolCalls: [
    { id: 'a', name: tool.id, arguments: { value: 'same' } },
    { id: 'b', name: tool.id, arguments: { value: 'same' } },
  ],
};
function hook(
  router: ClaudeToolReplies,
  id: string,
  name = 'mcp__closure__read_fixture',
  args: Record<string, unknown> = { value: 'same' },
) {
  return router.preToolUse(
    {
      hook_event_name: 'PreToolUse',
      session_id: 'thread',
      transcript_path: 'owned',
      cwd: 'owned',
      tool_name: name,
      tool_input: args,
      tool_use_id: id,
    },
    id,
    { signal: new AbortController().signal },
  );
}
const cleanup: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const directory of cleanup.splice(0))
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
});
describe('Claude complete-batch MCP host boundary', () => {
  it('delivers consecutive twelve-frame observations under their bound native MCP calls, never image paths', async () => {
    const binding = createClaudeImageBodyBinding([], true);
    const registerImages = vi.fn(
      (callId: string, images: readonly { data: string; mimeType: string }[]) =>
        binding.registerToolResult(callId, images),
    );
    const router = new ClaudeToolReplies(new AbortController().signal, [tool], registerImages);
    for (const call of batch.toolCalls) {
      const images = Array.from({ length: 12 }, (_, index) => ({
        type: 'image' as const,
        data: Buffer.from(call.id + ':' + index).toString('base64'),
        mimeType: 'image/png',
      }));
      router.bind(
        { ...batch, toolCalls: [call] },
        Promise.resolve([
          {
            id: call.id,
            output: 'look here',
            isError: false,
            parts: [{ type: 'text', text: 'look here' }, ...images],
          },
        ]),
      );
      const allowed = await hook(router, call.id);
      const input = ('hookSpecificOutput' in allowed ? allowed.hookSpecificOutput : undefined) as {
        updatedInput: Record<string, unknown>;
      };
      const result = await router.result(tool.id, input.updatedInput);
      expect(registerImages).toHaveBeenCalledWith(call.id, images);
      expect(result.content).toEqual([{ type: 'text', text: 'look here' }, ...images]);
      expect(JSON.stringify(result)).not.toContain('path');
    }
    expect(registerImages).toHaveBeenCalledTimes(2);
    router.close();
  });
  it('disposes a held host reply without waiting for the host and rejects its late result', async () => {
    const source = new AbortController(),
      router = new ClaudeToolReplies(source.signal, [tool]);
    let complete!: (replies: readonly { id: string; output: string; isError: boolean }[]) => void;
    router.bind(
      { ...batch, toolCalls: [batch.toolCalls[0]] },
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const allowed = await hook(router, 'a');
    const input = ('hookSpecificOutput' in allowed ? allowed.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    const pending = router.result(tool.id, input.updatedInput);
    const stopped = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    router.close();
    router.close();
    await stopped;
    // A late real host result must not revive this invocation's MCP waiter.
    complete([{ id: 'a', output: 'late committed host result', isError: false }]);
    expect(source.signal.aborted).toBe(false);
    await expect(router.result(tool.id, input.updatedInput)).rejects.toThrow('correlation-invalid');
  });
  it('cannot reopen a disposed tool face or correlate a late hook from the old batch', async () => {
    const router = new ClaudeToolReplies(new AbortController().signal, [tool]);
    router.bind(
      batch,
      Promise.resolve(
        batch.toolCalls.map((call) => ({ id: call.id, output: 'committed', isError: false })),
      ),
    );
    router.close();
    expect(await hook(router, 'a')).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    expect(() => router.refresh([tool])).toThrow('claude-cli-tool-replies-closed');
    expect(() =>
      router.bind(
        { ...batch, toolCalls: [{ ...batch.toolCalls[0], id: 'late' }] },
        Promise.resolve([]),
      ),
    ).toThrow('claude-cli-tool-replies-closed');
    expect(router.tools()).toEqual([]);
  });
  it('refuses a resolved reply when disposal wins before its await continuation', async () => {
    const router = new ClaudeToolReplies(new AbortController().signal, [tool]);
    router.bind(
      { ...batch, toolCalls: [batch.toolCalls[0]] },
      Promise.resolve([{ id: 'a', output: 'committed', isError: false }]),
    );
    const allowed = await hook(router, 'a');
    const input = ('hookSpecificOutput' in allowed ? allowed.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    const pending = router.result(tool.id, input.updatedInput);
    queueMicrotask(() => router.close());
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('retains the original correlation arguments when a host consumer mutates its own batch object', async () => {
    const router = new ClaudeToolReplies(new AbortController().signal, [tool]);
    const mutable = {
      ...batch,
      toolCalls: [{ id: 'a', name: tool.id, arguments: { value: 'same' } }],
    };
    router.bind(
      mutable,
      Promise.resolve([{ id: 'a', output: 'normalized native result', isError: false }]),
    );
    mutable.toolCalls[0].arguments.value = 'host-normalized';
    const correlated = await hook(router, 'a');
    const args = (
      'hookSpecificOutput' in correlated ? correlated.hookSpecificOutput : undefined
    ) as { updatedInput: Record<string, unknown> };
    expect(args.updatedInput.value).toBe('same');
    expect(await router.result(tool.id, args.updatedInput)).toMatchObject({
      content: [{ type: 'text', text: 'normalized native result' }],
    });
  });
  it('issues correlation before a long host wait but releases no MCP result, and consumes the token only once', async () => {
    const router = new ClaudeToolReplies(new AbortController().signal, [tool]);
    let complete!: (value: readonly { id: string; output: string; isError: boolean }[]) => void;
    router.bind(
      { ...batch, toolCalls: [batch.toolCalls[0]] },
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const output = await hook(router, 'a');
    const input = ('hookSpecificOutput' in output ? output.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    let released = false;
    const pending = router.result(tool.id, input.updatedInput).then((result) => {
      released = true;
      return result;
    });
    await Promise.resolve();
    expect(released).toBe(false);
    await expect(router.result(tool.id, input.updatedInput)).rejects.toThrow('correlation-invalid');
    complete([{ id: 'a', output: 'host committed and admitted', isError: false }]);
    expect(await pending).toMatchObject({
      content: [{ type: 'text', text: 'host committed and admitted' }],
    });
    expect(batch.toolCalls[0].arguments).toEqual({ value: 'same' });
  });
  it('correlates parallel identical calls by high-entropy single-use tokens, after the entire host batch settles', async () => {
    const router = new ClaudeToolReplies(new AbortController().signal, [tool]);
    let settle:
      | ((
          replies: readonly {
            id: string;
            output: string;
            isError: boolean;
            metadata?: Record<string, unknown>;
          }[],
        ) => void)
      | undefined;
    const host = new Promise<
      readonly {
        id: string;
        output: string;
        isError: boolean;
        metadata?: Record<string, unknown>;
      }[]
    >((resolve) => {
      settle = resolve;
    });
    const early = hook(router, 'a'); // Hook can arrive before stream message_stop without deadlocking.
    router.bind(batch, host);
    expect(
      await router
        .result(tool.id, { value: 'same', [CLAUDE_CALL_TOKEN]: 'forged' })
        .catch((error) => error.message),
    ).toBe('claude-cli-mcp-correlation-invalid');
    settle?.([
      { id: 'a', output: 'first', isError: false, metadata: { author: 'accepted' } },
      { id: 'b', output: 'second', isError: true },
    ]);
    const a = await early;
    const b = await hook(router, 'b');
    const aa = ('hookSpecificOutput' in a ? a.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    const bb = ('hookSpecificOutput' in b ? b.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    expect(String(aa.updatedInput[CLAUDE_CALL_TOKEN])).toHaveLength(64);
    expect(aa.updatedInput[CLAUDE_CALL_TOKEN]).not.toBe(bb.updatedInput[CLAUDE_CALL_TOKEN]);
    expect(await router.result(tool.id, bb.updatedInput)).toEqual({
      content: [{ type: 'text', text: 'second' }],
      isError: true,
    });
    expect(await router.result(tool.id, aa.updatedInput)).toEqual({
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: '{"metadata":{"author":"accepted"}}' },
      ],
      isError: false,
    });
    await expect(router.result(tool.id, aa.updatedInput)).rejects.toThrow('correlation-invalid');
    expect(batch.toolCalls[0].arguments).toEqual({ value: 'same' });
  });
  it('denies builtin/foreign/forged/new removed calls while allowing the already-committed result after a face refresh', async () => {
    const router = new ClaudeToolReplies(new AbortController().signal, [tool]);
    for (const name of [
      'Bash',
      'Read',
      'Write',
      'Agent',
      'WebFetch',
      'EndConversation',
      'mcp__private__read_fixture',
    ]) {
      const result = await hook(router, name, name);
      expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    }
    expect(
      await hook(router, 'forged', undefined, { [CLAUDE_CALL_TOKEN]: 'attacker' }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    router.bind(
      batch,
      Promise.resolve(
        batch.toolCalls.map((call) => ({ id: call.id, output: 'ok', isError: false })),
      ),
    );
    const allowed = await hook(router, 'a');
    expect(await hook(router, 'a')).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    const args = ('hookSpecificOutput' in allowed ? allowed.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    await expect(
      router.result(tool.id, { ...args.updatedInput, value: 'changed' }),
    ).rejects.toThrow('correlation-invalid');
    router.refresh([]);
    expect(await hook(router, 'new-removed-call')).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    expect(await router.result(tool.id, args.updatedInput)).toEqual({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
  });
  it('aborts author/host waits without releasing a CLI result and propagates host refresh/admission failure', async () => {
    const controller = new AbortController();
    const router = new ClaudeToolReplies(controller.signal, [tool]);
    router.bind(batch, new Promise(() => undefined));
    const registered = await hook(router, 'a');
    const args = (
      'hookSpecificOutput' in registered ? registered.hookSpecificOutput : undefined
    ) as { updatedInput: Record<string, unknown> };
    const waiting = router.result(tool.id, args.updatedInput);
    controller.abort(abortError());
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    const failed = new ClaudeToolReplies(new AbortController().signal, [tool]);
    failed.bind(batch, Promise.reject(new Error('native-source-revoked')));
    const correlated = await hook(failed, 'a');
    const rejected = (
      'hookSpecificOutput' in correlated ? correlated.hookSpecificOutput : undefined
    ) as { updatedInput: Record<string, unknown> };
    await expect(failed.result(tool.id, rejected.updatedInput)).rejects.toThrow(
      'native-source-revoked',
    );
  });
  it('rejects swapped native reply order and stale invocation tokens', async () => {
    const router = new ClaudeToolReplies(new AbortController().signal, [tool]);
    router.bind(
      batch,
      Promise.resolve([
        { id: 'b', output: 'wrong', isError: false },
        { id: 'a', output: 'wrong', isError: false },
      ]),
    );
    const correlated = await hook(router, 'a');
    const rejected = (
      'hookSpecificOutput' in correlated ? correlated.hookSpecificOutput : undefined
    ) as { updatedInput: Record<string, unknown> };
    await expect(router.result(tool.id, rejected.updatedInput)).rejects.toThrow(
      'reply-order-invalid',
    );
    const prior = new ClaudeToolReplies(new AbortController().signal, [tool]);
    prior.bind(
      batch,
      Promise.resolve(
        batch.toolCalls.map((call) => ({ id: call.id, output: 'ok', isError: false })),
      ),
    );
    const output = await hook(prior, 'a');
    const args = ('hookSpecificOutput' in output ? output.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    prior.close();
    await expect(prior.result(tool.id, args.updatedInput)).rejects.toThrow('correlation-invalid');
    await expect(
      new ClaudeToolReplies(new AbortController().signal, [tool]).result(
        tool.id,
        args.updatedInput,
      ),
    ).rejects.toThrow('correlation-invalid');
  });
  it('Wave 10 S3-P1-6: delivers full 64,000-CJK-char (~192 KiB) tool outputs intact and safely truncates extreme oversized outputs with continuation offset instead of throwing', async () => {
    // 1. Default 64,000 Chinese char window (~192 KiB UTF-8) passes intact (was previously crashing at 96 KiB)
    const router1 = new ClaudeToolReplies(new AbortController().signal, [tool]);
    const cjk64k = '文'.repeat(64_000);
    router1.bind(
      { ...batch, toolCalls: [batch.toolCalls[0]] },
      Promise.resolve([{ id: 'a', output: cjk64k, isError: false }]),
    );
    const allowed1 = await hook(router1, 'a');
    const args1 = ('hookSpecificOutput' in allowed1 ? allowed1.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    const res1 = await router1.result(tool.id, args1.updatedInput);
    const joined1 = res1.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('');
    expect(joined1).toBe(cjk64k);
    expect(res1.isError).toBe(false);
    router1.close();
    // 2. Extreme oversized 200,000 Chinese char (~600 KiB UTF-8) output is gracefully truncated with offsetChar hint, never throwing
    const router2 = new ClaudeToolReplies(new AbortController().signal, [tool]);
    const cjk200k = '章'.repeat(200_000);
    router2.bind(
      { ...batch, toolCalls: [batch.toolCalls[0]] },
      Promise.resolve([
        { id: 'a', output: cjk200k, isError: false, metadata: { source: 'large-test' } },
      ]),
    );
    const allowed2 = await hook(router2, 'a');
    const args2 = ('hookSpecificOutput' in allowed2 ? allowed2.hookSpecificOutput : undefined) as {
      updatedInput: Record<string, unknown>;
    };
    const res2 = await router2.result(tool.id, args2.updatedInput);
    const joined2 = res2.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('');
    expect(res2.isError).toBe(false);
    expect(joined2).toContain('Claude CLI 工具结果超长已安全截断');
    expect(joined2).toContain('offsetChar=');
    expect(joined2).toContain('"source":"large-test"');
    expect(Buffer.byteLength(JSON.stringify(res2.content), 'utf8')).toBeLessThanOrEqual(384 * 1024);
    router2.close();
  });
});
class Queue<T> implements AsyncIterable<T> {
  private values: T[] = [];
  private waiter?: (result: IteratorResult<T>) => void;
  private ended = false;
  push(value: T) {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter({ value, done: false });
    } else this.values.push(value);
  }
  close() {
    this.ended = true;
    this.waiter?.({ value: undefined as T, done: true });
    this.waiter = undefined;
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () =>
        this.values.length
          ? Promise.resolve({ value: this.values.shift()!, done: false })
          : this.ended
            ? Promise.resolve({ value: undefined as T, done: true })
            : new Promise((resolve) => {
                this.waiter = resolve;
              }),
    };
  }
}
function fakeSdk(
  run?: (
    queue: Queue<SDKMessage>,
    options: Options,
    user: SDKUserMessage,
    handlers: ((request: {
      params: { name: string; arguments: Record<string, unknown> };
    }) => Promise<unknown>)[],
  ) => Promise<void>,
  apiProvider = 'firstParty',
) {
  const observed = {
    prompts: [] as SDKUserMessage[],
    options: undefined as Options | undefined,
    close: vi.fn(),
    interrupt: vi.fn(async () => ({ still_queued: [] })),
    catalog: [
      {
        value: 'actual-alias',
        resolvedModel: 'claude-actual',
        displayName: 'Actual catalogue',
        description: 'fixture',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'max'],
      },
    ] as Awaited<ReturnType<Query['supportedModels']>>,
  };
  const handlers: ((request: {
    params: { name: string; arguments: Record<string, unknown> };
  }) => Promise<unknown>)[] = [];
  let tools: { name: string }[] = [];
  const sdk = {
    resolveSettings: async () => ({ sources: [], effective: {} }),
    createSdkMcpServer: () => ({
      instance: {
        close: vi.fn(async () => undefined),
        server: {
          setRequestHandler: (_schema: unknown, handler: (typeof handlers)[number]) => {
            handlers.push(handler);
          },
          sendToolListChanged: vi.fn(async () => undefined),
        },
      },
    }),
    query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      observed.options = options;
      const queue = new Queue<SDKMessage>();
      void (async () => {
        for await (const user of prompt) {
          observed.prompts.push(user);
          if (run) await run(queue, options, user, handlers);
        }
      })().catch(() => queue.close());
      return {
        [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
        initializationResult: async () => ({
          hooks_applied: true,
          account: { apiProvider },
          models: [],
        }),
        supportedModels: async () => observed.catalog,
        mcpServerStatus: async () => {
          if (!options.mcpServers?.closure) return [];
          tools = (
            (await handlers[0]({ params: { name: '', arguments: {} } })) as {
              tools: { name: string }[];
            }
          ).tools;
          return [{ name: 'closure', source: 'sdk', status: 'connected', tools }];
        },
        close: () => {
          observed.close();
          queue.close();
        },
        interrupt: observed.interrupt,
      } as unknown as Query;
    },
  } as unknown as ClaudeSdk;
  return { sdk, observed };
}
function input(overrides: Partial<CliTurnInput> = {}): CliTurnInput {
  return {
    protocol: 'claude-code-cli',
    executable: 'selected.exe',
    keyId: 'key',
    modelId: 'actual-alias',
    projectPath: 'trusted-project',
    sessionId: 'native-session',
    requestId: 'request',
    mode: 'text-only',
    system: 'native instructions',
    messages: [{ role: 'user', content: 'author input' }],
    tools: [],
    maxRounds: 3,
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 30_000,
      maxVisibleRounds: 3,
      reservationTokens: 100,
    },
    nativeReference: {
      conversationId: 'native-conversation',
      taskId: 'native-task',
      attemptId: 'native-attempt',
      originalRequestId: 'original',
    },
    signal: new AbortController().signal,
    ...overrides,
  };
}
const profile = {
  cwd: 'owned-profile',
  env: claudeEnvironment('owned-profile', {}),
  identity: 'auth-generation',
  close: vi.fn(async () => undefined),
};
const callbacks = (): CliTurnCallbacks => ({
  onModelIdentity: vi.fn(),
  onDelta: vi.fn(),
  onUsage: vi.fn(),
  onVisibleRound: vi.fn(),
  onAssistant: vi.fn(async (batch: CliAssistantBatch) =>
    batch.toolCalls.map((call) => ({ id: call.id, output: 'native result', isError: false })),
  ),
});
function fakeProcesses(loggedIn = true, version = '2.1.278'): OwnedClaudeProcesses {
  return {
    close: vi.fn(async () => undefined),
    spawn: vi.fn(),
    command: vi.fn(async (_executable: string, args: string[]) =>
      args[0] === '--version'
        ? { code: 0, stdout: version + ' (Claude Code)' }
        : {
            code: loggedIn ? 0 : 1,
            stdout: JSON.stringify({
              loggedIn,
              apiProvider: 'firstParty',
              authMethod: loggedIn ? 'claude.ai' : 'none',
            }),
          },
    ),
  } as unknown as OwnedClaudeProcesses;
}
describe('Claude executable-only source resolution', () => {
  it.each([undefined, 'C:/selected pin/claude.exe'])(
    'resolves the exact selected source %s without SDK, auth, profile or process I/O',
    async (selected) => {
      const resolveExecutable = vi.fn(
        async (_selected?: string) => 'C:/canonical installation/claude.exe',
      );
      const loadSdk = vi.fn(async () => fakeSdk().sdk);
      const createProfile = vi.fn(async () => profile);
      const createProcesses = vi.fn(() => fakeProcesses());
      const adapter = createClaudeCodeCliAdapter({
        qualifyCompatibility: qualifyFixtureCompatibility,
        resolveExecutable,
        loadSdk,
        createProfile,
        createProcesses,
      });
      expect(
        await adapter.resolveExecutable!({
          protocol: 'claude-code-cli',
          executable: selected,
          configRef: 'must-not-read-private-config',
        }),
      ).toBe('C:/canonical installation/claude.exe');
      expect(resolveExecutable.mock.calls).toEqual([[selected]]);
      expect(loadSdk).not.toHaveBeenCalled();
      expect(createProfile).not.toHaveBeenCalled();
      expect(createProcesses).not.toHaveBeenCalled();
    },
  );
  it.each([undefined, 'C:/missing pin/claude.exe'])(
    'rejects missing source %s without a second automatic resolution',
    async (selected) => {
      const resolveExecutable = vi.fn(async (_selected?: string) => undefined);
      const adapter = createClaudeCodeCliAdapter({
        qualifyCompatibility: qualifyFixtureCompatibility,
        resolveExecutable,
      });
      await expect(
        adapter.resolveExecutable!({ protocol: 'claude-code-cli', executable: selected }),
      ).rejects.toThrow(/^claude-cli-executable-not-found$/);
      expect(resolveExecutable.mock.calls).toEqual([[selected]]);
    },
  );
  it('preserves an already aborted signal without starting resolution', async () => {
    const resolveExecutable = vi.fn(async () => 'selected.exe');
    const controller = new AbortController();
    const reason = new Error('original-cancel');
    controller.abort(reason);
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      resolveExecutable,
    });
    await expect(
      adapter.resolveExecutable!({ protocol: 'claude-code-cli' }, controller.signal),
    ).rejects.toBe(reason);
    expect(resolveExecutable).not.toHaveBeenCalled();
  });
  it.each(['selected.exe', undefined])(
    'retains cancellation after resolution instead of returning %s or a missing-source error',
    async (resolved) => {
      const controller = new AbortController();
      const reason = new Error('original-deadline');
      const adapter = createClaudeCodeCliAdapter({
        qualifyCompatibility: qualifyFixtureCompatibility,
        resolveExecutable: async () => {
          controller.abort(reason);
          return resolved;
        },
      });
      await expect(
        adapter.resolveExecutable!({ protocol: 'claude-code-cli' }, controller.signal),
      ).rejects.toBe(reason);
    },
  );
  it('interrupts an outstanding resolution without accepting its late path', async () => {
    let finish!: (path: string) => void;
    const resolving = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const controller = new AbortController();
    const reason = abortError();
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      resolveExecutable: () => resolving,
    });
    const running = adapter.resolveExecutable!({ protocol: 'claude-code-cli' }, controller.signal);
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    finish('late.exe');
    await resolving;
  });
  it('rejects another provider before resolving any path', async () => {
    const resolveExecutable = vi.fn(async () => 'selected.exe');
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      resolveExecutable,
    });
    await expect(adapter.resolveExecutable!({ protocol: 'codex-cli' })).rejects.toThrow(
      /^claude-cli-provider-mismatch$/,
    );
    expect(resolveExecutable).not.toHaveBeenCalled();
  });
});
describe('Claude review contract boundaries', () => {
  it.each(['resolution', 'profile'] as const)(
    'bounds stalled discovery %s by its original 25-second deadline and cleans a late profile',
    async (stage) => {
      vi.useFakeTimers();
      let finish!: (value: string | typeof profile) => void;
      const pending = new Promise<string | typeof profile>((resolve) => {
        finish = resolve;
      });
      const owned = fakeProcesses(),
        close = vi.fn(async () => undefined),
        loadSdk = vi.fn(async () => fakeSdk().sdk);
      const late = { ...profile, close };
      const adapter = createClaudeCodeCliAdapter({
        loadSdk,
        createProcesses: () => owned,
        resolveExecutable: () =>
          stage === 'resolution' ? (pending as Promise<string>) : Promise.resolve('selected.exe'),
        createProfile: () =>
          stage === 'profile' ? (pending as Promise<typeof profile>) : Promise.resolve(late),
      });
      try {
        const result = adapter.discover({ protocol: 'claude-code-cli' });
        const observed = expect(result).resolves.toMatchObject({
          status: 'unavailable',
          detail: 'claude-cli-discovery-timeout',
        });
        await vi.advanceTimersByTimeAsync(25000);
        await observed;
        expect(loadSdk).not.toHaveBeenCalled();
        expect(owned.close).toHaveBeenCalled();
        finish(stage === 'profile' ? late : 'late.exe');
        await pending;
        await Promise.resolve();
        expect(close).toHaveBeenCalledTimes(stage === 'profile' ? 1 : 0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('preserves original cancellation while a late discovery profile is disposed', async () => {
    let finish!: (value: typeof profile) => void, started!: () => void;
    const pending = new Promise<typeof profile>((resolve) => {
        finish = resolve;
      }),
      ready = new Promise<void>((resolve) => {
        started = resolve;
      });
    const close = vi.fn(async () => undefined),
      loadSdk = vi.fn(async () => fakeSdk().sdk),
      controller = new AbortController(),
      reason = abortError();
    const adapter = createClaudeCodeCliAdapter({
      resolveExecutable: async () => 'selected.exe',
      createProcesses: () => fakeProcesses(),
      loadSdk,
      createProfile: () => {
        started();
        return pending;
      },
    });
    const discovery = adapter.discover({ protocol: 'claude-code-cli' }, controller.signal);
    const rejected = expect(discovery).rejects.toBe(reason);
    await ready;
    controller.abort(reason);
    await rejected;
    finish({ ...profile, close });
    await pending;
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    expect(loadSdk).not.toHaveBeenCalled();
  });
  it('refuses known expired copied OAuth before SDK/version/auth startup without changing canonical bytes', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'claude-contract-expiry-'));
    cleanup.push(home);
    const file = path.join(home, 'owned-credentials.json');
    const bytes = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'owned-expired-token',
        refreshToken: 'owned-unqualified-refresh',
        expiresAt: Date.now() - 1,
      },
    });
    await writeFile(file, bytes);
    const owned = fakeProcesses(),
      loadSdk = vi.fn(async () => fakeSdk().sdk);
    const adapter = createClaudeCodeCliAdapter({
      loadSdk,
      resolveExecutable: async () => 'selected.exe',
      createProcesses: () => owned,
      createProfile: (reference) => createClaudeProfile(reference, { home, env: {} }),
    });
    await expect(
      adapter.prepareTurn!({
        protocol: 'claude-code-cli',
        modelId: 'actual-alias',
        configRef: file,
      }),
    ).rejects.toThrow('claude-cli-oauth-refresh-required');
    expect(loadSdk).not.toHaveBeenCalled();
    expect(owned.command).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe(bytes);
  });
  it.each(['unknown-expiry', 0, -1, 1.25])(
    'refuses malformed OAuth expiry %s rather than treating it as refresh proof',
    async (expiresAt) => {
      const home = await mkdtemp(path.join(tmpdir(), 'claude-contract-expiry-'));
      cleanup.push(home);
      const file = path.join(home, 'owned-credentials.json');
      await writeFile(
        file,
        JSON.stringify({ claudeAiOauth: { accessToken: 'owned-token', expiresAt } }),
      );
      await expect(createClaudeProfile(file, { home, env: {} })).rejects.toThrow(
        'claude-cli-oauth-expiry-invalid',
      );
    },
  );
  it.each([undefined, false, true])(
    'uses only the main-selected vision fact %s and the captured original-image transport',
    async (modelVision) => {
      const f = fakeSdk();
      const selected = {
        ...profile,
        assertCurrent: async () => undefined,
        imageRequestSource: {
          endpoint: 'http://127.0.0.1:1/never-called',
          authentication: { header: 'x-api-key' as const, value: 'owned-synthetic-key' },
        },
      };
      const adapter = createClaudeCodeCliAdapter({
        qualifyCompatibility: qualifyFixtureCompatibility,
        loadSdk: async () => f.sdk,
        resolveExecutable: async () => 'selected.exe',
        createProcesses: () => fakeProcesses(),
        createProfile: async () => selected,
      });
      const request = {
        protocol: 'claude-code-cli' as const,
        modelId: 'actual-alias',
        modelVision,
      };
      expect((await adapter.discover(request)).models[0].capabilities).toMatchObject({
        vision: false,
        nativeImageInput: 'unverified',
      });
      const expected = {
        vision: modelVision === true,
        nativeImageInput:
          modelVision === true ? 'supported' : modelVision === false ? 'unsupported' : 'unverified',
      };
      expect(await adapter.qualifyTurn!(request)).toMatchObject(expected);
      const lease = await adapter.prepareTurn!(request);
      expect(lease.qualification).toMatchObject(expected);
      await lease.close();
      expect(f.observed.prompts).toHaveLength(0);
    },
  );
  it('keeps native-image transport absence unverified even for a positively declared vision model', async () => {
    const f = fakeSdk(),
      adapter = createClaudeCodeCliAdapter({
        qualifyCompatibility: qualifyFixtureCompatibility,
        loadSdk: async () => f.sdk,
        resolveExecutable: async () => 'selected.exe',
        createProcesses: () => fakeProcesses(),
        createProfile: async () => ({ ...profile, assertCurrent: async () => undefined }),
      });
    const request = {
      protocol: 'claude-code-cli' as const,
      modelId: 'actual-alias',
      modelVision: true,
    };
    expect(await adapter.qualifyTurn!(request)).toMatchObject({
      vision: true,
      nativeImageInput: 'unverified',
    });
    const lease = await adapter.prepareTurn!(request);
    expect(lease.qualification).toMatchObject({ vision: true, nativeImageInput: 'unverified' });
    await lease.close();
  });
  it('refuses a terminal success after an abandoned image response while retaining reported partial usage', async () => {
    const lost = new Error('claude-cli-image-client-closed');
    let failure: Error | undefined;
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'assistant',
        message: {
          id: 'answer',
          model: 'claude-actual',
          content: [{ type: 'text', text: 'complete' }],
          usage: { input_tokens: 9, output_tokens: 2 },
        },
      } as unknown as SDKMessage);
      failure = lost;
      queue.push({
        type: 'result',
        uuid: 'done',
        subtype: 'success',
        result: 'complete',
        usage: { input_tokens: 9, output_tokens: 2 },
      } as unknown as SDKMessage);
    });
    const close = vi.fn(async () => undefined),
      observed = { ...callbacks(), onInputMediaAccess: vi.fn(async () => undefined) };
    const selected = {
      ...profile,
      imageRequestSource: {
        endpoint: 'http://127.0.0.1:1/never-called',
        authentication: { header: 'x-api-key' as const, value: 'owned-key' },
      },
    };
    const run = createClaudeTurn(
      f.sdk,
      input({
        messages: [
          {
            role: 'user',
            content: [{ type: 'image', image: { b64Json: 'iVBORw0KGgo=', mimeType: 'image/png' } }],
          },
        ],
      }),
      observed,
      selected,
      fakeProcesses(),
      async () => undefined,
      async (options) => ({
        baseURL: 'http://127.0.0.1:1/never-called',
        input: createClaudeImageBodyBinding(options.images).input,
        registerToolResult: () => {
          throw new Error('unexpected test tool image');
        },
        bindModel: () => undefined,
        get failure() {
          return failure;
        },
        close,
      }),
    );
    await expect(run.run()).rejects.toMatchObject({
      message: lost.message,
      usageComplete: false,
      usage: { totalTokens: 11 },
    });
    expect(observed.onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalTokens: 11 }),
      expect.any(String),
    );
    expect(observed.onAssistant).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('invalidates only relevant source/model availability and never resurrects a removed catalogue success', async () => {
    let providerError: string | undefined,
      source = 'source-A';
    const f = fakeSdk(async (queue) => {
      if (providerError)
        queue.push({
          type: 'assistant',
          error: providerError,
          message: { usage: { input_tokens: 9, output_tokens: 2 } },
        } as unknown as SDKMessage);
      else
        queue.push({
          type: 'assistant',
          message: {
            id: 'answer',
            model: 'claude-actual',
            content: [{ type: 'text', text: 'complete' }],
          },
        } as unknown as SDKMessage);
      queue.push({
        type: 'result',
        uuid: 'result',
        subtype: providerError ? 'error_during_execution' : 'success',
        result: 'complete',
        usage: { input_tokens: 9, output_tokens: 2 },
      } as unknown as SDKMessage);
    });
    const first = f.observed.catalog[0],
      second = { ...first, value: 'second-alias' };
    f.observed.catalog.push(second);
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      loadSdk: async () => f.sdk,
      resolveExecutable: async () => 'selected.exe',
      createProcesses: () => fakeProcesses(),
      createProfile: async () => ({ ...profile, identity: source }),
    });
    const discover = () => adapter.discover({ protocol: 'claude-code-cli' });
    await adapter.runTurn(input(), callbacks());
    await adapter.runTurn(input({ modelId: 'second-alias' }), callbacks());
    expect((await discover()).models.map((model) => model.availability)).toEqual([
      'available',
      'available',
    ]);
    source = 'source-B';
    await adapter.runTurn(input(), callbacks());
    source = 'source-A';
    providerError = 'model_not_found';
    const observations = callbacks();
    await expect(adapter.runTurn(input(), observations)).rejects.toMatchObject({
      message: 'claude-cli-model-not-found',
      usageComplete: false,
      usage: { totalTokens: 11 },
    });
    expect(observations.onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalTokens: 11 }),
      expect.any(String),
    );
    expect((await discover()).models.map((model) => model.availability)).toEqual([
      'catalog',
      'available',
    ]);
    providerError = 'authentication_failed';
    await expect(adapter.runTurn(input(), callbacks())).rejects.toThrow(
      'claude-cli-authentication-failed',
    );
    expect((await discover()).status).toBe('catalog');
    source = 'source-B';
    expect((await discover()).models[0].availability).toBe('available');
    f.observed.catalog = [second];
    expect((await discover()).status).toBe('catalog');
    f.observed.catalog = [first, second];
    expect((await discover()).models[0].availability).toBe('catalog');
  });
});

describe('official SDK query assembly and provider lifecycle', () => {
  it('qualifies the selected catalogue per invocation and refuses missing auth/model or a failed version probe before a prompt', async () => {
    const f = fakeSdk();
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      loadSdk: async () => f.sdk,
      resolveExecutable: async () => 'selected.exe',
      createProfile: async () => profile,
      createProcesses: () => fakeProcesses(),
    });
    const discovered = await adapter.discover({ protocol: 'claude-code-cli' });
    expect(discovered.status).toBe('catalog');
    expect(discovered.models[0].availability).toBe('catalog');
    await expect(
      adapter.qualifyTurn!({ protocol: 'claude-code-cli', modelId: 'actual-alias' }),
    ).resolves.toMatchObject({
      toolIsolation: 'verified',
      exactResume: true,
      executableVersion: '2.1.278',
    });
    await expect(
      adapter.qualifyTurn!({ protocol: 'claude-code-cli', modelId: 'missing-choice' }),
    ).rejects.toThrow('selected-model-unavailable');
    for (const processes of [fakeProcesses(false), fakeProcesses(true, 'not-a-version')]) {
      const invalid = createClaudeCodeCliAdapter({
        qualifyCompatibility: qualifyFixtureCompatibility,
        loadSdk: async () => f.sdk,
        resolveExecutable: async () => 'selected.exe',
        createProfile: async () => profile,
        createProcesses: () => processes,
      });
      await expect(
        invalid.qualifyTurn!({ protocol: 'claude-code-cli', modelId: 'actual-alias' }),
      ).rejects.toThrow('qualification:');
    }
    expect(f.observed.prompts).toEqual([]);
  });
  it('qualifies a fresh compatible version without reusing the old version fact', async () => {
    const f = fakeSdk();
    const observations = [
      fakeProcesses(),
      fakeProcesses(),
      fakeProcesses(true, '2.2.0-beta.1+owned'),
    ];
    let index = 0;
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      loadSdk: async () => f.sdk,
      resolveExecutable: async () => 'selected.exe',
      createProfile: async () => profile,
      createProcesses: () => observations[index++],
    });
    expect((await adapter.discover({ protocol: 'claude-code-cli' })).version).toBe('2.1.278');
    const qualified = await adapter.qualifyTurn!({
      protocol: 'claude-code-cli',
      modelId: 'actual-alias',
    });
    expect(qualified).toMatchObject({
      executableVersion: '2.1.278',
      toolIsolation: 'verified',
      thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
    });
    await expect(
      adapter.qualifyTurn!({ protocol: 'claude-code-cli', modelId: 'actual-alias' }),
    ).resolves.toMatchObject({
      executableVersion: '2.2.0-beta.1+owned',
      toolIsolation: 'verified',
    });
    for (const owned of observations) {
      expect(owned.command).toHaveBeenCalledWith(
        'selected.exe',
        ['--version'],
        profile.env,
        profile.cwd,
        expect.any(AbortSignal),
      );
      expect(owned.close).toHaveBeenCalled();
    }
    expect(f.observed.prompts).toEqual([]);
  });
  it('invalidates prior availability on a new code identity and preserves a concrete required-contract refusal', async () => {
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'assistant',
        message: {
          id: 'answer',
          model: 'claude-actual',
          content: [{ type: 'text', text: 'complete' }],
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'result',
        uuid: 'done',
        subtype: 'success',
        result: 'complete',
        usage: { input_tokens: 4, output_tokens: 3 },
      } as unknown as SDKMessage);
    });
    let identity = 'code-A';
    const compatible = vi.fn(async () => ({
      identity,
      artifacts: ['owned-sdk.mjs'],
      assertCurrent: async () => undefined,
    }));
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: compatible,
      loadSdk: async () => f.sdk,
      resolveExecutable: async () => 'selected.exe',
      createProfile: async () => profile,
      createProcesses: () => fakeProcesses(),
    });
    expect(await adapter.discover({ protocol: 'claude-code-cli' })).toMatchObject({
      status: 'catalog',
    });
    await adapter.runTurn(input(), callbacks());
    expect(await adapter.discover({ protocol: 'claude-code-cli' })).toMatchObject({
      status: 'ready',
      models: [{ availability: 'available' }],
    });
    identity = 'code-B';
    expect(await adapter.discover({ protocol: 'claude-code-cli' })).toMatchObject({
      status: 'catalog',
      models: [{ availability: 'catalog' }],
    });
    compatible.mockRejectedValue(new Error('claude-cli-compatibility-original-image'));
    await expect(
      adapter.qualifyTurn!({ protocol: 'claude-code-cli', modelId: 'actual-alias' }),
    ).rejects.toThrow('claude-cli-compatibility-original-image');
    expect(f.observed.prompts).toHaveLength(1);
  });
  it('discovers catalog without a user prompt or fake authenticated model availability', async () => {
    const f = fakeSdk();
    const processes = fakeProcesses(false);
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      loadSdk: async () => f.sdk,
      resolveExecutable: async () => 'selected.exe',
      createProfile: async () => profile,
      createProcesses: () => processes,
    });
    const discovery = await adapter.discover({ protocol: 'claude-code-cli' });
    expect(discovery.status).toBe('not-authenticated');
    expect(discovery.models[0]).toMatchObject({ id: 'actual-alias', availability: 'catalog' });
    expect(f.observed.prompts).toEqual([]);
    expect(f.observed.options).toMatchObject({
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      persistSession: false,
      plugins: [],
      skills: [],
      agents: {},
    });
    expect(processes.close).toHaveBeenCalled();
  });
  it('qualifies API configuration without claiming CLI login or model entitlement, and promotes only actual success', async () => {
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'assistant',
        message: {
          id: 'api-answer',
          model: 'claude-actual',
          content: [{ type: 'text', text: 'configured gateway reply' }],
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'result',
        uuid: 'api-result',
        subtype: 'success',
        result: 'configured gateway reply',
        usage: { input_tokens: 4, output_tokens: 3 },
      } as unknown as SDKMessage);
    }, 'configured-gateway');
    const processes = fakeProcesses(false);
    const apiProfile = {
      ...profile,
      env: {
        ...profile.env,
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:12345/private-path?query=hidden',
        ANTHROPIC_AUTH_TOKEN: 'fixture-only',
      },
      configuration: {
        configurationSource: 'api-config' as const,
        authenticationMethod: 'auth-token' as const,
        configurationEndpoint: 'http://127.0.0.1:12345',
      },
    };
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      loadSdk: async () => f.sdk,
      resolveExecutable: async () => 'selected.exe',
      createProfile: async () => apiProfile,
      createProcesses: () => processes,
    });
    const configured = await adapter.discover({ protocol: 'claude-code-cli' });
    expect(configured).toMatchObject({
      status: 'catalog',
      configurationSource: 'api-config',
      authenticationMethod: 'auth-token',
      configurationEndpoint: 'http://127.0.0.1:12345',
    });
    expect(configured.models[0].availability).toBe('catalog');
    expect(f.observed.prompts).toHaveLength(0);
    expect(await adapter.runTurn(input(), callbacks())).toMatchObject({
      text: 'configured gateway reply',
    });
    expect(await adapter.discover({ protocol: 'claude-code-cli' })).toMatchObject({
      status: 'ready',
      models: [{ availability: 'available' }],
    });
    expect(processes.command).toHaveBeenCalledTimes(3); // Version only; API readiness is never inferred from auth status.
    expect(f.observed.options?.env).toMatchObject({
      ANTHROPIC_AUTH_TOKEN: 'fixture-only',
      ANTHROPIC_BASE_URL: apiProfile.env.ANTHROPIC_BASE_URL,
    });
  });
  it('preserves selected model, synchronous JSON text transport and output/thinking controls, returning actual usage', async () => {
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'assistant',
        message: {
          id: 'answer',
          model: 'claude-actual',
          content: [{ type: 'text', text: '{"正文":"你好"}' }],
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'result',
        uuid: 'result',
        subtype: 'success',
        result: '{"正文":"你好"}',
        usage: { input_tokens: 4, output_tokens: 3 },
      } as unknown as SDKMessage);
    });
    const observed = callbacks();
    const turn = createClaudeTurn(
      f.sdk,
      input({
        generation: { responseMode: 'json' },
        maxOutputTokens: 2048,
        thinking: { level: 'high' },
      }),
      observed,
      profile,
      fakeProcesses(),
    );
    expect(await turn.run()).toMatchObject({
      text: '{"正文":"你好"}',
      usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 },
    });
    expect(f.observed.options).toMatchObject({
      model: 'actual-alias',
      env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2048' },
      thinking: { type: 'adaptive' },
      effort: 'high',
    });
    expect(f.observed.options?.maxTurns).toBeUndefined();
    expect(f.observed.prompts).toHaveLength(1);
  });
  it('keeps the requested API alias while recording a different third-party response identity once per response', async () => {
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: {
            id: 'gateway-response',
            model: 'fixture-gateway-backend',
            usage: { input_tokens: 9 },
          },
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      } as unknown as SDKMessage);
      queue.push({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'gateway actual reply' },
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'stream_event',
        event: { type: 'message_stop' },
      } as unknown as SDKMessage);
      queue.push({
        type: 'assistant',
        message: {
          id: 'gateway-response',
          model: 'fixture-gateway-backend',
          content: [{ type: 'text', text: 'gateway actual reply' }],
          usage: { input_tokens: 9, output_tokens: 3 },
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'result',
        uuid: 'gateway-result',
        subtype: 'success',
        result: 'gateway actual reply',
        usage: { input_tokens: 9, output_tokens: 3 },
      } as unknown as SDKMessage);
    }, 'firstParty'); // CLI label cannot establish the configured gateway backend.
    const apiProfile = {
      ...profile,
      env: {
        ...profile.env,
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:12345/gateway',
        ANTHROPIC_AUTH_TOKEN: 'fixture-only',
      },
      configuration: {
        configurationSource: 'api-config' as const,
        authenticationMethod: 'auth-token' as const,
        configurationEndpoint: 'http://127.0.0.1:12345',
      },
    };
    const observed = callbacks();
    expect(
      await createClaudeTurn(f.sdk, input(), observed, apiProfile, fakeProcesses()).run(),
    ).toMatchObject({
      text: 'gateway actual reply',
      reportedModelIds: ['fixture-gateway-backend'],
      usage: { promptTokens: 9, completionTokens: 3, totalTokens: 12 },
    });
    expect(observed.onModelIdentity).toHaveBeenCalledExactlyOnceWith(
      { requestedModelId: 'actual-alias', reportedModelId: 'fixture-gateway-backend' },
      'claude-model:gateway-response',
    );
    expect(observed.onAssistant).not.toHaveBeenCalled();
    expect(f.observed.options?.model).toBe('actual-alias');
    expect(f.observed.options?.env?.ANTHROPIC_BASE_URL).toBe(apiProfile.env.ANTHROPIC_BASE_URL);
  });
  it('retains rejected official-route model/usage facts and the first error despite throwing SDK/process/profile cleanup', async () => {
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'assistant',
        message: {
          id: 'rejected-model',
          model: 'fixture-wrong-model',
          content: [{ type: 'text', text: 'must not be delivered' }],
          usage: { input_tokens: 11, output_tokens: 7 },
        },
      } as unknown as SDKMessage);
    });
    f.observed.close.mockImplementation(() => {
      throw new Error('Operation aborted');
    });
    const owned = fakeProcesses();
    vi.mocked(owned.close).mockRejectedValue(new Error('fixture cleanup failed'));
    const selectedProfile = {
      ...profile,
      close: vi.fn(async () => {
        throw new Error('fixture profile failed');
      }),
    };
    const adapter = createClaudeCodeCliAdapter({
      qualifyCompatibility: qualifyFixtureCompatibility,
      loadSdk: async () => f.sdk,
      resolveExecutable: async () => 'selected.exe',
      createProfile: async () => selectedProfile,
      createProcesses: () => owned,
    });
    const observed = callbacks();
    const error = await adapter.runTurn(input(), observed).catch((error) => error);
    expect(error).toBeInstanceOf(ClaudeCliTurnError);
    expect(error).toMatchObject({
      message: 'claude-cli-observed-model-mismatch',
      usageComplete: false,
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
      reportedModelIds: ['fixture-wrong-model'],
      cleanupFailures: [
        'claude-cli-query-cleanup-failed',
        'claude-cli-process-cleanup-failed',
        'claude-cli-profile-cleanup-failed',
      ],
    });
    expect(observed.onModelIdentity).toHaveBeenCalledWith(
      { requestedModelId: 'actual-alias', reportedModelId: 'fixture-wrong-model' },
      'claude-model:rejected-model',
    );
    expect(observed.onUsage).toHaveBeenCalledWith(
      { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
      expect.any(String),
    );
    expect(observed.onDelta).not.toHaveBeenCalled();
    expect(observed.onAssistant).not.toHaveBeenCalled();
    expect(selectedProfile.close).toHaveBeenCalled();
    expect(owned.close).toHaveBeenCalled();
  });
  it('rejects conflicting reported identities within one response without releasing successor effects', async () => {
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: {
            id: 'conflicting-response',
            model: 'fixture-first',
            usage: { input_tokens: 6 },
          },
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'assistant',
        message: {
          id: 'conflicting-response',
          model: 'fixture-second',
          content: [{ type: 'text', text: 'conflicting' }],
          usage: { input_tokens: 6, output_tokens: 2 },
        },
      } as unknown as SDKMessage);
    });
    const observed = callbacks();
    const apiProfile = {
      ...profile,
      configuration: {
        configurationSource: 'api-config' as const,
        authenticationMethod: 'api-key' as const,
        configurationEndpoint: 'https://fixture.invalid',
      },
    };
    const error = await createClaudeTurn(f.sdk, input(), observed, apiProfile, fakeProcesses())
      .run()
      .catch((error) => error);
    expect(error).toMatchObject({
      message: 'claude-cli-observed-model-conflict',
      reportedModelIds: ['fixture-first', 'fixture-second'],
      usage: { promptTokens: 6, completionTokens: 2, totalTokens: 8 },
      usageComplete: false,
    });
    expect(observed.onAssistant).not.toHaveBeenCalled();
    expect(observed.onDelta).not.toHaveBeenCalled();
  });
  it('surfaces a queued provider output failure before a host control waiter rejects during SDK cleanup', async () => {
    let rejectWait: ((error: Error) => void) | undefined;
    const wait = new Promise<readonly { id: string; output: string; isError: boolean }[]>(
      (_resolve, reject) => {
        rejectWait = reject;
      },
    );
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'assistant',
        message: {
          id: 'capped-tool-response',
          model: 'claude-actual',
          content: [
            {
              type: 'tool_use',
              id: 'pending-author',
              name: 'mcp__closure__read_fixture',
              input: { value: 'pending' },
            },
          ],
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'assistant',
        error: 'max_output_tokens',
        message: { id: 'capped-tool-response', model: 'claude-actual', content: [] },
      } as unknown as SDKMessage);
      queue.push({
        type: 'result',
        uuid: 'capped-result',
        subtype: 'error_during_execution',
        usage: { input_tokens: 7, output_tokens: 9 },
      } as unknown as SDKMessage);
      setTimeout(() => rejectWait?.(new Error('Query closed before response received')), 20);
    });
    const observed = { ...callbacks(), onAssistant: vi.fn(async () => wait) };
    const error = await createClaudeTurn(
      f.sdk,
      input({ mode: 'closure-tools', tools: [tool] }),
      observed,
      profile,
      fakeProcesses(),
    )
      .run()
      .catch((error) => error);
    expect(error).toMatchObject({
      message: 'claude-cli-max-output-tokens',
      usage: { promptTokens: 7, completionTokens: 9, totalTokens: 16 },
      usageComplete: false,
    });
    expect(observed.onUsage).toHaveBeenCalledWith(
      { promptTokens: 7, completionTokens: 9, totalTokens: 16 },
      expect.any(String),
    );
    await wait.catch(() => undefined); // Consume the simulated SDK control cleanup; no late test work remains.
  });
  it.each([false, true])(
    'cleans up a committed native terminal when the SDK closes before interrupt replies; caller already aborted=%s',
    async (callerAborted) => {
      let entered: (() => void) | undefined;
      const hostEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let rejectHost: ((reason: Error) => void) | undefined;
      const host = new Promise<readonly { id: string; output: string; isError: boolean }[]>(
        (_resolve, reject) => {
          rejectHost = reject;
        },
      );
      let rejectInterrupt: ((reason: Error) => void) | undefined;
      const f = fakeSdk(async (queue) => {
        queue.push({
          type: 'assistant',
          message: {
            id: 'terminal-response',
            model: 'claude-actual',
            content: [
              { type: 'text', text: '73 / 3 / blue' },
              {
                type: 'tool_use',
                id: 'terminal-call',
                name: 'mcp__closure__read_fixture',
                input: { value: 'terminal' },
              },
            ],
          },
        } as unknown as SDKMessage);
        queue.push({
          type: 'result',
          uuid: 'terminal-result',
          subtype: 'success',
          usage: { input_tokens: 10, output_tokens: 6 },
        } as unknown as SDKMessage);
      });
      f.observed.interrupt.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectInterrupt = reject;
          }),
      );
      f.observed.close.mockImplementation(() => {
        rejectInterrupt?.(new Error('Query closed before response received'));
      });
      const native = new AbortController();
      const processes = fakeProcesses();
      const observed = {
        ...callbacks(),
        onAssistant: vi.fn(async () => {
          entered?.();
          return host;
        }),
      };
      const turn = createClaudeTurn(
        f.sdk,
        input({ mode: 'closure-tools', tools: [tool], signal: native.signal }),
        observed,
        profile,
        processes,
      );
      const running = turn.run();
      void running.catch(() => undefined);
      await hostEntered;
      const reason = new DOMException(
        'native terminal tool committed; no provider continuation',
        'AbortError',
      );
      if (callerAborted) native.abort(reason);
      const cancelled = turn.cancel('native-terminal-committed');
      rejectHost?.(reason);
      await expect(cancelled).resolves.toBeUndefined();
      await expect(running).rejects.toMatchObject({
        name: 'AbortError',
        usageComplete: false,
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
        reportedModelIds: ['claude-actual'],
      });
      expect(f.observed.interrupt).toHaveBeenCalledTimes(1);
      expect(f.observed.close).toHaveBeenCalled();
      expect(processes.close).toHaveBeenCalled();
      expect(native.signal.aborted).toBe(callerAborted);
      expect(f.observed.prompts).toHaveLength(1);
      expect(observed.onAssistant).toHaveBeenCalledTimes(1);
    },
  );
  it('does not turn an unexpected terminal interrupt failure into success', async () => {
    const f = fakeSdk();
    f.observed.interrupt.mockRejectedValue(new Error('fixture unexpected interrupt failure'));
    const turn = createClaudeTurn(f.sdk, input(), callbacks(), profile, fakeProcesses());
    const running = turn.run();
    void running.catch(() => undefined);
    await vi.waitFor(() => {
      expect(f.observed.options).toBeDefined();
    });
    await expect(turn.cancel('native-terminal-committed')).rejects.toThrow(
      'fixture unexpected interrupt failure',
    );
    await expect(running).rejects.toMatchObject({ name: 'AbortError', usageComplete: false });
  });
  it.each(['invalid-json', 'wrong-model', 'provider-error', 'missing-result'])(
    'fails explicitly for %s with no retry',
    async (condition) => {
      const f = fakeSdk(async (queue) => {
        if (condition === 'missing-result') {
          queue.close();
          return;
        }
        queue.push({
          type: 'assistant',
          message: {
            id: 'answer',
            model: condition === 'wrong-model' ? 'glm-unexpected' : 'claude-actual',
            content: [{ type: 'text', text: 'not JSON' }],
          },
        } as unknown as SDKMessage);
        queue.push({
          type: 'result',
          uuid: 'result',
          subtype: condition === 'provider-error' ? 'error_during_execution' : 'success',
          result: 'not JSON',
          usage: { input_tokens: 8, output_tokens: 1 },
        } as unknown as SDKMessage);
      });
      const observed = callbacks();
      await expect(
        createClaudeTurn(
          f.sdk,
          input({
            generation:
              condition === 'invalid-json' ? { outputSchema: { type: 'object' } } : undefined,
          }),
          observed,
          profile,
          fakeProcesses(),
        ).run(),
      ).rejects.toThrow();
      expect(f.observed.prompts).toHaveLength(1);
      expect(f.observed.close).toHaveBeenCalled();
      if (condition === 'provider-error')
        expect(observed.onUsage).toHaveBeenCalledWith(
          { promptTokens: 8, completionTokens: 1, totalTokens: 9 },
          expect.any(String),
        );
    },
  );
  it('keeps synchronous response transport as plain text and rejects schema violations or unsupported keywords before input', async () => {
    const f = fakeSdk(async (queue) => {
      queue.push({
        type: 'assistant',
        message: {
          id: 'sync-answer',
          model: 'claude-actual',
          content: [{ type: 'text', text: 'plain synchronous reply' }],
        },
      } as unknown as SDKMessage);
      queue.push({
        type: 'result',
        uuid: 'sync-result',
        subtype: 'success',
        result: 'plain synchronous reply',
      } as unknown as SDKMessage);
    });
    expect(
      await createClaudeTurn(
        f.sdk,
        input({ generation: { responseMode: 'json' } }),
        callbacks(),
        profile,
        fakeProcesses(),
      ).run(),
    ).toMatchObject({ text: 'plain synchronous reply' });
    expect(f.observed.options?.systemPrompt).toMatchObject({ prompt: 'native instructions' });
    const bad = fakeSdk();
    await expect(
      createClaudeTurn(
        bad.sdk,
        input({ generation: { outputSchema: { type: 'string', unsupportedKeyword: '^x' } } }),
        callbacks(),
        profile,
        fakeProcesses(),
      ).run(),
    ).rejects.toThrow('output-schema-unsupported');
    expect(bad.observed.prompts).toHaveLength(0);
    expect(bad.observed.options).toBeUndefined();
    const schema = claudeStructuredOutput({
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 1 },
        count: { type: 'integer', minimum: 1 },
        decision: { enum: ['yes', 'no'] },
      },
      required: ['text', 'count', 'decision'],
      additionalProperties: false,
    });
    expect(() => schema.validate('{"text":"😀","count":1,"decision":"yes"}')).not.toThrow();
    for (const text of [
      '{"text":"😀","count":0,"decision":"yes"}',
      '{"text":"😀","count":1,"decision":"maybe"}',
      '{"text":"😀","count":1,"decision":"yes","extra":true}',
      '{"text":"😀","count":1}',
    ])
      expect(() => schema.validate(text)).toThrow('output-schema-invalid');
    expect(() =>
      claudeStructuredOutput({ oneOf: [{ type: 'number' }, { type: 'integer' }] }).validate('1'),
    ).toThrow('output-schema-invalid');
    expect(() =>
      claudeStructuredOutput({
        type: 'object',
        properties: { hidden: { $ref: 'https://forbidden' } },
      }),
    ).toThrow('schema-unsupported');
    const nested = claudeStructuredOutput({
      definitions: {
        item: {
          type: 'object',
          properties: {
            status: { anyOf: [{ const: 'accepted' }, { const: 'denied' }] },
            url: { type: 'string', format: 'uri' },
          },
          required: ['status', 'url'],
          additionalProperties: false,
        },
      },
      type: 'array',
      items: { $ref: '#/definitions/item' },
      minItems: 1,
      uniqueItems: true,
    });
    expect(() =>
      nested.validate('[{"status":"accepted","url":"https://example.test"}]'),
    ).not.toThrow();
    for (const value of [
      '[]',
      '[{"status":"unknown","url":"https://example.test"}]',
      '[{"status":"accepted","url":"bad"}]',
      '[{"status":"accepted","url":"https://example.test"},{"status":"accepted","url":"https://example.test"}]',
    ])
      expect(() => nested.validate(value)).toThrow('output-schema-invalid');
  });
  it('assembles a complete SDK batch before host effects; PreToolUse can wait before message_stop', async () => {
    let release: (() => void) | undefined;
    const hostWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const effects: string[] = [];
    const f = fakeSdk(async (queue, options, _user, handlers) => {
      const send = (event: unknown) =>
        queue.push({ type: 'stream_event', session_id: 'external', event } as SDKMessage);
      send({ type: 'message_start', message: { id: 'response' } });
      for (const [index, call] of batch.toolCalls.entries())
        send({
          type: 'content_block_start',
          index,
          content_block: {
            type: 'tool_use',
            id: call.id,
            name: 'mcp__closure__' + call.name,
            input: call.arguments,
          },
        });
      const guard = options.hooks!.PreToolUse![0].hooks[0] as HookCallback;
      const prepared = batch.toolCalls.map((call) =>
        guard(
          {
            hook_event_name: 'PreToolUse',
            session_id: 'external',
            cwd: 'owned',
            transcript_path: 'owned',
            tool_name: 'mcp__closure__' + call.name,
            tool_input: call.arguments,
            tool_use_id: call.id,
          },
          call.id,
          { signal: new AbortController().signal },
        ),
      );
      send({ type: 'message_stop' });
      const outputs = await Promise.all(prepared);
      for (const [index, output] of outputs.entries()) {
        const args = ('hookSpecificOutput' in output ? output.hookSpecificOutput : undefined) as {
          updatedInput: Record<string, unknown>;
        };
        await handlers[1]({ params: { name: tool.id, arguments: args.updatedInput } });
        effects.push('cli-result:' + batch.toolCalls[index].id);
      }
      queue.push({
        type: 'result',
        uuid: 'result',
        subtype: 'success',
        result: 'complete',
      } as unknown as SDKMessage);
    });
    const observed = {
      ...callbacks(),
      onAssistant: vi.fn(async (received: CliAssistantBatch) => {
        expect(received.toolCalls).toEqual(batch.toolCalls);
        effects.push('native-complete-batch');
        await hostWait;
        effects.push('native-admitted-successor');
        return received.toolCalls.map((call) => ({
          id: call.id,
          output: 'result ' + call.id,
          isError: false,
        }));
      }),
    };
    const running = createClaudeTurn(
      f.sdk,
      input({ mode: 'closure-tools', tools: [tool] }),
      observed,
      profile,
      fakeProcesses(),
    ).run();
    await vi.waitFor(() => expect(effects).toEqual(['native-complete-batch']));
    release?.();
    expect((await running).text).toBe('complete');
    expect(effects).toEqual([
      'native-complete-batch',
      'native-admitted-successor',
      'cli-result:a',
      'cli-result:b',
    ]);
  });
  it('cancels an active SDK generation and allows a fresh intentional next turn', async () => {
    const f = fakeSdk(async () => {
      await new Promise<void>(() => undefined);
    });
    const controller = new AbortController();
    const observed = callbacks();
    const processes = fakeProcesses();
    const turn = createClaudeTurn(
      f.sdk,
      input({ signal: controller.signal }),
      observed,
      profile,
      processes,
    );
    const running = turn.run();
    await vi.waitFor(() => expect(f.observed.prompts).toHaveLength(1));
    const reason = abortError();
    controller.abort(reason);
    await expect(running).rejects.toMatchObject({ name: 'AbortError', cause: reason });
    await expect(turn.cancel('native-abort')).resolves.toBeUndefined();
    expect(f.observed.interrupt).toHaveBeenCalledTimes(1);
    expect(f.observed.close).toHaveBeenCalled();
    expect(processes.close).toHaveBeenCalled();
    expect(observed.onUsage).not.toHaveBeenCalled();
    await expect(abortable(new Promise(() => undefined), controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
describe('Claude filesystem/environment and Windows process boundary', () => {
  it('automatically selects the known OAuth source when no API configuration is selected', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'closure-claude-source-'));
    cleanup.push(home);
    const sources = { home, env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-only-token' } };
    const first = await createClaudeProfile(undefined, sources);
    const second = await createClaudeProfile(undefined, sources);
    try {
      expect(first.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('fixture-only-token');
      expect(second.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('fixture-only-token');
      expect(first.identity).toBe(second.identity);
      expect('ANTHROPIC_BASE_URL' in first.env).toBe(false);
    } finally {
      await first.close();
      await second.close();
    }
  });
  it('filters ambient GLM/auth/proxy/customization variables and copies only explicitly selected OAuth', async () => {
    const env = claudeEnvironment('owned', {
      PATH: 'path',
      ANTHROPIC_BASE_URL: 'forbidden',
      ANTHROPIC_AUTH_TOKEN: 'secret',
      HTTP_PROXY: 'forbidden',
      CLAUDE_CONFIG_DIR: 'private',
      NODE_OPTIONS: '--require forbidden',
    });
    expect(env).toMatchObject({
      PATH: process.platform === 'darwin' ? darwinPath({ PATH: 'path' }) : 'path',
      HOME: 'owned',
    });
    for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'HTTP_PROXY', 'NODE_OPTIONS'])
      expect(key in env).toBe(false);
    const selected = await mkdtemp(path.join(tmpdir(), 'closure-claude-reference-'));
    cleanup.push(selected);
    await writeFile(
      path.join(selected, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: { accessToken: 'fixture-only', scopes: [] },
        private: 'ignored',
      }),
    );
    await writeFile(
      path.join(selected, 'settings.json'),
      '{"env":{"ANTHROPIC_BASE_URL":"forbidden"}}',
    );
    const isolated = await createClaudeProfile(path.join(selected, '.credentials.json'));
    const files = await readdir(path.join(isolated.cwd, 'claude'));
    expect(files).toEqual(['.credentials.json']);
    expect(
      JSON.parse(await readFile(path.join(isolated.cwd, 'claude', '.credentials.json'), 'utf8')),
    ).toEqual({ claudeAiOauth: { accessToken: 'fixture-only', scopes: [] } });
    await isolated.close();
    expect(await readFile(path.join(selected, 'settings.json'), 'utf8')).toContain('forbidden');
  });
  it('uses the same minimal default or explicit third-party settings while excluding private customization', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'closure-claude-settings-'));
    cleanup.push(home);
    const settingsDir = path.join(home, '.claude');
    await mkdir(settingsDir);
    const settings = path.join(settingsDir, 'settings.json');
    await writeFile(
      settings,
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: 'fixture-settings-token',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:12345/proxy?private=query',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5[1M]',
          ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'Third party display',
          ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5[1M]',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'fixture-fast',
          ANTHROPIC_DEFAULT_MODEL: 'sonnet',
          NODE_OPTIONS: '--require forbidden',
          HTTP_PROXY: 'forbidden',
          CLAUDE_CODE_OAUTH_TOKEN: 'not-selected',
        },
        hooks: { SessionStart: ['forbidden'] },
        enabledPlugins: { private: true },
        permissions: { defaultMode: 'bypassPermissions' },
        apiKeyHelper: 'forbidden',
        model: 'haiku',
      }),
    );
    const source = {
      home,
      env: {
        ANTHROPIC_BASE_URL: 'https://ambient.invalid',
        ANTHROPIC_AUTH_TOKEN: 'ambient-ignored',
        ANTHROPIC_API_KEY: 'ambient-key-never-forwarded',
        HTTP_PROXY: 'forbidden',
      },
    };
    const normal = await createClaudeProfile(undefined, source);
    const explicit = await createClaudeProfile(settings, { home, env: {} });
    try {
      expect(normal.configuration).toEqual({
        configurationSource: 'api-config',
        authenticationMethod: 'auth-token',
        configurationEndpoint: 'http://127.0.0.1:12345',
      });
      expect(normal.env).toMatchObject({
        ANTHROPIC_AUTH_TOKEN: 'fixture-settings-token',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5[1M]',
        ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'Third party display',
        ANTHROPIC_MODEL: 'haiku',
      });
      for (const key of [
        'NODE_OPTIONS',
        'HTTP_PROXY',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'ANTHROPIC_API_KEY',
      ])
        expect(key in normal.env).toBe(false);
      expect(normal.identity).toBe(explicit.identity);
      expect(await readdir(path.join(normal.cwd, 'claude'))).toEqual([]);
      expect(explicit.env.ANTHROPIC_AUTH_TOKEN).toBe(normal.env.ANTHROPIC_AUTH_TOKEN);
      expect(normal.configuration?.configurationEndpoint).not.toContain('private');
    } finally {
      await normal.close();
      await explicit.close();
    }
  });
  it('selects explicit API environment references and rejects invalid routes without exposing secret values', async () => {
    const api = await createClaudeProfile('env:ANTHROPIC_API_KEY', {
      env: {
        ANTHROPIC_API_KEY: 'fixture-api-key',
        ANTHROPIC_AUTH_TOKEN: 'not-selected',
        ANTHROPIC_BASE_URL: 'https://gateway.invalid/api',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'custom-model',
      },
    });
    try {
      expect(api.configuration).toEqual({
        configurationSource: 'api-config',
        authenticationMethod: 'api-key',
        configurationEndpoint: 'https://gateway.invalid',
      });
      expect('ANTHROPIC_AUTH_TOKEN' in api.env).toBe(false);
      expect(api.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('custom-model');
    } finally {
      await api.close();
    }
    await expect(
      createClaudeProfile('env:ANTHROPIC_AUTH_TOKEN', {
        env: {
          ANTHROPIC_AUTH_TOKEN: 'secret-marker',
          ANTHROPIC_BASE_URL: 'https://secret-marker:password@gateway.invalid',
        },
      }),
    ).rejects.toThrow(/^claude-cli-api-endpoint-invalid$/);
    await expect(createClaudeProfile('env:NODE_OPTIONS', { env: {} })).rejects.toThrow(
      /^claude-cli-auth-reference-invalid$/,
    );
  });
  it('resolves official Windows shims to the selected exe without running their shell source', async () => {
    if (process.platform !== 'win32') return;
    const dir = await mkdtemp(path.join(tmpdir(), 'Closure 路径 空格-'));
    cleanup.push(dir);
    const { mkdir } = await import('node:fs/promises');
    const exe = path.join(dir, 'node_modules/@anthropic-ai/claude-code/bin/claude.exe');
    await mkdir(path.dirname(exe), { recursive: true });
    await writeFile(exe, 'not executed');
    const shim = path.join(dir, 'claude.ps1');
    await writeFile(
      shim,
      '& "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe" $args',
    );
    const commandShim = path.join(dir, 'claude.cmd');
    await writeFile(
      commandShim,
      '"%~dp0/node_modules/@anthropic-ai/claude-code/bin/claude.exe" %*',
    );
    const adapter = createClaudeCodeCliAdapter();
    const canonical = await realpath(exe);
    for (const selected of [exe, shim, commandShim])
      expect(
        await adapter.resolveExecutable!({ protocol: 'claude-code-cli', executable: selected }),
      ).toBe(canonical);
    vi.stubEnv('PATH', dir);
    expect(await resolveClaudeExecutable('claude')).toBe(canonical);
    expect(
      await adapter.resolveExecutable!({ protocol: 'claude-code-cli', executable: 'claude' }),
    ).toBe(canonical);
    const untrusted = path.join(dir, 'bad.cmd');
    await writeFile(untrusted, 'echo fake');
    expect(await resolveClaudeExecutable(untrusted)).toBeUndefined();
    await expect(
      adapter.resolveExecutable!({ protocol: 'claude-code-cli', executable: untrusted }),
    ).rejects.toThrow('claude-cli-executable-not-found');
    await expect(
      adapter.resolveExecutable!({
        protocol: 'claude-code-cli',
        executable: path.join(dir, 'missing.exe'),
      }),
    ).rejects.toThrow('claude-cli-executable-not-found');
  });
  it('runs argv with Chinese/spaces literally and closes only its owned process', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'Closure 中文 argv-'));
    cleanup.push(cwd);
    const owned = new OwnedClaudeProcesses();
    const controller = new AbortController();
    const literal = '中文 空格 & not-a-shell-command';
    expect(
      await owned.command(
        process.execPath,
        ['-e', 'process.stdout.write(process.argv[1])', literal],
        claudeEnvironment(cwd),
        cwd,
        controller.signal,
      ),
    ).toEqual({ code: 0, stdout: literal });
    const child = owned.spawn({
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      env: claudeEnvironment(cwd),
      cwd,
      signal: controller.signal,
    });
    await owned.close();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    await owned.close(); // Already-exited PID never receives another tree kill.
  });
  it('Linux claudeEnvironment preserves TMPDIR, valid proxies/CA/locale, loopback NO_PROXY, and rejects invalid proxies', () => {
    const env = claudeEnvironment(
      'owned',
      {
        PATH: '/usr/bin',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        HTTP_PROXY: 'forbidden',
        NO_PROXY: 'internal.corp',
        SSL_CERT_FILE: '/etc/ssl/certs/ca.pem',
        NODE_EXTRA_CA_CERTS: 'relative/not-allowed.pem',
        LANG: 'en_US.UTF-8',
        NODE_OPTIONS: '--require evil',
      },
      'linux',
    );
    expect(env.TMPDIR).toBe(path.join('owned', 'tmp'));
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect('HTTP_PROXY' in env).toBe(false);
    expect('NODE_OPTIONS' in env).toBe(false);
    expect('NODE_EXTRA_CA_CERTS' in env).toBe(false);
    expect(env.SSL_CERT_FILE).toBe('/etc/ssl/certs/ca.pem');
    expect(env.LANG).toBe('en_US.UTF-8');
    expect(env.NO_PROXY).toBe('127.0.0.1,localhost,::1,internal.corp');
    expect(env.no_proxy).toBe('127.0.0.1,localhost,::1,internal.corp');

    const defaultPortEnv = claudeEnvironment(
      'owned',
      {
        PATH: '/usr/bin',
        HTTP_PROXY: 'http://proxy.corp:80',
        HTTPS_PROXY: 'https://proxy.corp:443',
        http_proxy: 'http://proxy.corp',
        https_proxy: 'https://proxy.corp',
        ALL_PROXY: 'socks5://proxy.corp',
        all_proxy: 'http://proxy.corp:0',
      },
      'linux',
    );
    expect(defaultPortEnv.HTTP_PROXY).toBe('http://proxy.corp:80');
    expect(defaultPortEnv.HTTPS_PROXY).toBe('https://proxy.corp:443');
    expect(defaultPortEnv.http_proxy).toBe('http://proxy.corp');
    expect(defaultPortEnv.https_proxy).toBe('https://proxy.corp');
    expect('ALL_PROXY' in defaultPortEnv).toBe(false);
    expect('all_proxy' in defaultPortEnv).toBe(false);
  });
  it('resolves POSIX symlinks to executable claude binaries and falls back on kill(-pid) EPERM', async () => {
    if (process.platform !== 'win32') {
      const dir = await mkdtemp(path.join(tmpdir(), 'closure-claude-symlink-'));
      cleanup.push(dir);
      const binDir = path.join(dir, 'bin');
      const targetDir = path.join(dir, 'lib', 'node_modules', '@anthropic-ai', 'claude-code');
      await mkdir(binDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });
      const targetFile = path.join(targetDir, 'cli.js');
      await writeFile(targetFile, '#!/usr/bin/env node\n', 'utf8');
      await chmod(targetFile, 0o755);
      const linkFile = path.join(binDir, 'claude');
      await symlink(targetFile, linkFile);
      expect(await resolveClaudeExecutable(linkFile)).toBe(await realpath(targetFile));
      // Non-executable target must be rejected on POSIX.
      await chmod(targetFile, 0o644);
      expect(await resolveClaudeExecutable(linkFile)).toBeUndefined();
    }
    if (process.platform !== 'win32') {
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      });
      const childKill = vi.fn(() => true);
      try {
        await expect(
          killOwnedClaudeProcess({
            pid: 987654,
            exitCode: null,
            signalCode: null,
            kill: childKill,
          } as never),
        ).resolves.toBeUndefined();
        expect(childKill).toHaveBeenCalledWith('SIGKILL');
      } finally {
        killSpy.mockRestore();
      }
    }
  });
});
