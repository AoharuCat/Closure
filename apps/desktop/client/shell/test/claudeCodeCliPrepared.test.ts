import { afterEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
  HookCallback,
} from '@closure/claude-cli-sdk';
import type { CliTurnInput, CliTurnCallbacks, PiNativeToolSpec } from '@closure/shared-contracts';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import {
  createClaudeProfile,
  type ClaudeProfile,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import {
  abortError,
  type OwnedClaudeProcesses,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import type { ClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import type { ClaudeCompatibility } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/compatibility';

class Queue implements AsyncIterable<SDKMessage> {
  private values: SDKMessage[] = [];
  private ended = false;
  private waiting?: () => void;
  private failure?: Error;
  push(value: unknown) {
    this.values.push(value as SDKMessage);
    this.waiting?.();
  }
  close() {
    this.ended = true;
    this.waiting?.();
  }
  fail(error: Error) {
    this.failure = error;
    this.close();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.values.length) yield this.values.shift()!;
      else if (this.failure) throw this.failure;
      else if (this.ended) return;
      else
        await new Promise<void>((resolve) => {
          this.waiting = resolve;
        });
    }
  }
}
type Handler = (request: {
  params: { name: string; arguments: Record<string, unknown> };
}) => Promise<unknown>;
const qualifyFixtureCompatibility = async () => ({
  identity: 'fixture-compatible-code',
  artifacts: [],
  assertCurrent: async () => undefined,
});
const roots: string[] = [],
  captured: ClaudeProfile[] = [];
afterEach(async () => {
  for (const profile of captured.splice(0)) await profile.close().catch(() => undefined);
  for (const root of roots.splice(0)) {
    if (
      path.dirname(root) !== tmpdir() ||
      !path.basename(root).startsWith('closure-prepared-source-')
    )
      throw new Error('fixture-root-ownership-invalid');
    await rm(root, { recursive: true, force: true });
  }
});
const tool: PiNativeToolSpec = {
  id: 'read_fixture',
  description: 'Owned synthetic read',
  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
};
function turn(configRef?: string, extra: Partial<CliTurnInput> = {}): CliTurnInput {
  return {
    protocol: 'claude-code-cli',
    executable: 'selected.exe',
    configRef,
    keyId: 'fixture',
    modelId: 'alias',
    projectPath: 'owned-project',
    sessionId: 'owned-session',
    requestId: 'owned-request',
    mode: 'text-only',
    system: 'Owned synthetic instructions',
    messages: [{ role: 'user', content: 'Owned fixture only' }],
    tools: [],
    maxRounds: 2,
    nativeReference: {
      conversationId: 'conversation',
      taskId: 'task',
      attemptId: 'attempt',
      originalRequestId: 'original',
    },
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 10_000,
      maxVisibleRounds: 2,
      reservationTokens: 100,
    },
    signal: new AbortController().signal,
    ...extra,
  };
}
const callbacks = (): CliTurnCallbacks => ({
  onInputMediaAccess: vi.fn(async () => undefined),
  onDelta: vi.fn(),
  onUsage: vi.fn(),
  onVisibleRound: vi.fn(),
  onAssistant: vi.fn<CliTurnCallbacks['onAssistant']>(async (batch) =>
    batch.toolCalls.map((call) => ({ id: call.id, output: 'owned reply', isError: false })),
  ),
});
async function fixture(
  options: {
    compatibility?: ClaudeCompatibility;
    defaultSource?: boolean;
    oauth?: boolean;
    initFailure?: boolean;
    closeFailure?: boolean;
    run?: (queue: Queue, options: Options, handlers: Handler[]) => Promise<void>;
  } = {},
) {
  const home = await mkdtemp(path.join(tmpdir(), 'closure-prepared-source-'));
  roots.push(home);
  const directory = path.join(home, '.claude');
  await mkdir(directory);
  const file = path.join(directory, options.oauth ? '.credentials.json' : 'settings.json');
  const api = {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/owned-route',
    ANTHROPIC_AUTH_TOKEN: 'task-token-A',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'mapped-A',
  };
  const oauth = {
    claudeAiOauth: {
      accessToken: 'task-oauth-A',
      refreshToken: 'task-refresh-A',
      expiresAt: Date.now() + 3600000,
    },
  };
  await writeFile(file, JSON.stringify(options.oauth ? oauth : { env: api }));
  const sourceEnv: NodeJS.ProcessEnv = {};
  const source = options.defaultSource ? undefined : file;
  const observed = {
    options: [] as Options[],
    prompts: [] as SDKUserMessage[],
    handlers: [] as Handler[],
    mcpResults: [] as unknown[],
    query: vi.fn(),
    interrupt: vi.fn(async () => ({ still_queued: [] })),
  };
  const sdk = {
    resolveSettings: vi.fn(async () => ({ sources: [], effective: {} })),
    createSdkMcpServer: () => ({
      instance: {
        close: async () => undefined,
        server: {
          setRequestHandler: (_schema: unknown, handler: Handler) =>
            observed.handlers.push(handler),
          sendToolListChanged: async () => undefined,
        },
      },
    }),
    query: ({
      prompt,
      options: sdkOptions,
    }: {
      prompt: AsyncIterable<SDKUserMessage>;
      options: Options;
    }) => {
      observed.query();
      observed.options.push(sdkOptions);
      const queue = new Queue();
      void (async () => {
        for await (const user of prompt) {
          observed.prompts.push(user);
          if (options.run) await options.run(queue, sdkOptions, observed.handlers);
          else {
            queue.push({
              type: 'assistant',
              session_id: 'sdk-session',
              message: {
                id: 'answer',
                model: 'base',
                content: [{ type: 'text', text: 'complete' }],
                usage: { input_tokens: 6, output_tokens: 4 },
              },
            });
            queue.push({
              type: 'result',
              uuid: 'done',
              subtype: 'success',
              result: 'complete',
              usage: { input_tokens: 6, output_tokens: 4 },
            });
          }
        }
      })().catch((error) => queue.fail(error as Error));
      return {
        [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
        initializationResult: async () => {
          if (options.initFailure) throw new Error('fixture-qualification-first');
          return { hooks_applied: true, account: { apiProvider: 'firstParty' } };
        },
        supportedModels: async () => [
          { value: 'alias', resolvedModel: 'base', displayName: 'Fixture', supportsEffort: false },
        ],
        mcpServerStatus: async () =>
          sdkOptions.mcpServers?.closure
            ? [{ name: 'closure', source: 'sdk', status: 'connected', tools: [{ name: tool.id }] }]
            : [],
        interrupt: observed.interrupt,
        close: () => {
          queue.close();
          if (options.closeFailure) throw new Error('fixture-cleanup-later');
        },
      } as unknown as Query;
    },
  } as unknown as ClaudeSdk;
  const profileOf = vi.fn(async (reference?: string) => {
    const profile = await createClaudeProfile(reference, { home, env: sourceEnv });
    captured.push(profile);
    return profile;
  });
  const owners: OwnedClaudeProcesses[] = [];
  const adapter = createClaudeCodeCliAdapter({
    qualifyCompatibility: options.compatibility
      ? async () => options.compatibility!
      : qualifyFixtureCompatibility,
    createProfile: profileOf,
    loadSdk: async () => sdk,
    resolveExecutable: async () => 'selected.exe',
    createProcesses: () => {
      const owner = {
        close: vi.fn(async () => undefined),
        command: vi.fn(async (_exe: string, args: string[]) => ({
          code: 0,
          stdout:
            args[0] === '--version'
              ? '2.1.278 (Claude Code)'
              : JSON.stringify({ loggedIn: true, apiProvider: 'firstParty', authMethod: 'oauth' }),
        })),
      } as unknown as OwnedClaudeProcesses;
      owners.push(owner);
      return owner;
    },
  });
  const prepare = () =>
    adapter.prepareTurn!({
      protocol: 'claude-code-cli',
      executable: 'selected.exe',
      modelId: 'alias',
      configRef: source,
    });
  return {
    home,
    directory,
    file,
    api,
    oauth,
    sourceEnv,
    source,
    observed,
    sdk,
    profileOf,
    owners,
    adapter,
    prepare,
  };
}

describe('Claude prepared effective source lease', () => {
  it('binds the automatic code witness into the prepared lease and refuses replacement before run input', async () => {
    const current = vi.fn(async () => undefined);
    const f = await fixture({
      compatibility: {
        identity: 'qualified-code',
        artifacts: ['owned-sdk.mjs'],
        assertCurrent: current,
      },
    });
    const lease = await f.prepare();
    expect(lease.qualification.executableArtifacts).toEqual(['owned-sdk.mjs']);
    await lease.assertCurrent(new AbortController().signal);
    current.mockRejectedValue(new Error('claude-cli-compatibility-source-changed'));
    await expect(lease.run(turn(f.source), callbacks())).rejects.toThrow(
      'compatibility-source-changed',
    );
    expect(f.observed.query).toHaveBeenCalledTimes(1);
    expect(f.observed.prompts).toEqual([]);
    await lease.close();
    expect(current).toHaveBeenCalled();
  });
  it.each([false, true])(
    'qualifies and runs the same owned profile for default=%s with no secret DTO and single consumption',
    async (defaultSource) => {
      const f = await fixture({ defaultSource });
      const lease = await f.prepare();
      expect(f.observed.prompts).toEqual([]);
      expect(f.profileOf).toHaveBeenCalledTimes(1);
      expect(Object.keys(lease).sort()).toEqual(['assertCurrent', 'close', 'qualification', 'run']);
      expect(JSON.stringify(lease)).not.toMatch(
        /task-token|identity|owned-route|accessToken|refreshToken/,
      );
      expect(lease.qualification.executableVersion).toBe('2.1.278');
      expect(await lease.run(turn(f.source), callbacks())).toMatchObject({
        text: 'complete',
        usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
      });
      expect(f.profileOf).toHaveBeenCalledTimes(1);
      expect(f.observed.options[1].cwd).toBe(f.observed.options[0].cwd);
      expect(f.observed.options[1].env?.ANTHROPIC_AUTH_TOKEN).toBe('task-token-A');
      await expect(lease.run(turn(f.source), callbacks())).rejects.toThrow('prepared-consumed');
      await lease.close();
      await lease.close();
      await expect(access(f.observed.options[0].cwd!)).rejects.toThrow();
    },
  );

  it.each([
    'token',
    'endpoint',
    'route',
    'alias',
    'replace',
    'missing',
    'default-priority',
    'environment',
  ] as const)('rejects %s source drift before any run SDK query', async (change) => {
    const f = await fixture({
      defaultSource: change === 'default-priority' || change === 'environment',
    });
    if (change === 'default-priority') await rm(f.file);
    if (change === 'default-priority') f.sourceEnv.CLAUDE_CODE_OAUTH_TOKEN = 'task-oauth-env';
    const lease = await f.prepare();
    if (change === 'replace') {
      const replacement = f.file + '.new';
      await writeFile(replacement, await readFile(f.file));
      await rename(replacement, f.file);
    } else if (change === 'missing') await rm(f.file);
    else if (change === 'environment') f.sourceEnv.ANTHROPIC_MODEL = 'changed-environment-model';
    else
      await writeFile(
        f.file,
        JSON.stringify({
          env: {
            ...f.api,
            ...(change === 'token'
              ? { ANTHROPIC_AUTH_TOKEN: 'task-token-B' }
              : change === 'endpoint'
                ? { ANTHROPIC_BASE_URL: 'http://127.0.0.1:2/other' }
                : change === 'route'
                  ? { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/changed?other=route' }
                  : change === 'alias'
                    ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'mapped-B' }
                    : {}),
          },
        }),
      );
    await expect(lease.run(turn(f.source), callbacks())).rejects.toThrow(/claude-cli-source-/);
    expect(f.observed.query).toHaveBeenCalledTimes(1);
    expect(f.observed.prompts).toEqual([]);
    expect(f.profileOf).toHaveBeenCalledTimes(1);
    await lease.close();
  });

  it('ignores unselected hooks and private permissions without importing them into the captured profile', async () => {
    const f = await fixture();
    const lease = await f.prepare();
    await writeFile(
      f.file,
      JSON.stringify({
        env: f.api,
        hooks: { arbitrary: ['must-not-run'] },
        permissions: { defaultMode: 'bypassPermissions' },
      }),
    );
    await lease.assertCurrent(new AbortController().signal);
    expect(await lease.run(turn(f.source), callbacks())).toMatchObject({ text: 'complete' });
    expect(f.observed.options[1]).toMatchObject({
      plugins: [],
      skills: [],
      settingSources: [],
      permissionMode: 'default',
    });
  });

  it('compares canonical effective fields when settings still override redundant ambient values', async () => {
    const f = await fixture({ defaultSource: true });
    const lease = await f.prepare();
    f.sourceEnv.ANTHROPIC_AUTH_TOKEN = 'ambient-unselected';
    f.sourceEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'mapped-A';
    await lease.assertCurrent(new AbortController().signal);
    expect(await lease.run(turn(f.source), callbacks())).toMatchObject({ text: 'complete' });
    expect(f.observed.options[1].env?.ANTHROPIC_AUTH_TOKEN).toBe('task-token-A');
  });

  it.each(['source', 'owned'] as const)(
    'refuses unqualified OAuth refresh in %s material without writing back',
    async (target) => {
      const f = await fixture({ oauth: true });
      const lease = await f.prepare();
      const original = await readFile(f.file, 'utf8');
      const file =
        target === 'source'
          ? f.file
          : path.join(f.observed.options[0].cwd!, 'claude/.credentials.json');
      await writeFile(
        file,
        JSON.stringify({
          claudeAiOauth: { ...f.oauth.claudeAiOauth, accessToken: 'task-oauth-B' },
        }),
      );
      await expect(lease.assertCurrent(new AbortController().signal)).rejects.toThrow(
        target === 'source' ? 'source-changed' : 'owned-credentials-changed',
      );
      if (target === 'owned') expect(await readFile(f.file, 'utf8')).toBe(original);
      expect(f.observed.query).toHaveBeenCalledTimes(1);
      await lease.close();
    },
  );

  it('closes an unconsumed or cancelled lease idempotently and never dispatches it', async () => {
    const f = await fixture();
    const lease = await f.prepare();
    await lease.close();
    await lease.close();
    await expect(lease.run(turn(f.source), callbacks())).rejects.toThrow('prepared-consumed');
    const other = await f.prepare();
    const controller = new AbortController();
    const reason = abortError();
    controller.abort(reason);
    await expect(
      other.run(turn(f.source, { signal: controller.signal }), callbacks()),
    ).rejects.toBe(reason);
    expect(f.observed.prompts).toEqual([]);
    await other.close();
  });

  it('rejects a changed invocation route without a new SDK query', async () => {
    const f = await fixture();
    const lease = await f.prepare();
    await expect(lease.run(turn(f.source, { modelId: 'foreign' }), callbacks())).rejects.toThrow(
      'prepared-input-mismatch',
    );
    expect(f.observed.query).toHaveBeenCalledTimes(1);
  });

  it('honours the original preparation cancellation after qualification', async () => {
    const f = await fixture();
    const controller = new AbortController();
    const lease = await f.adapter.prepareTurn!(
      {
        protocol: 'claude-code-cli',
        executable: 'selected.exe',
        modelId: 'alias',
        configRef: f.source,
      },
      controller.signal,
    );
    const reason = new Error('original-author-stop');
    controller.abort(reason);
    await expect(lease.run(turn(f.source), callbacks())).rejects.toBe(reason);
    await lease.close();
    expect(f.observed.prompts).toEqual([]);
  });

  it('closes a profile that finishes creation after the original preparation was cancelled', async () => {
    const f = await fixture();
    const original = f.profileOf.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.profileOf.mockImplementation(async (reference) => {
      const profile = await original(reference);
      await gate;
      return profile;
    });
    const controller = new AbortController();
    const reason = abortError();
    const preparing = f.adapter.prepareTurn!(
      {
        protocol: 'claude-code-cli',
        executable: 'selected.exe',
        modelId: 'alias',
        configRef: f.source,
      },
      controller.signal,
    );
    const rejected = expect(preparing).rejects.toBe(reason);
    await vi.waitFor(() => expect(captured).toHaveLength(1));
    controller.abort(reason);
    await rejected;
    release();
    await vi.waitFor(async () => {
      await expect(access(captured[0].cwd)).rejects.toThrow();
    });
    expect(f.observed.query).not.toHaveBeenCalled();
    expect(f.owners[0].close).toHaveBeenCalled();
  });

  it('completes a prepared turn with an expired observational deadline and no SDK maxTurns', async () => {
    const f = await fixture();
    const lease = await f.prepare();
    expect(
      await lease.run(
        turn(f.source, {
          budget: {
            mode: 'cli-observed',
            deadlineMs: Date.now() - 1,
            maxVisibleRounds: 1,
            reservationTokens: 100,
          },
        }),
        callbacks(),
      ),
    ).toMatchObject({ text: 'complete' });
    expect(f.observed.options.at(-1)?.maxTurns).toBeUndefined();
    expect(f.observed.prompts).toHaveLength(1);
    await lease.close();
  });

  it('rejects owned environment tampering and a newly nonempty managed policy', async () => {
    const f = await fixture();
    const lease = await f.prepare();
    captured[captured.length - 1].env.ANTHROPIC_API_KEY = 'unqualified-competing-key';
    await expect(lease.assertCurrent(new AbortController().signal)).rejects.toThrow(
      'owned-config-changed',
    );
    const next = await f.prepare();
    vi.mocked(f.sdk.resolveSettings).mockResolvedValue({
      sources: [{ source: 'managed', settings: { privatePolicy: true } }],
      effective: {},
    } as never);
    await expect(next.assertCurrent(new AbortController().signal)).rejects.toThrow(
      'managed-policy-unqualified',
    );
    expect(f.observed.prompts).toEqual([]);
    await lease.close();
    await next.close();
  });

  it('refuses an unexpected credential file in an API-owned profile', async () => {
    const f = await fixture();
    const lease = await f.prepare();
    await writeFile(
      path.join(f.observed.options[0].cwd!, 'claude/.credentials.json'),
      JSON.stringify(f.oauth),
    );
    await expect(lease.assertCurrent(new AbortController().signal)).rejects.toThrow(
      'owned-credentials-changed',
    );
    expect(f.observed.prompts).toEqual([]);
    await lease.close();
  });

  it('cleans an unauthenticated preparation without opening a model/catalog query', async () => {
    const f = await fixture();
    await writeFile(
      f.file,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: f.api.ANTHROPIC_BASE_URL } }),
    );
    await expect(f.prepare()).rejects.toThrow('not-authenticated');
    expect(f.observed.query).not.toHaveBeenCalled();
    expect(f.owners[0].close).toHaveBeenCalled();
    await expect(access(captured[captured.length - 1].cwd)).rejects.toThrow();
  });

  it.each([true, false])(
    'preserves qualification failure=%s over catalogue cleanup and closes the prepared copy',
    async (initFailure) => {
      const f = await fixture({ initFailure, closeFailure: true });
      await expect(f.prepare()).rejects.toThrow(
        initFailure ? 'fixture-qualification-first' : 'claude-cli-query-cleanup-failed',
      );
      expect(f.observed.prompts).toEqual([]);
      expect(f.owners[0].close).toHaveBeenCalled();
      await expect(access(captured[captured.length - 1].cwd)).rejects.toThrow();
    },
  );

  it('rechecks after run catalogue readiness before releasing any first input', async () => {
    const f = await fixture();
    const lease = await f.prepare();
    const original = f.sdk.query;
    vi.spyOn(f.sdk, 'query').mockImplementation((args) => {
      const query = original(args);
      return {
        ...query,
        supportedModels: async () => {
          const models = await query.supportedModels();
          await writeFile(
            f.file,
            JSON.stringify({ env: { ...f.api, ANTHROPIC_AUTH_TOKEN: 'task-token-B' } }),
          );
          return models;
        },
      };
    });
    await expect(lease.run(turn(f.source), callbacks())).rejects.toMatchObject({
      message: 'claude-cli-source-changed',
      usageComplete: false,
    });
    expect(f.observed.query).toHaveBeenCalledTimes(2);
    expect(f.observed.prompts).toEqual([]);
    expect(f.profileOf).toHaveBeenCalledTimes(1);
  });

  it('keeps first provider failure and known usage when prepared-profile cleanup also fails', async () => {
    const f = await fixture({
      run: async (queue) => {
        queue.push({
          type: 'assistant',
          message: {
            id: 'partial',
            model: 'base',
            content: [{ type: 'text', text: 'partial' }],
            usage: { input_tokens: 6, output_tokens: 4 },
          },
        });
        queue.fail(new Error('fixture-provider-first'));
      },
    });
    const lease = await f.prepare();
    const profile = captured[captured.length - 1];
    const original = profile.close.bind(profile);
    profile.close = vi.fn(async () => {
      await original();
      throw new Error('fixture-cleanup-later');
    });
    await expect(lease.run(turn(f.source), callbacks())).rejects.toMatchObject({
      message: 'fixture-provider-first',
      usage: { totalTokens: 10 },
      usageComplete: false,
      cleanupFailures: ['claude-cli-prepared-cleanup-failed'],
    });
    await expect(lease.close()).rejects.toThrow('claude-cli-profile-cleanup-failed');
    expect(profile.close).toHaveBeenCalledTimes(1);
  });

  it('refreshes the live face on the same captured profile and refuses later drift before releasing that face', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      run: async (queue) => {
        queue.push({
          type: 'stream_event',
          session_id: 'sdk-session',
          event: {
            type: 'message_start',
            message: { id: 'waiting', model: 'base', usage: { input_tokens: 6 } },
          },
        });
        await gate;
      },
    });
    const lease = await f.prepare();
    const observed = callbacks();
    const running = lease.run(turn(f.source, { mode: 'closure-tools', tools: [tool] }), observed);
    const rejected = expect(running).rejects.toMatchObject({
      message: 'claude-cli-source-changed',
      usage: { promptTokens: 6 },
      usageComplete: false,
    });
    await vi.waitFor(() => expect(observed.onUsage).toHaveBeenCalled());
    await expect(lease.run(turn(f.source), callbacks())).rejects.toThrow('prepared-consumed');
    await f.adapter.refreshTools!('owned-session', [tool]);
    expect(f.profileOf).toHaveBeenCalledTimes(1);
    expect(f.observed.options[1].cwd).toBe(f.observed.options[0].cwd);
    await writeFile(
      f.file,
      JSON.stringify({ env: { ...f.api, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'changed' } }),
    );
    await expect(f.adapter.refreshTools!('owned-session', [tool])).rejects.toThrow(
      'source-changed',
    );
    release();
    await rejected;
    expect(f.observed.mcpResults).toEqual([]);
    await lease.close();
  });

  it('stops the same awaited host reply after source drift, retaining observed input usage and releasing no MCP result', async () => {
    const f = await fixture({
      run: async (queue, options, handlers) => {
        const send = (event: unknown) =>
          queue.push({ type: 'stream_event', session_id: 'sdk-session', event });
        send({
          type: 'message_start',
          message: { id: 'batch', model: 'base', usage: { input_tokens: 6 } },
        });
        send({
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'call',
            name: 'mcp__closure__read_fixture',
            input: {},
          },
        });
        send({ type: 'message_stop' });
        const guard = options.hooks!.PreToolUse![0].hooks[0] as HookCallback;
        const output = await guard(
          {
            hook_event_name: 'PreToolUse',
            session_id: 'sdk-session',
            transcript_path: 'owned',
            cwd: options.cwd!,
            tool_name: 'mcp__closure__read_fixture',
            tool_use_id: 'call',
            tool_input: {},
          },
          'call',
          { signal: new AbortController().signal },
        );
        const prepared = (
          'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined
        ) as { updatedInput: Record<string, unknown> };
        f.observed.mcpResults.push(
          await handlers[1]({ params: { name: tool.id, arguments: prepared.updatedInput } }),
        );
      },
    });
    const lease = await f.prepare();
    const observed = {
      ...callbacks(),
      onAssistant: vi.fn<CliTurnCallbacks['onAssistant']>(async (batch) => {
        await writeFile(
          f.file,
          JSON.stringify({ env: { ...f.api, ANTHROPIC_AUTH_TOKEN: 'task-token-B' } }),
        );
        return batch.toolCalls.map((call) => ({
          id: call.id,
          output: 'host committed',
          isError: false,
        }));
      }),
    };
    await expect(
      lease.run(turn(f.source, { mode: 'closure-tools', tools: [tool] }), observed),
    ).rejects.toMatchObject({
      message: 'claude-cli-source-changed',
      usage: { promptTokens: 6 },
      usageComplete: false,
    });
    expect(observed.onAssistant).toHaveBeenCalledTimes(1);
    expect(f.observed.mcpResults).toEqual([]);
    expect(f.observed.prompts).toHaveLength(1);
    expect(f.profileOf).toHaveBeenCalledTimes(1);
    await lease.close();
  });
});
