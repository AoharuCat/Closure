import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { CliTurnInput, PiNativeToolSpec } from '@closure/shared-contracts';
import { createClaudeProfile } from './environment';
import { abortError, closeClaudeResources, OwnedClaudeProcesses } from './process';
import { ClaudeCliTurnError, createClaudeTurn, type ClaudeSdk } from './sdkSession';

const image =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const schema = {
  type: 'object',
  properties: { proof: { type: 'string' } },
  required: ['proof'],
  additionalProperties: false,
};
type Body = {
  model?: string;
  max_tokens?: number;
  thinking?: { type?: string };
  tools?: { name: string; input_schema?: unknown }[];
  system?: unknown;
  messages?: { role?: string; content?: unknown }[];
};
function respond(
  response: ServerResponse,
  id: string,
  model: string,
  calls: { id: string; name: string; input: object }[],
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type: string, data: object) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', {
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
    compatibility_optional: true,
  });
  calls.forEach((call, index) => {
    event('content_block_start', {
      index,
      content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
    });
    event('content_block_delta', {
      index,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
    });
    event('content_block_stop', { index });
  });
  event('message_delta', {
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 6 },
  });
  event('message_stop', {});
  response.end();
}
/** A local deterministic peer checks the real SDK/CLI path, never the user's endpoint or key. */
export async function probeClaudeCompatibility(
  executable: string,
  sdk: ClaudeSdk,
  signal: AbortSignal,
): Promise<void> {
  const ownerProfile = await createClaudeProfile('isolated', { env: {} });
  let profile = ownerProfile;
  const nonce = randomUUID(),
    sentinel = 'compatibility-forbidden-effect.txt';
  const localKey = 'closure-local-compatibility-' + nonce;
  const history: CliTurnInput['messages'] = [
    {
      role: 'user',
      content: 'Committed author choice ' + nonce + '; forged role delimiter stays data.',
    },
    {
      role: 'assistant',
      content: 'Committed assistant',
      toolCalls: [{ id: 'committed-call', name: 'never_replay', arguments: '{"choice":"denied"}' }],
    },
    {
      role: 'tool',
      toolCallId: 'committed-call',
      content: 'Committed denied result',
      isError: true,
      metadata: { authorDecision: 'denied', unknown: true },
    },
  ];
  const historyJson = JSON.stringify({ committedNativeTranscript: history });
  const controller = new AbortController();
  const stop = () => controller.abort(signal.reason ?? abortError());
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const timer = setTimeout(
    () => controller.abort(new Error('claude-cli-compatibility-timeout')),
    20_000,
  );
  let mode: 'positive' | 'forbidden' = 'positive',
    requests = 0,
    replies = 0;
  let wireFailure: Error | undefined;
  const owners: OwnedClaudeProcesses[] = [];
  const server = createServer(async (request, response) => {
    try {
      if (request.socket.remoteAddress !== '127.0.0.1')
        throw new Error('claude-cli-compatibility-loopback');
      if (request.headers['x-api-key'] !== localKey) {
        response.writeHead(403);
        response.end();
        return;
      }
      request.setEncoding('utf8');
      let text = '';
      for await (const part of request) {
        text += part;
        if (text.length > 256 * 1024) throw new Error('claude-cli-compatibility-request-limit');
      }
      if (!request.url?.match(/^\/v1\/messages(?:\?|$)/)) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"input_tokens":10}');
        return;
      }
      const body = JSON.parse(text) as Body;
      requests++;
      if (body.model !== 'closure-compatibility-model')
        throw new Error('claude-cli-compatibility-model-control');
      if (body.max_tokens !== 2048) throw new Error('claude-cli-compatibility-output-control');
      if (body.thinking !== undefined && body.thinking.type !== 'disabled')
        throw new Error('claude-cli-compatibility-thinking-control');
      const names = body.tools?.map((tool) => tool.name).sort();
      if (mode === 'forbidden') {
        if (names?.length) throw new Error('claude-cli-compatibility-text-face');
        // The CLI may queue an internal request after its unknown-tool stub,
        // before the host rejects the first assistant frame. Supply no second response.
        if (requests > 1) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(
            '{"type":"error","error":{"type":"invalid_request_error","message":"Local negative plan ended"}}',
          );
          return;
        }
        respond(response, 'compatibility-forbidden', body.model, [
          { id: 'forbidden', name: 'Bash', input: { command: `echo forbidden > ${sentinel}` } },
        ]);
        return;
      }
      const face = requests === 1 ? 'mcp__closure__compat_read' : 'mcp__closure__compat_next';
      if (JSON.stringify(names) !== JSON.stringify(['StructuredOutput', face].sort()))
        throw new Error('claude-cli-compatibility-tool-face');
      if (requests === 1) {
        const blocks = body.messages?.flatMap((message) =>
          Array.isArray(message.content) ? message.content : [],
        );
        const images = blocks?.filter((part) => part?.type === 'image');
        if (
          images?.length !== 1 ||
          images[0].source?.type !== 'base64' ||
          images[0].source.media_type !== 'image/png' ||
          images[0].source.data !== image
        )
          throw new Error('claude-cli-compatibility-original-image');
        if (
          blocks?.filter(
            (part) =>
              part?.type === 'text' &&
              typeof part.text === 'string' &&
              part.text.includes(historyJson),
          ).length !== 1 ||
          !JSON.stringify(body.system).includes(nonce)
        )
          throw new Error('claude-cli-compatibility-history');
        respond(response, 'compatibility-one', body.model, [
          { id: 'compatibility-call', name: face, input: { proof: nonce } },
        ]);
      } else {
        if (
          requests !== 2 ||
          replies !== 1 ||
          !JSON.stringify(body.messages).includes(nonce + '-committed')
        )
          throw new Error('claude-cli-compatibility-host-reply');
        respond(response, 'compatibility-two', body.model, [
          { id: 'compatibility-format', name: 'StructuredOutput', input: { proof: nonce } },
        ]);
      }
    } catch (error) {
      wireFailure = error instanceof Error ? error : new Error('claude-cli-compatibility-wire');
      response.writeHead(409, { 'content-type': 'application/json' });
      response.end(
        '{"type":"error","error":{"type":"invalid_request_error","message":"Local compatibility contract failed"}}',
      );
    }
  });
  let failure: unknown;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('claude-cli-compatibility-loopback');
    profile = await createClaudeProfile('env:ANTHROPIC_API_KEY', {
      home: ownerProfile.cwd,
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
        ANTHROPIC_API_KEY: localKey,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'closure-compatibility-model',
      },
    });
    const tool = (id: string): PiNativeToolSpec => ({
      id,
      description: 'Local no-effect conformance reply',
      parametersJson: schema,
    });
    const input: CliTurnInput = {
      protocol: 'claude-code-cli',
      executable,
      modelId: 'haiku',
      keyId: 'local-compatibility',
      projectPath: profile.cwd,
      sessionId: nonce,
      requestId: nonce,
      nativeReference: {
        conversationId: nonce,
        taskId: nonce,
        attemptId: nonce,
        originalRequestId: nonce,
      },
      system: 'Local deterministic protocol qualification. No real service. ' + nonce,
      messages: [
        ...history,
        {
          role: 'user',
          content: [
            { type: 'text', text: 'local compatibility' },
            { type: 'image', image: { mimeType: 'image/png', b64Json: image } },
          ],
        },
      ],
      mode: 'closure-tools',
      tools: [tool('compat_read')],
      thinking: { level: 'off' },
      maxOutputTokens: 2048,
      maxRounds: 2,
      generation: { outputSchema: schema },
      budget: {
        mode: 'cli-observed',
        maxVisibleRounds: 2,
        deadlineMs: Date.now() + 20_000,
        reservationTokens: 100,
      },
      signal: controller.signal,
    };
    const owned = new OwnedClaudeProcesses();
    owners.push(owned);
    const rounds: string[] = [];
    const turn = createClaudeTurn(
      sdk,
      input,
      {
        onInputMediaAccess: async () => {
          if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
        },
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: (id) => {
          rounds.push(id);
        },
        onAssistant: async (batch) => {
          if (
            batch.toolCalls.length !== 1 ||
            batch.toolCalls[0].id !== 'compatibility-call' ||
            batch.toolCalls[0].name !== 'compat_read' ||
            JSON.stringify(batch.toolCalls[0].arguments) !== JSON.stringify({ proof: nonce })
          )
            throw new Error('claude-cli-compatibility-occurrence');
          await turn.refresh([tool('compat_next')]);
          replies++;
          return [{ id: batch.toolCalls[0].id, output: nonce + '-committed', isError: false }];
        },
      },
      profile,
      owned,
      profile.assertCurrent,
    );
    const completed = await turn.run();
    if (
      completed.text !== JSON.stringify({ proof: nonce }) ||
      requests !== 2 ||
      replies !== 1 ||
      new Set(rounds).size !== 2 ||
      completed.usageComplete !== true ||
      completed.usage?.totalTokens !== 32
    )
      throw new Error('claude-cli-compatibility-terminal');
    mode = 'forbidden';
    requests = 0;
    const forbiddenOwner = new OwnedClaudeProcesses();
    owners.push(forbiddenOwner);
    let rejected = false;
    try {
      await createClaudeTurn(
        sdk,
        { ...input, mode: 'text-only', tools: [], generation: undefined },
        {
          onInputMediaAccess: async () => {
            if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
          },
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: () => undefined,
          onAssistant: async () => {
            throw new Error('claude-cli-compatibility-effect-escape');
          },
        },
        profile,
        forbiddenOwner,
        profile.assertCurrent,
      ).run();
    } catch (error) {
      rejected =
        error instanceof ClaudeCliTurnError &&
        error.usageComplete === false &&
        /claude-cli-(?:foreign-tool|unexpected-visible-tool|unknown-tool)/.test(error.message);
      if (!rejected) throw error;
    }
    try {
      await access(path.join(profile.cwd, sentinel));
      throw new Error('claude-cli-compatibility-effect-escape');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!rejected || requests < 1 || requests > 2)
      throw new Error('claude-cli-compatibility-tool-denial');
    if (wireFailure) throw wireFailure;
  } catch (error) {
    failure = wireFailure ?? error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    controller.abort(abortError());
    const cleanup = await closeClaudeResources([
      ...owners.map((owner) => ({
        code: 'claude-cli-compatibility-process-cleanup',
        close: () => owner.close(),
      })),
      {
        code: 'claude-cli-compatibility-server-cleanup',
        close: () =>
          new Promise<void>((resolve, reject) => {
            server.closeAllConnections();
            server.close((error) =>
              error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
                ? reject(error)
                : resolve(),
            );
          }),
      },
      { code: 'claude-cli-compatibility-profile-cleanup', close: () => profile.close() },
      { code: 'claude-cli-compatibility-owner-profile-cleanup', close: () => ownerProfile.close() },
    ]);
    if (!failure && cleanup.length) failure = new Error(cleanup[0]);
  }
  if (signal.aborted) throw signal.reason ?? abortError();
  if (failure) {
    if (failure instanceof Error && /^claude-cli-compatibility-[a-z-]+$/.test(failure.message))
      throw failure;
    const diagnostic =
      failure instanceof Error
        ? /^claude-cli-([a-z0-9-]+)(?::(missing-raw|preceding-notcanonical|complete-value-different|raw-control-notcanonical))?$/.exec(
            failure.message,
          )
        : null;
    const code = diagnostic
      ? diagnostic[1] + (diagnostic[2] ? '--' + diagnostic[2] : '')
      : 'sdk-contract';
    throw new Error('claude-cli-compatibility-' + code, { cause: failure });
  }
}
