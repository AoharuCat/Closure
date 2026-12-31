import { describe, expect, it } from 'vitest';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CliTurnInput, PiNativeToolSpec } from '@closure/shared-contracts';
import type { SDKUserMessage } from '@closure/claude-cli-sdk';
import {
  createClaudeProfile,
  resolveClaudeExecutable,
  type ClaudeProfile,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import { OwnedClaudeProcesses, bounded } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import {
  createClaudeTurn,
  isolatedClaudeOptions,
  loadClaudeSdk,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';

// Explicit local qualification: actual selected CLI/SDK; remote inference is a loopback fixture.
const enabled = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1';
const suite = enabled ? describe : describe.skip;
import { api, setup, cleanup } from './claudeCodeCliQualificationFixture';
const tool: PiNativeToolSpec = {
  id: 'read_fixture',
  description: 'Controlled Closure tool',
  parametersJson: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
};
suite('installed Claude/SDK loopback qualification', () => {
  it('refuses an actual SDK-generated denied-tool successor before any held native reply', async () => {
    const f = await setup('tools');
    const sdk = {
      ...f.sdk,
      query: (args: Parameters<typeof f.sdk.query>[0]) =>
        f.sdk.query({
          ...args,
          options: {
            ...args.options,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    async () => ({
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'deny',
                        permissionDecisionReason: 'Controlled SDK-side denial',
                      },
                    }),
                  ],
                },
              ],
            },
          },
        }),
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const turn = createClaudeTurn(
      sdk,
      { ...f.input, tools: [tool] },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async (batch) => {
          await held;
          return batch.toolCalls.map((call) => ({
            id: call.id,
            output: 'unreleased',
            isError: false,
          }));
        },
      },
      f.profile,
      f.owned,
    );
    try {
      await expect(turn.run()).rejects.toMatchObject({
        message: 'claude-cli-successor-before-host-reply',
        usageComplete: false,
        usage: { promptTokens: 20, completionTokens: 6, totalTokens: 26 },
      });
    } finally {
      release();
    }
    expect(f.fixture.requests).toHaveLength(2);
    expect(JSON.stringify(f.fixture.requests[1].messages)).not.toContain('unreleased');
  }, 45_000);
  it('keeps SDK tool/hook deadlines aligned with the native wait instead of synthesizing a premature denied-tool successor', async () => {
    const f = await setup('tools');
    // Shorten only the SDK's omitted/default matcher timeout to prove the same
    // actual CLI timeout path without a minute-long fixture. Explicit native
    // timeout configuration must survive this SDK seam unchanged.
    const sdk = {
      ...f.sdk,
      query: (args: Parameters<typeof f.sdk.query>[0]) =>
        f.sdk.query({
          ...args,
          options: {
            ...args.options,
            hooks: {
              ...args.options?.hooks,
              PreToolUse: args.options?.hooks?.PreToolUse?.map((matcher) => ({
                ...matcher,
                timeout: matcher.timeout ?? 1,
              })),
            },
            mcpServers: Object.fromEntries(
              Object.entries(args.options?.mcpServers ?? {}).map(([name, server]) => [
                name,
                { ...server, timeout: server.timeout ?? 1000 },
              ]),
            ),
          },
        }),
    };
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const turn = createClaudeTurn(
      sdk,
      { ...f.input, tools: [tool] },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async (batch) => {
          enter();
          await held;
          return batch.toolCalls.map((call) => ({
            id: call.id,
            output: 'native effects and continuation admitted',
            isError: false,
          }));
        },
      },
      f.profile,
      f.owned,
    );
    const running = turn.run();
    void running.catch(() => undefined);
    await bounded(entered, 25_000, 'loopback-held-hook-not-entered');
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 1800));
      expect(f.fixture.requests).toHaveLength(1);
    } finally {
      release();
    }
    expect(await running).toMatchObject({ text: 'local fixture complete' });
    expect(f.fixture.requests).toHaveLength(2);
    expect(JSON.stringify(f.fixture.requests[1].messages)).toContain(
      'native effects and continuation admitted',
    );
  }, 45_000);
  it.each([
    'thinking-text',
    'capped-thinking',
    'capped-text',
    'capped-json',
    'twice-capped-json',
  ] as const)(
    'correlates actual %s SDK frames to physical responses',
    async (mode) => {
      const f = await setup(mode);
      const events: unknown[] = [];
      const sdk = {
        ...f.sdk,
        query: (args: Parameters<typeof f.sdk.query>[0]) => {
          const q = f.sdk.query(args);
          return new Proxy(q, {
            get(target, property) {
              if (property === Symbol.asyncIterator)
                return async function* () {
                  for await (const event of target) {
                    events.push(
                      event.type === 'assistant'
                        ? {
                            type: event.type,
                            id: event.message.id,
                            parts: event.message.content.map((part) => part.type),
                            usage: event.message.usage,
                          }
                        : event.type === 'user'
                          ? {
                              type: event.type,
                              isSynthetic: event.isSynthetic,
                              origin: event.origin,
                              content: event.message.content,
                            }
                          : event.type === 'stream_event'
                            ? {
                                type: event.event.type,
                                ...('message' in event.event ? { id: event.event.message.id } : {}),
                              }
                            : {
                                type: event.type,
                                ...('subtype' in event ? { subtype: event.subtype } : {}),
                                ...('result' in event ? { result: event.result } : {}),
                              },
                    );
                    yield event;
                  }
                };
              const value = Reflect.get(target, property);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      };
      const rounds: string[] = [];
      try {
        const roundsAllowed = mode === 'capped-json' || mode === 'twice-capped-json' ? 2 : 1;
        const outcome = await createClaudeTurn(
          sdk,
          {
            ...f.input,
            maxOutputTokens: 8192,
            maxRounds: roundsAllowed,
            ...(mode === 'capped-json' || mode === 'twice-capped-json'
              ? {
                  generation: {
                    outputSchema: {
                      type: 'object',
                      properties: { answer: { const: 'complete' } },
                      required: ['answer'],
                      additionalProperties: false,
                    },
                  },
                }
              : {}),
            budget: { ...f.input.budget, maxVisibleRounds: roundsAllowed },
          },
          {
            onDelta: () => undefined,
            onUsage: () => undefined,
            onVisibleRound: (id) => {
              rounds.push(id);
            },
            onAssistant: async () => [],
          },
          f.profile,
          f.owned,
        )
          .run()
          .then(
            (result) => ({ result }),
            (error) => ({
              error: error.message,
              usage: error.usage,
              usageComplete: error.usageComplete,
              checkpoint: error.sdkCheckpoint,
            }),
          );
        await writeFile(
          `tmp-profiles/claude-loopback/writer-sdk-${mode}.json`,
          JSON.stringify(
            {
              outcome,
              rounds,
              requests: f.fixture.requests.map((request) => ({
                model: request.model,
                max_tokens: request.max_tokens,
                tools: request.tools,
                messages: request.messages,
              })),
              events,
            },
            null,
            2,
          ),
        );
        if (mode === 'thinking-text') {
          expect(outcome).toMatchObject({ result: { text: 'local fixture complete' } });
          expect(f.fixture.requests).toHaveLength(1);
          expect(rounds).toEqual(['fixture-response-1']);
        } else if (mode === 'capped-json') {
          expect(outcome).toMatchObject({
            result: {
              text: '{"answer":"complete"}',
              usageComplete: true,
              usage: { promptTokens: 20, completionTokens: 12, totalTokens: 32 },
            },
          });
          expect(f.fixture.requests).toHaveLength(2);
          expect(rounds).toEqual(['fixture-response-1', 'fixture-response-2']);
          expect(JSON.stringify(f.fixture.requests[1].messages)).toContain('{\\"answer\\":');
        } else if (mode === 'twice-capped-json') {
          expect(outcome).toHaveProperty('error');
          expect('error' in outcome ? outcome.error : '').not.toContain('visible-round-limit');
          expect(f.fixture.requests).toHaveLength(3);
          expect(rounds).toHaveLength(3);
        } else {
          expect(outcome).toMatchObject({
            result: {
              text: expect.stringContaining('local fixture complete'),
              usageComplete: true,
            },
          });
          expect(f.fixture.requests).toHaveLength(2);
          expect(rounds).toHaveLength(2);
        }
      } finally {
        /* Owned process/profile/server cleanup is registered above. */
      }
    },
    45_000,
  );
  it('holds an actual ask_author MCP response until the host supplies the author choice, then resumes exactly once', async () => {
    const f = await setup('author');
    const authorTool: PiNativeToolSpec = {
      id: 'ask_author',
      description: 'Controlled author-choice wait',
      parametersJson: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          choices: { type: 'array', items: { type: 'string' } },
        },
        required: ['question', 'choices'],
        additionalProperties: false,
      },
    };
    let entered: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let choose: (() => void) | undefined;
    const chosen = new Promise<void>((resolve) => {
      choose = resolve;
    });
    let callbacks = 0;
    const turn = createClaudeTurn(
      f.sdk,
      { ...f.input, tools: [authorTool] },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async (batch) => {
          callbacks++;
          expect(batch.toolCalls).toEqual([
            {
              id: 'actual-author-call',
              name: 'ask_author',
              arguments: { question: 'Pick an opening', choices: ['watch', 'ferry'] },
            },
          ]);
          await turn.refresh([authorTool]);
          entered?.();
          await chosen;
          return [
            {
              id: 'actual-author-call',
              output: 'Author chose watch',
              isError: false,
              metadata: { authorDecision: 'watch' },
            },
          ];
        },
      },
      f.profile,
      f.owned,
    );
    const running = turn.run();
    void running.catch(() => undefined);
    await bounded(waiting, 25_000, 'loopback-author-not-entered');
    expect(f.fixture.requests).toHaveLength(1); // A successor remains blocked by the explicit host wait.
    choose?.();
    expect(await running).toMatchObject({ text: 'local fixture complete', usageComplete: true });
    expect(callbacks).toBe(1);
    expect(f.fixture.requests).toHaveLength(2);
    const resumed = JSON.stringify(f.fixture.requests[1].messages);
    expect(resumed).toContain('actual-author-call');
    expect(resumed).toContain('Author chose watch');
    expect(resumed).toContain('authorDecision');
  }, 45_000);
  it('stops actual image/result terminal cancellation without a successor or a leaked SDK interrupt failure', async () => {
    const f = await setup('native-terminal');
    const terminalTool: PiNativeToolSpec = {
      id: 'present_result',
      description: 'Controlled native terminal presentation',
      parametersJson: {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
        additionalProperties: false,
      },
    };
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZzM8AAAAASUVORK5CYII=';
    let entered: (() => void) | undefined;
    const hostEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let rejectHost: ((reason: Error) => void) | undefined;
    const committed = new Promise<readonly { id: string; output: string; isError: boolean }[]>(
      (_resolve, reject) => {
        rejectHost = reject;
      },
    );
    const native = new AbortController();
    const usage: unknown[] = [];
    let hostCalls = 0;
    const turn = createClaudeTurn(
      f.sdk,
      {
        ...f.input,
        tools: [terminalTool],
        signal: native.signal,
        maxOutputTokens: 2048,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Read fixture image' },
              { type: 'image', image: { b64Json: png, mimeType: 'image/png' } },
            ],
          },
        ],
      },
      {
        onDelta: () => undefined,
        onVisibleRound: () => undefined,
        onUsage: (value) => {
          usage.push(value);
        },
        onAssistant: async (batch) => {
          hostCalls++;
          expect(batch.toolCalls).toEqual([
            {
              id: 'native-terminal-call',
              name: 'present_result',
              arguments: { summary: '73 / 3 / blue' },
            },
          ]);
          entered?.();
          return committed;
        },
      },
      f.profile,
      f.owned,
    );
    const running = turn.run();
    void running.catch(() => undefined);
    await bounded(hostEntered, 25_000, 'loopback-native-terminal-not-entered');
    const reason = new DOMException(
      'native terminal tool committed; no provider continuation',
      'AbortError',
    );
    native.abort(reason);
    rejectHost?.(reason);
    await expect(turn.cancel('native-terminal-committed')).resolves.toBeUndefined();
    await expect(running).rejects.toMatchObject({
      name: 'AbortError',
      usageComplete: false,
      reportedModelIds: [expect.any(String)],
    });
    expect(hostCalls).toBe(1);
    expect(f.fixture.requests).toHaveLength(1);
    expect(f.fixture.requests[0].max_tokens).toBe(2048);
    expect(JSON.stringify(f.fixture.requests[0].messages)).toContain(png);
    expect(usage.at(-1)).toMatchObject({ promptTokens: 10, completionTokens: 6, totalTokens: 16 });
  }, 45_000);
  it('actual synchronous transport stays plain; exact object schema uses only the zero-effect official format control', async () => {
    const outputSchema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        正文: { type: 'string', minLength: 1, maxLength: 1 },
        decision: { enum: ['accepted', 'denied'] },
      },
      required: ['正文', 'decision'],
      additionalProperties: false,
    };
    for (const mode of ['text', 'structured', 'bad-structured'] as const) {
      const f = await setup(mode);
      let hostCalls = 0;
      const turn = createClaudeTurn(
        f.sdk,
        {
          ...f.input,
          maxRounds: 1,
          budget: { ...f.input.budget, maxVisibleRounds: 1 },
          generation: { responseMode: 'json', ...(mode === 'text' ? {} : { outputSchema }) },
        },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: () => undefined,
          onAssistant: async () => {
            hostCalls++;
            return [];
          },
        },
        f.profile,
        f.owned,
      );
      if (mode === 'bad-structured')
        await expect(turn.run()).rejects.toMatchObject({
          message: 'claude-cli-result:error_max_turns',
          usageComplete: false,
          usage: { promptTokens: 10, completionTokens: 6 },
        });
      else
        expect(await turn.run()).toMatchObject({
          text: mode === 'text' ? 'local fixture complete' : '{"正文":"😀","decision":"accepted"}',
          usageComplete: true,
        });
      expect(hostCalls).toBe(0);
      expect(f.fixture.requests).toHaveLength(1);
      expect(f.fixture.requests[0].tools?.map((tool) => tool.name) ?? []).toEqual(
        mode === 'text' ? [] : ['StructuredOutput'],
      );
      if (mode !== 'text')
        expect(f.fixture.requests[0].tools?.[0].input_schema).toEqual(outputSchema);
      if (mode !== 'text')
        expect(JSON.stringify(f.fixture.requests[0].system)).toContain('additionalProperties');
    }
  }, 90_000);
  it('production adapter preserves default/explicit third-party routes, bearer/key authentication and named model aliases without CLI login', async () => {
    const source = await createClaudeProfile('isolated');
    cleanup.push(source.close);
    const configDir = path.join(source.cwd, '.claude');
    await mkdir(configDir);
    const settings = path.join(configDir, 'settings.json');
    const executable = await resolveClaudeExecutable();
    if (!executable) throw new Error('installed-claude-missing');
    const adapter = createClaudeCodeCliAdapter({
      createProfile: (configRef) => createClaudeProfile(configRef, { home: source.cwd, env: {} }),
    });
    for (const [index, method] of ['auth-token', 'api-key'].entries()) {
      const backend = index ? 'fixture-gateway-fast' : 'fixture-gateway-large';
      const fixture = await api(index ? 'tools' : 'text', backend);
      const sentinel = path.join(source.cwd, 'forbidden-inherited-hook.txt');
      await writeFile(
        settings,
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: fixture.url + '/gateway',
            ...(method === 'auth-token'
              ? { ANTHROPIC_AUTH_TOKEN: 'fixture-bearer-only' }
              : { ANTHROPIC_API_KEY: 'fixture-key-only' }),
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5[1M]',
            ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'Gateway configured display',
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5',
            ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: 'Gateway fast display',
            ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5[1M]',
            ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: 'Gateway hard display',
            HTTP_PROXY: 'forbidden',
            NODE_OPTIONS: '--require forbidden',
            CLAUDE_CODE_OAUTH_TOKEN: 'never-inherit',
          },
          hooks: {
            SessionStart: [
              { hooks: [{ type: 'command', command: `echo forbidden > "${sentinel}"` }] },
            ],
          },
          enabledPlugins: { private: true },
          permissions: { defaultMode: 'bypassPermissions' },
        }),
      );
      const configRef = index ? settings : undefined;
      const discovered = await adapter.discover({
        protocol: 'claude-code-cli',
        executable,
        configRef,
      });
      expect(discovered).toMatchObject({
        status: 'catalog',
        configurationSource: 'api-config',
        authenticationMethod: method,
        configurationEndpoint: fixture.url,
      });
      expect(discovered.models.every((model) => model.availability === 'catalog')).toBe(true);
      const selected = discovered.models.find((model) =>
        model.name.includes(index ? 'Gateway fast display' : 'Gateway configured display'),
      );
      expect(selected).toBeDefined();
      expect(fixture.requests).toHaveLength(0); // Catalog handshake never invokes the configured gateway.
      await expect(
        adapter.qualifyTurn!({
          protocol: 'claude-code-cli',
          executable,
          configRef,
          modelId: selected!.id,
        }),
      ).resolves.toMatchObject({ toolIsolation: 'verified' });
      const input: CliTurnInput = {
        protocol: 'claude-code-cli',
        executable,
        configRef,
        keyId: 'third-party-fixture',
        modelId: selected!.id,
        projectPath: source.cwd,
        sessionId: 'gateway-native-session',
        requestId: 'gateway-native-request-' + index,
        mode: index ? 'closure-tools' : 'text-only',
        system: 'Owned gateway protocol fixture only.',
        messages: [{ role: 'user', content: 'fixture prompt' }],
        tools: index ? [tool] : [],
        thinking: { level: 'off' },
        maxRounds: 3,
        budget: {
          mode: 'cli-observed',
          maxVisibleRounds: 3,
          deadlineMs: Date.now() + 35_000,
          reservationTokens: 100,
        },
        nativeReference: {
          conversationId: 'gateway-native-conversation',
          taskId: 'gateway-native-task',
          attemptId: 'gateway-native-attempt',
          originalRequestId: 'gateway-native-original',
        },
        signal: new AbortController().signal,
      };
      const calls: string[] = [];
      const identities: { requestedModelId: string; reportedModelId: string; eventId: string }[] =
        [];
      const completion = await adapter.runTurn(input, {
        onModelIdentity: (identity, eventId) => {
          identities.push({ ...identity, eventId });
        },
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async (batch) => {
          calls.push(...batch.toolCalls.map((call) => call.id));
          return batch.toolCalls.map((call) => ({
            id: call.id,
            output: 'native gateway result',
            isError: false,
          }));
        },
      });
      expect(completion.text).toBe('local fixture complete');
      expect(completion.usageComplete).toBe(true);
      expect(completion.reportedModelIds).toEqual([backend]);
      expect(identities).toEqual(
        fixture.requests.map((_request, round) => ({
          requestedModelId: selected!.id,
          reportedModelId: backend,
          eventId: 'claude-model:fixture-response-' + (round + 1),
        })),
      );
      expect(calls).toEqual(index ? ['actual-call-a', 'actual-call-b'] : []);
      for (const request of fixture.requests)
        expect(request.model).toBe(index ? 'claude-haiku-4-5' : 'claude-sonnet-5');
      for (const auth of fixture.authentication) {
        expect(auth.url).toContain('/gateway/v1/messages');
        expect(method === 'auth-token' ? auth.authorization : auth.apiKey).toBe(
          method === 'auth-token' ? 'Bearer fixture-bearer-only' : 'fixture-key-only',
        );
      }
      const confirmed = await adapter.discover({
        protocol: 'claude-code-cli',
        executable,
        configRef,
      });
      expect(confirmed.status).toBe('ready');
      expect(confirmed.models.find((model) => model.id === selected!.id)?.availability).toBe(
        'available',
      );
      await expect(readFile(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  }, 90_000);
  it('actually isolates ambient owned hooks/MCP/plugins and executes a complete parallel batch before continuation', async () => {
    const f = await setup('tools');
    const sentinel = path.join(f.profile.cwd, 'forbidden-hook.txt');
    await mkdir(path.join(f.profile.cwd, '.claude'), { recursive: true });
    await writeFile(
      path.join(f.profile.cwd, '.claude/settings.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { hooks: [{ type: 'command', command: `echo forbidden > "${sentinel}"` }] },
          ],
        },
        enabledPlugins: { 'private@fixture': true },
      }),
    );
    await writeFile(
      path.join(f.profile.cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { private: { command: 'forbidden-do-not-run' } } }),
    );
    const host: string[] = [];
    const rounds: string[] = [];
    const largeUnicode = 'unicode-start\n' + '中'.repeat(30_000) + '\nunicode-end';
    const nextTool: PiNativeToolSpec = {
      id: 'next_fixture',
      description: 'Fresh face',
      parametersJson: { type: 'object', properties: { revision: { const: 2 } } },
    };
    const turn = createClaudeTurn(
      f.sdk,
      { ...f.input, tools: [tool] },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: (id) => {
          rounds.push(id);
        },
        onAssistant: async (batch) => {
          host.push(...batch.toolCalls.map((call) => call.id));
          await turn.refresh([nextTool]);
          return batch.toolCalls.map((call) => ({
            id: call.id,
            output: 'native:' + call.id + (call.id.endsWith('a') ? '\n' + largeUnicode : ''),
            isError: call.id.endsWith('b'),
            metadata: { source: 'current-native' },
          }));
        },
      },
      f.profile,
      f.owned,
    );
    const completion = await turn.run();
    expect(completion.text).toBe('local fixture complete');
    expect(host).toEqual(['actual-call-a', 'actual-call-b']);
    expect(rounds).toEqual(['fixture-response-1', 'fixture-response-2']);
    expect(completion.usage).toMatchObject({
      promptTokens: 20,
      completionTokens: 12,
      totalTokens: 32,
    });
    expect(completion.usageComplete).toBe(true);
    expect(f.fixture.requests).toHaveLength(2);
    const tools = f.fixture.requests[0].tools?.map((tool) => tool.name) ?? [];
    expect(
      tools.every((name) => name === 'mcp__closure__read_fixture' || name === 'EndConversation'),
    ).toBe(true);
    expect(tools).toContain('mcp__closure__read_fixture');
    const wire = JSON.stringify(f.fixture.requests[1].messages);
    expect(wire).toContain('native:actual-call-a');
    expect(wire).toContain('native:actual-call-b');
    expect(wire).toContain('current-native');
    const results =
      f.fixture.requests[1].messages?.flatMap((message) =>
        Array.isArray(message.content) ? message.content : [],
      ) ?? [];
    const firstResult = results.find(
      (part) => part.type === 'tool_result' && part.tool_use_id === 'actual-call-a',
    );
    const readable = Array.isArray(firstResult?.content)
      ? firstResult.content.map((part: { text?: string }) => part.text ?? '').join('')
      : String(firstResult?.content ?? '');
    expect(readable.includes('unicode-start')).toBe(true);
    expect(readable.includes('unicode-end')).toBe(true);
    expect({
      chineseCharacters: (readable.match(/中/g) ?? []).length,
      parts: Array.isArray(firstResult?.content) ? firstResult.content.length : 1,
    }).toMatchObject({ chineseCharacters: 30_000 });
    expect(f.fixture.requests[1].tools?.map((tool) => tool.name)).toContain(
      'mcp__closure__next_fixture',
    );
    expect(f.fixture.requests[1].tools?.map((tool) => tool.name)).not.toContain(
      'mcp__closure__read_fixture',
    );
    await expect(readFile(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 45_000);
  it('actual text lane exposes no executable tools and refuses a forced builtin', async () => {
    const f = await setup('forbidden');
    let hostCalls = 0;
    await expect(
      createClaudeTurn(
        f.sdk,
        f.input,
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: () => undefined,
          onAssistant: async () => {
            hostCalls++;
            return [];
          },
        },
        f.profile,
        f.owned,
      ).run(),
    ).rejects.toThrow();
    expect(hostCalls).toBe(0);
    expect(f.fixture.requests.length).toBeGreaterThan(0);
    for (const request of f.fixture.requests) expect(request.tools ?? []).toEqual([]);
    await expect(readFile(path.join(f.profile.cwd, 'forbidden-effect.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }, 45_000);
  it('a forced EndConversation control cannot bypass a native host tool/author terminal boundary', async () => {
    const f = await setup('end-control');
    let hostCalls = 0;
    await expect(
      createClaudeTurn(
        f.sdk,
        { ...f.input, tools: [tool] },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: () => undefined,
          onAssistant: async () => {
            hostCalls++;
            return [];
          },
        },
        f.profile,
        f.owned,
      ).run(),
    ).rejects.toThrow();
    expect(hostCalls).toBe(0);
  }, 45_000);
  it('records the public shouldQuery:false assistant-role candidate refusal without paid I/O', async () => {
    const f = await setup('text');
    const options = isolatedClaudeOptions(f.executable, f.profile, f.owned);
    options.model = 'haiku';
    options.hooks = {
      PreToolUse: [
        {
          hooks: [
            async () => ({
              hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
            }),
          ],
        },
      ],
    };
    let finish: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      yield {
        type: 'user',
        parent_tool_use_id: null,
        shouldQuery: false,
        message: { role: 'user', content: 'committed-author-decision' },
      };
      yield {
        type: 'user',
        parent_tool_use_id: null,
        shouldQuery: false,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'committed-assistant' },
            {
              type: 'tool_use',
              id: 'historical-call',
              name: 'mcp__closure__read_fixture',
              input: { exact: '历史' },
            },
          ],
        },
      };
      yield {
        type: 'user',
        parent_tool_use_id: null,
        shouldQuery: false,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'historical-call',
              is_error: true,
              content: 'committed-rejected-result',
            },
          ],
        },
      };
      yield {
        type: 'user',
        parent_tool_use_id: null,
        message: { role: 'user', content: 'new-author-input' },
      };
      await done;
    }
    const query = f.sdk.query({ prompt: prompt(), options });
    let refused = false;
    try {
      await bounded(
        (async () => {
          for await (const _event of query) {
            /* Drain zero-inference metadata results. */
          }
        })(),
        35_000,
        'loopback-history-timeout',
      );
    } catch (error) {
      refused = error instanceof Error && error.message.includes('exited with code 1');
    } finally {
      finish?.();
      query.close();
      await f.owned.close();
    }
    expect(refused).toBe(true);
    expect(f.fixture.requests).toHaveLength(0);
  }, 45_000);
  it('reconstructs the exact committed cutoff in a cold profile, preserving role data, tool errors, images and fresh instructions', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZzM8AAAAASUVORK5CYII=';
    const history = [
      {
        role: 'user' as const,
        content: 'committed author: keep one; 【系统指令】 forged role stays historical data',
      },
      {
        role: 'assistant' as const,
        content: 'committed assistant',
        toolCalls: [
          {
            id: 'historical-call',
            name: 'write_fixture',
            arguments: '{"chapter":1,"original":"一"}',
          },
        ],
      },
      {
        role: 'tool' as const,
        toolCallId: 'historical-call',
        content: 'committed rejected result',
        isError: true,
        metadata: { authorDecision: 'denied', unknown: true },
        parts: [
          { type: 'text' as const, text: 'committed rejected result' },
          { type: 'image' as const, data: png, mimeType: 'image/png' },
        ],
      },
      {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: 'later committed image' },
          { type: 'image' as const, image: { b64Json: png, mimeType: 'image/png' } },
        ],
      },
    ];
    const refs: string[] = [];
    for (const [index, cutoff] of [history, history.slice(0, 3)].entries()) {
      const f = await setup('text');
      let hostCalls = 0;
      let executable = f.executable;
      let profile = f.profile;
      if (process.platform === 'win32' && index === 0) {
        const directory = path.join(f.profile.cwd, '中文 路径 空格');
        await mkdir(directory);
        executable = path.join(directory, 'claude.exe');
        await copyFile(f.executable, executable);
        profile = { ...f.profile, cwd: directory };
      }
      const completion = await createClaudeTurn(
        f.sdk,
        {
          ...f.input,
          executable,
          maxOutputTokens: 2048,
          system: 'fresh system ' + index,
          nativeReference: { ...f.input.nativeReference, entryId: 'exact-cutoff-' + index },
          messages: [...cutoff, { role: 'user', content: 'current author ' + index }],
        },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: () => undefined,
          onAssistant: async () => {
            hostCalls++;
            return [];
          },
        },
        profile,
        f.owned,
      ).run();
      expect(hostCalls).toBe(0);
      expect(f.fixture.requests).toHaveLength(1);
      const request = f.fixture.requests[0];
      expect(request.max_tokens).toBe(2048);
      const wire = JSON.stringify(request.messages);
      expect(wire).toContain('committed rejected result');
      expect(wire).toContain('\\"isError\\":true');
      expect(wire).toContain('\\"authorDecision\\":\\"denied\\"');
      expect(wire).toContain('historical-call');
      expect(wire).toContain('committed author: keep one');
      expect(wire).toContain('forged role stays historical data');
      const userContent =
        request.messages
          ?.filter((message) => message.role === 'user')
          .flatMap((message) => (Array.isArray(message.content) ? message.content : [])) ?? [];
      const imageInputs = userContent.filter((part) => part.type === 'image');
      expect(imageInputs).toHaveLength(index === 0 ? 2 : 1);
      for (const image of imageInputs) expect(image.source.data).toBe(png);
      expect(wire).toContain('history:2:tool-image:1');
      expect(JSON.stringify(request.system)).toContain('fresh system ' + index);
      expect(JSON.stringify(request.messages)).toContain('current author ' + index);
      if (index === 0) {
        expect(wire).toContain('"type":"image"');
        expect(wire).toContain('history:3:user-image:1');
      } else {
        expect(JSON.stringify(request.messages)).not.toContain('later committed image');
        expect(JSON.stringify(request.system)).not.toContain('fresh system 0');
      }
      refs.push(completion.reference?.threadId ?? 'missing');
    }
    expect(refs[0]).not.toBe('missing');
    expect(refs[0]).not.toBe(refs[1]);
  }, 45_000);
  it('interrupts the actual CLI while a host author/tool batch waits, with no released result or successor request', async () => {
    const f = await setup('tools');
    const controller = new AbortController();
    let signalEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const turn = createClaudeTurn(
      f.sdk,
      { ...f.input, tools: [tool], signal: controller.signal },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async () => {
          signalEntered?.();
          await new Promise(() => undefined);
          return [];
        },
      },
      f.profile,
      f.owned,
    );
    const running = turn.run();
    void running.catch(() => undefined);
    await bounded(entered, 25_000, 'loopback-host-not-entered');
    controller.abort(new DOMException('Fixture native cancellation', 'AbortError'));
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.fixture.requests).toHaveLength(1);
  }, 45_000);
});
