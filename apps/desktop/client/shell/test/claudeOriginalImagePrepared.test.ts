import { afterAll, describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import type { ChildProcess } from 'node:child_process';
import type {
  CliGenerationMessage,
  CliPreparedTurn,
  CliTurnCallbacks,
  CliTurnInput,
} from '@closure/shared-contracts';
import { createClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import {
  createClaudeProfile,
  resolveClaudeExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { OwnedClaudeProcesses } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import { loadClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { createClaudeImageTransport } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/imageTransport';
import {
  api,
  cleanup,
  type FixtureResponse,
  type RequestBody,
} from './claudeCodeCliQualificationFixture';

const enabled = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1';
const repo = path.resolve(import.meta.dirname, '../../../../..');
const directory = path.join(
  repo,
  '.trellis/tasks/10-11-cli-bridge-claude/research/original-image-20261017',
);
const records: Record<string, unknown>[] = [];
const callback = (): CliTurnCallbacks => ({
  onDelta: vi.fn(),
  onUsage: vi.fn(),
  onVisibleRound: vi.fn(),
  onInputMediaAccess: vi.fn(async () => undefined),
  onAssistant: vi.fn(async () => []),
});
const image = (b64Json: string, mimeType = 'image/png') => ({
  type: 'image' as const,
  image: { b64Json, mimeType },
});
async function originals() {
  const large = await readFile(
    path.join(
      repo,
      '.trellis/tasks/10-11-cli-bridge-core-agy/research/agy135-native-media-20261016/fixture-history-8383999.png',
    ),
  );
  const small = await readFile(
    path.join(repo, '.trellis/tasks/10-11-cli-bridge-acceptance/evidence/vision-fixture.png'),
  );
  return { large: large.toString('base64'), small: small.toString('base64') };
}
function wireImages(request: RequestBody) {
  return (request.messages ?? [])
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter(
      (
        part: unknown,
      ): part is { type: 'image'; source: { type: string; media_type: string; data: string } } =>
        !!part && typeof part === 'object' && (part as { type?: unknown }).type === 'image',
    );
}
function metadata(part: { source: { media_type: string; data: string } }) {
  const bytes = Buffer.from(part.source.data, 'base64');
  return {
    mime: part.source.media_type,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(part.source.media_type === 'image/png' && bytes.length >= 24
      ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
      : {}),
  };
}
afterAll(async () => {
  if (!enabled) return;
  const target =
    process.env.CLOSURE_ORIGINAL_IMAGE_RECEIPT ??
    path.join(directory, 'prepared-sdk-receipts.json');
  if (path.dirname(path.resolve(target)) !== path.resolve(directory))
    throw new Error('owned-receipt-path-mismatch');
  await writeFile(
    target,
    JSON.stringify(
      {
        scope:
          'Actual prepared official SDK/installed CLI; synthetic settings and localhost only; no normal App or remote vision-understanding claim',
        records,
      },
      null,
      2,
    ) + '\n',
  );
});
async function fixture(
  plan: readonly FixtureResponse[] = [
    { text: 'Owned original image transport complete', stopReason: 'end_turn' },
  ],
  remoteOverride?: Pick<Awaited<ReturnType<typeof api>>, 'url' | 'requests'>,
  authMode: 'api-key' | 'auth-token' | 'oauth-env' | 'oauth-file' = 'api-key',
) {
  const remote = remoteOverride ?? (await api('text', undefined, plan));
  const root = await mkdtemp(path.join(tmpdir(), 'closure-claude-original-image-')),
    settings = path.join(root, 'settings.json');
  const sourceEnv: NodeJS.ProcessEnv =
    authMode === 'oauth-env'
      ? { CLAUDE_CODE_OAUTH_TOKEN: 'owned-oauth-env-token-no-real-account' }
      : {};
  const data = {
    env: {
      ANTHROPIC_BASE_URL: remote.url,
      ...(authMode === 'auth-token'
        ? {
            ANTHROPIC_AUTH_TOKEN: 'owned-auth-token-no-real-account',
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'owned-thirdparty-image-model',
          }
        : { ANTHROPIC_API_KEY: 'owned-image-loopback-no-real-account' }),
    },
  };
  await writeFile(
    settings,
    JSON.stringify(
      authMode === 'oauth-file'
        ? {
            claudeAiOauth: {
              accessToken: 'owned-oauth-file-token-no-real-account',
              refreshToken: 'unused-owned-refresh',
              expiresAt: Date.now() + 3600000,
              scopes: ['user:inference', 'user:profile'],
            },
          }
        : data,
    ),
  );
  const configRef = authMode === 'oauth-env' ? 'env:CLAUDE_CODE_OAUTH_TOKEN' : settings;
  const targets: { origin: string; path: string; selectedAuthenticationMatches: boolean }[] = [];
  const executable = await resolveClaudeExecutable();
  if (!executable) throw new Error('installed-claude-missing');
  const sdk = await loadClaudeSdk(),
    children = new Set<ChildProcess>(),
    profiles: Awaited<ReturnType<typeof createClaudeProfile>>[] = [];
  const adapter = createClaudeCodeCliAdapter({
    createProfile: async (reference) => {
      const profile = await createClaudeProfile(reference, { home: root, env: sourceEnv });
      profiles.push(profile);
      return profile;
    },
    createProcesses: () => {
      const owned = new OwnedClaudeProcesses(),
        spawn = owned.spawn;
      owned.spawn = (options) => {
        const child = spawn(options);
        children.add(child as ChildProcess);
        return child;
      };
      return owned;
    },
    createImageTransport: authMode.startsWith('oauth')
      ? (options) =>
          createClaudeImageTransport(options, {
            request: (url, requestOptions, response) => {
              const headers = requestOptions.headers as Record<string, string>;
              targets.push({
                origin: url.origin,
                path: url.pathname + url.search,
                selectedAuthenticationMatches:
                  headers.authorization === options.source.authentication.value,
              });
              if (url.origin !== 'https://api.anthropic.com')
                throw new Error('owned-official-upstream-mismatch');
              return httpRequest(
                new URL(url.pathname + url.search, remote.url),
                requestOptions,
                response,
              );
            },
          })
      : undefined,
    loadSdk: async () => ({
      ...sdk,
      query: (args) => {
        const spawn = args.options!.spawnClaudeCodeProcess!;
        const env = { ...args.options!.env };
        // Keep metadata-only SDK commands on the owned peer too. Model-body
        // transport still binds the captured official origin; only the dial seam
        // above maps that exact target into this credential-isolated fake server.
        if (authMode.startsWith('oauth') && !env.ANTHROPIC_BASE_URL?.includes('/closure-image-'))
          env.ANTHROPIC_BASE_URL = remote.url;
        return sdk.query({
          ...args,
          options: {
            ...args.options,
            env,
            spawnClaudeCodeProcess: (options) => {
              const child = spawn(options);
              children.add(child as ChildProcess);
              return child;
            },
          },
        });
      },
    }),
  });
  let lease: CliPreparedTurn | undefined;
  const prepare = async () => {
    lease = await adapter.prepareTurn!({
      protocol: 'claude-code-cli',
      executable,
      configRef,
      modelId: 'haiku',
    });
    return lease;
  };
  const input = (
    messages: readonly CliGenerationMessage[],
    extra: Partial<CliTurnInput> = {},
  ): CliTurnInput => ({
    protocol: 'claude-code-cli',
    executable,
    configRef,
    keyId: 'owned-image',
    modelId: 'haiku',
    projectPath: root,
    sessionId: 'owned-image-session',
    requestId: 'owned-image-request',
    mode: 'text-only',
    system: 'Owned original image transport fixture. No real model service.',
    messages,
    tools: [],
    thinking: { level: 'off' },
    maxOutputTokens: 512,
    maxRounds: 1,
    budget: {
      mode: 'cli-observed',
      maxVisibleRounds: 1,
      deadlineMs: Date.now() + 30000,
      reservationTokens: 65536,
    },
    nativeReference: {
      conversationId: 'owned-image',
      taskId: 'owned-image-task',
      attemptId: 'owned-image-attempt',
      originalRequestId: 'owned-image-original',
    },
    signal: new AbortController().signal,
    ...extra,
  });
  cleanup.push(async () => {
    await lease?.close();
    for (const profile of profiles) {
      await profile.close();
      await expect(access(profile.cwd)).rejects.toThrow();
    }
    for (const child of children)
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    records.push({
      authMode,
      targets,
      wire: remote.requests.map((request) => ({
        model: request.model,
        images: wireImages(request).map(metadata),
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
      !path.basename(root).startsWith('closure-claude-original-image-')
    )
      throw new Error('owned-fixture-root-mismatch');
    await rm(root, { recursive: true, force: true });
  });
  return { remote, root, settings, data, prepare, input, targets };
}

describe.runIf(enabled)('Claude prepared installed SDK original images', () => {
  it.each(['historical-user', 'historical-tool', 'current'] as const)(
    'sends %s >5MiB original plus the small original at the exact8MiB aggregate',
    async (position) => {
      const data = await originals(),
        f = await fixture(),
        lease = await f.prepare(),
        observed = callback();
      const messages: CliGenerationMessage[] =
        position === 'current'
          ? [
              { role: 'user', content: [image(data.small)] },
              { role: 'assistant', content: 'Committed answer' },
              { role: 'user', content: [image(data.large)] },
            ]
          : position === 'historical-user'
            ? [
                { role: 'user', content: [image(data.large)] },
                { role: 'assistant', content: 'Committed answer' },
                { role: 'user', content: [image(data.small)] },
              ]
            : [
                {
                  role: 'assistant',
                  content: '',
                  toolCalls: [{ id: 'committed-read', name: 'read_fixture', arguments: '{}' }],
                },
                {
                  role: 'tool',
                  toolCallId: 'committed-read',
                  content: 'Committed image',
                  parts: [{ type: 'image', data: data.large, mimeType: 'image/png' }],
                },
                { role: 'user', content: [image(data.small)] },
              ];
      const result = await lease.run(f.input(messages), observed);
      expect(result.text).toBe('Owned original image transport complete');
      expect(result.usageComplete).toBe(true);
      expect(f.remote.requests).toHaveLength(1);
      expect(observed.onVisibleRound).toHaveBeenCalledTimes(1);
      expect(observed.onAssistant).not.toHaveBeenCalled();
      const images = wireImages(f.remote.requests[0]),
        expected = position === 'current' ? [data.small, data.large] : [data.large, data.small];
      // Never dump multi-megabyte fixture image bodies on an assertion failure.
      expect(images.map((part) => metadata(part))).toEqual(
        expected.map((encoded) => metadata({ source: { media_type: 'image/png', data: encoded } })),
      );
      expect(images.map((part, index) => part.source.data === expected[index])).toEqual([
        true,
        true,
      ]);
      expect(
        images.every(
          (part) => part.source.type === 'base64' && part.source.media_type === 'image/png',
        ),
      ).toBe(true);
      expect(images.map(metadata).reduce((total, part) => total + part.bytes, 0)).toBe(
        8 * 1024 * 1024,
      );
      await expect(lease.run(f.input(messages), callback())).rejects.toThrow(/consumed|closed/);
      expect(f.remote.requests).toHaveLength(1);
      records.push({
        case: position,
        usage: result.usage,
        usageComplete: result.usageComplete,
        visibleResponses: 1,
      });
    },
    45000,
  );
  it.each(['auth-token', 'oauth-env', 'oauth-file'] as const)(
    'preserves selected %s authentication and original model through the installed SDK carrier',
    async (authMode) => {
      const data = await originals(),
        f = await fixture(undefined, undefined, authMode),
        lease = await f.prepare(),
        observed = callback();
      const result = await lease.run(
        f.input([{ role: 'user', content: [image(data.large), image(data.small)] }]),
        observed,
      );
      expect(result.usageComplete).toBe(true);
      expect(f.remote.requests).toHaveLength(1);
      expect(wireImages(f.remote.requests[0]).map((part) => metadata(part))).toEqual(
        [data.large, data.small].map((encoded) =>
          metadata({ source: { media_type: 'image/png', data: encoded } }),
        ),
      );
      expect(f.remote.requests[0].model).toBe(
        authMode === 'auth-token' ? 'owned-thirdparty-image-model' : 'claude-haiku-4-5-20251001',
      );
      if (authMode.startsWith('oauth'))
        expect(f.targets).toEqual([
          {
            origin: 'https://api.anthropic.com',
            path: '/v1/messages?beta=true',
            selectedAuthenticationMatches: true,
          },
        ]);
      expect(observed.onAssistant).not.toHaveBeenCalled();
    },
    45000,
  );
  it('requires the actual native input-media gate before any image query', async () => {
    const data = await originals(),
      f = await fixture(),
      lease = await f.prepare();
    await expect(
      lease.run(f.input([{ role: 'user', content: [image(data.small)] }]), {
        ...callback(),
        onInputMediaAccess: undefined,
      }),
    ).rejects.toThrow('image-admission-unavailable');
    expect(f.remote.requests).toHaveLength(0);
  }, 45000);

  it('refuses aggregate overflow and MIME mismatch before remote image delivery', async () => {
    const data = await originals();
    for (const messages of [
      [
        {
          role: 'user' as const,
          content: [image(data.large), image(data.small), image(data.small)],
        },
      ],
      [{ role: 'user' as const, content: [image(data.small, 'image/jpeg')] }],
    ]) {
      const f = await fixture(),
        lease = await f.prepare();
      await expect(lease.run(f.input(messages), callback())).rejects.toThrow(
        /image-bytes-limit|image-mime-mismatch/,
      );
      expect(f.remote.requests).toHaveLength(0);
    }
  }, 45000);
  it('refuses source replacement and original cancellation before any image release', async () => {
    const data = await originals();
    for (const kind of ['source', 'cancel'] as const) {
      const f = await fixture(),
        lease = await f.prepare(),
        controller = new AbortController();
      if (kind === 'source')
        await writeFile(
          f.settings,
          JSON.stringify({ env: { ...f.data.env, ANTHROPIC_API_KEY: 'changed-owned-source' } }),
        );
      if (kind === 'cancel') controller.abort(new Error('owned-image-cancelled'));
      const turn = f.input([{ role: 'user', content: [image(data.large)] }], {
        signal: controller.signal,
      });
      await expect(lease.run(turn, callback())).rejects.toThrow(
        kind === 'source' ? 'claude-cli-source-changed' : 'owned-image-cancelled',
      );
      expect(f.remote.requests).toHaveLength(0);
    }
  }, 45000);
  it('continues original image output beyond the visible allocation and retains actual usage', async () => {
    const data = await originals(),
      f = await fixture([
        { text: 'Owned partial image response', stopReason: 'max_tokens' },
        { text: 'Forbidden extra response', stopReason: 'end_turn' },
      ]);
    const lease = await f.prepare(),
      observed = callback();
    const input = f.input([{ role: 'user', content: [image(data.large)] }]);
    input.budget.deadlineMs = Date.now() - 1;
    expect(await lease.run(input, observed)).toMatchObject({
      text: 'Owned partial image responseForbidden extra response',
      usageComplete: true,
      usage: { totalTokens: 32 },
    });
    expect(observed.onVisibleRound).toHaveBeenCalledTimes(2);
    expect(observed.onAssistant).not.toHaveBeenCalled();
  }, 45000);
  it('cancels an in-flight original-image response without inventing complete usage', async () => {
    const requests: RequestBody[] = [];
    const server = createServer(async (request, response) => {
      let text = '';
      request.setEncoding('utf8');
      for await (const chunk of request) text += chunk;
      if (!request.url?.includes('/messages') || request.url.includes('count_tokens')) {
        response.end('{"input_tokens":10}');
        return;
      }
      const body = JSON.parse(text) as RequestBody;
      requests.push(body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'event: message_start\ndata: ' +
          JSON.stringify({
            type: 'message_start',
            message: {
              id: 'owned-image-partial',
              type: 'message',
              role: 'assistant',
              model: body.model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 0 },
            },
          }) +
          '\n\n',
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('owned-loopback-address');
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const data = await originals(),
      f = await fixture(undefined, { url: `http://127.0.0.1:${address.port}`, requests }),
      lease = await f.prepare(),
      observed = callback(),
      controller = new AbortController();
    const running = lease.run(
      f.input([{ role: 'user', content: [image(data.large)] }], { signal: controller.signal }),
      observed,
    );
    const settled = running.then(
      () => {
        throw new Error('expected owned cancellation');
      },
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(observed.onUsage).toHaveBeenCalled(), { timeout: 10000 });
    controller.abort(new Error('owned-image-midstream-cancelled'));
    expect(await settled).toMatchObject({
      message: 'owned-image-midstream-cancelled',
      usageComplete: false,
      usage: { promptTokens: 10 },
    });
    expect(requests).toHaveLength(1);
    expect(observed.onAssistant).not.toHaveBeenCalled();
  }, 45000);
});
