import { afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { CliTurnInput } from '@closure/shared-contracts';
import {
  createClaudeProfile,
  resolveClaudeExecutable,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import { OwnedClaudeProcesses } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import { loadClaudeSdk } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';

export const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
export interface RequestBody {
  model?: string;
  max_tokens?: number;
  thinking?: { type: string; budget_tokens?: number };
  output_config?: { effort?: string };
  system?: unknown;
  tools?: { name: string; input_schema?: Record<string, unknown> }[];
  messages?: { role: string; content: unknown }[];
}
export interface FixtureResponse {
  text: string;
  stopReason: 'max_tokens' | 'end_turn' | 'tool_use';
  initialText?: string;
  chunks?: readonly string[];
  calls?: readonly { id: string; name: string; input: Record<string, unknown> }[];
}
export type FixtureMode =
  | 'text'
  | 'tools'
  | 'author'
  | 'forbidden'
  | 'end-control'
  | 'structured'
  | 'bad-structured'
  | 'native-terminal'
  | 'thinking-text'
  | 'capped-thinking'
  | 'capped-text'
  | 'capped-json'
  | 'twice-capped-json'
  | 'capped-facts'
  | 'twice-capped-facts'
  | 'thinking-budget-facts'
  | 'ignored-thinking-facts';
export async function api(
  mode: FixtureMode,
  reportedModel?: string,
  plan?: readonly FixtureResponse[],
): Promise<{
  url: string;
  requests: RequestBody[];
  authentication: { authorization?: string; apiKey?: string; url?: string }[];
}> {
  const requests: RequestBody[] = [];
  const authentication: { authorization?: string; apiKey?: string; url?: string }[] = [];
  const server: Server = createServer(async (request, response) => {
    request.setEncoding('utf8'); // Keep multibyte fixture requests intact across HTTP chunks.
    let text = '';
    for await (const bytes of request) text += bytes.toString();
    if (!request.url?.includes('/messages') || request.url.includes('count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ input_tokens: 10 }));
      return;
    }
    const body = JSON.parse(text) as RequestBody;
    requests.push(body);
    const planned = plan?.[requests.length - 1];
    if (plan && !planned) {
      response.writeHead(409, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Owned response plan exhausted' },
        }),
      );
      return;
    }
    // Synthetic provider policy, not a claim about GLM's internal allocation:
    // spend an oversized requested thinking budget, otherwise leave text room.
    const thinkingDominates =
      mode === 'ignored-thinking-facts' ||
      (mode === 'thinking-budget-facts' &&
        body.thinking?.type !== 'disabled' &&
        (body.thinking?.type !== 'enabled' ||
          (body.thinking.budget_tokens ?? Infinity) > Math.floor((body.max_tokens ?? 0) / 4)));
    if (thinkingDominates && requests.length > 3) {
      response.writeHead(409);
      response.end('owned synthetic provider plan exhausted');
      return;
    }
    authentication.push({
      authorization: request.headers.authorization,
      apiKey:
        typeof request.headers['x-api-key'] === 'string' ? request.headers['x-api-key'] : undefined,
      url: request.url,
    });
    const first = requests.length === 1;
    // An SDK-registered format tool changes the controlled provider's output
    // carrier. Capped facts spend their first response on reasoning only,
    // then return all facts via the exact zero-effect official control. No
    // existing text prefix is discarded to manufacture a valid final object.
    const formatActive = !plan && body.tools?.some((tool) => tool.name === 'StructuredOutput');
    const formatFacts =
      formatActive &&
      [
        'capped-facts',
        'twice-capped-facts',
        'thinking-budget-facts',
        'ignored-thinking-facts',
      ].includes(mode);
    const formatCapped =
      formatFacts &&
      (thinkingDominates || first || (mode === 'twice-capped-facts' && requests.length <= 2));
    const facts = {
      synopsis: 'An owned fixture records a brass key and an explicit witnessed choice.',
      entities: [],
      events: [],
      relationshipEdges: [],
      foreshadowPlanted: [],
      infoGap: [],
    };
    const formatCalls =
      formatActive &&
      !formatCapped &&
      (formatFacts || ['structured', 'bad-structured'].includes(mode))
        ? [
            {
              id: 'official-format-' + requests.length,
              name: 'StructuredOutput',
              input: formatFacts
                ? facts
                : { 正文: mode === 'bad-structured' ? 1 : '😀', decision: 'accepted' },
            },
          ]
        : undefined;
    const calls =
      planned?.calls ??
      formatCalls ??
      (first && mode === 'tools'
        ? [
            { id: 'actual-call-a', name: 'mcp__closure__read_fixture', input: { value: 'same' } },
            { id: 'actual-call-b', name: 'mcp__closure__read_fixture', input: { value: 'same' } },
          ]
        : first && mode === 'author'
          ? [
              {
                id: 'actual-author-call',
                name: 'mcp__closure__ask_author',
                input: { question: 'Pick an opening', choices: ['watch', 'ferry'] },
              },
            ]
          : first && mode === 'forbidden'
            ? [
                {
                  id: 'builtin-bash',
                  name: 'Bash',
                  input: { command: 'echo forbidden > forbidden-effect.txt' },
                },
              ]
            : first && mode === 'end-control'
              ? [{ id: 'end-control', name: 'EndConversation', input: {} }]
              : first && mode === 'native-terminal'
                ? [
                    {
                      id: 'native-terminal-call',
                      name: 'mcp__closure__present_result',
                      input: { summary: '73 / 3 / blue' },
                    },
                  ]
                : []);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, data: unknown) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`);
    event('message_start', {
      message: {
        id: 'fixture-response-' + requests.length,
        type: 'message',
        role: 'assistant',
        model: reportedModel ?? body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 10,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
    if (calls.length && planned?.text) {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: planned.text } });
      event('content_block_stop', { index: 0 });
    }
    if (calls.length)
      calls.forEach((call, callIndex) => {
        const index = callIndex + (planned?.text ? 1 : 0);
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
    else {
      if (
        mode === 'thinking-text' ||
        (mode === 'capped-thinking' && first) ||
        mode === 'thinking-budget-facts' ||
        mode === 'ignored-thinking-facts'
      ) {
        event('content_block_start', {
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        });
        event('content_block_delta', {
          index: 0,
          delta: {
            type: 'thinking_delta',
            thinking: thinkingDominates
              ? 'Controlled allocation. '.repeat(1000)
              : 'Controlled thought.',
          },
        });
        event('content_block_delta', {
          index: 0,
          delta: { type: 'signature_delta', signature: 'fixture-only-signature' },
        });
        event('content_block_stop', { index: 0 });
      }
      const index =
        mode === 'thinking-text' ||
        mode === 'thinking-budget-facts' ||
        mode === 'ignored-thinking-facts'
          ? 1
          : 0;
      if ((mode !== 'capped-thinking' || !first) && !formatCapped) {
        event('content_block_start', {
          index,
          content_block: { type: 'text', text: planned?.initialText ?? '' },
        });
        const delta = thinkingDominates
          ? first
            ? '{"synopsis":"'
            : 'An incomplete owned fixture'
          : mode === 'capped-facts' ||
              mode === 'twice-capped-facts' ||
              mode === 'thinking-budget-facts'
            ? first
              ? '{"synopsis":'
              : '"An owned fixture records a brass key and an explicit witnessed choice.","entities":[],"events":[],"relationshipEdges":[],"foreshadowPlanted":[],"infoGap":[]}'
            : mode === 'capped-json' || mode === 'twice-capped-json'
              ? first
                ? '{"answer":'
                : '"complete"}'
              : mode === 'structured'
                ? '{"正文":"😀","decision":"accepted"}'
                : mode === 'bad-structured'
                  ? '{"正文":1,"decision":"accepted"}'
                  : 'local fixture complete';
        for (const chunk of planned?.chunks ?? [planned?.text ?? delta])
          event('content_block_delta', { index, delta: { type: 'text_delta', text: chunk } });
        event('content_block_stop', { index });
      }
    }
    event('message_delta', {
      delta: {
        stop_reason:
          planned?.stopReason ??
          (thinkingDominates ||
          (first &&
            [
              'capped-thinking',
              'capped-text',
              'capped-json',
              'capped-facts',
              'thinking-budget-facts',
            ].includes(mode)) ||
          (['twice-capped-json', 'twice-capped-facts'].includes(mode) && requests.length <= 2)
            ? 'max_tokens'
            : calls.length
              ? 'tool_use'
              : 'end_turn'),
        stop_sequence: null,
      },
      usage: { output_tokens: thinkingDominates ? body.max_tokens : 6 },
    });
    event('message_stop', {});
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback-address-missing');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${address.port}`, requests, authentication };
}
export async function setup(
  mode: FixtureMode,
  reportedModel?: string,
  plan?: readonly FixtureResponse[],
) {
  const fixture = await api(mode, reportedModel, plan);
  const profile = await createClaudeProfile('isolated');
  cleanup.push(profile.close);
  profile.env.ANTHROPIC_BASE_URL = fixture.url;
  profile.env.ANTHROPIC_API_KEY = 'fixture-key-no-real-account';
  const executable = await resolveClaudeExecutable();
  if (!executable) throw new Error('installed-claude-missing');
  const owned = new OwnedClaudeProcesses();
  cleanup.push(() => owned.close());
  const input: CliTurnInput = {
    protocol: 'claude-code-cli',
    executable,
    keyId: 'local-fixture',
    modelId: 'haiku',
    projectPath: profile.cwd,
    sessionId: 'native-fixture-session',
    requestId: 'native-fixture-request',
    mode:
      mode === 'tools' || mode === 'author' || mode === 'end-control' || mode === 'native-terminal'
        ? 'closure-tools'
        : 'text-only',
    system: 'Controlled protocol test. No real model service.',
    messages: [{ role: 'user', content: 'fixture prompt' }],
    tools: [],
    thinking: { level: 'off' },
    maxRounds: 3,
    budget: {
      mode: 'cli-observed',
      maxVisibleRounds: 3,
      deadlineMs: Date.now() + 35_000,
      reservationTokens: 100,
    },
    nativeReference: {
      conversationId: 'native-fixture-conversation',
      taskId: 'native-fixture-task',
      attemptId: 'native-fixture-attempt',
      originalRequestId: 'native-original',
    },
    signal: new AbortController().signal,
  };
  return { fixture, profile, executable, owned, input, sdk: await loadClaudeSdk() };
}
