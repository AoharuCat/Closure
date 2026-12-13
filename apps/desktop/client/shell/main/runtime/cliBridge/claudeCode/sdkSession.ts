import { randomBytes, randomUUID } from 'node:crypto';
import type { HookCallback, Options, Query, SDKUserMessage } from '@closure/claude-cli-sdk';
import type {
  CliAssistantBatch,
  CliToolReply,
  CliTurnCallbacks,
  CliTurnCompletion,
  CliTurnInput,
  GenerationUsage,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import {
  DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA,
  READER_AUDIT_WIRE_JSON_SCHEMA,
  piNativeMarkdownOutputAllocationSchema,
} from '@closure/shared-contracts';
import {
  CLAUDE_CALL_TOKEN,
  CLAUDE_FORMAT_TOOL,
  CLAUDE_MCP_SERVER,
  CLAUDE_TOOL_PREFIX,
  ClaudeEventStream,
  canonicalClaudeTool,
} from '@closure/model-protocols/claudeCodeCli/protocol';
import {
  composeClaudeInput,
  claudeThinking,
  validateClaudeControls,
} from '@closure/model-protocols/claudeCodeCli/transcript';
import type { ClaudeProfile } from './environment';
import {
  abortable,
  abortError,
  bounded,
  closeClaudeResources,
  OwnedClaudeProcesses,
} from './process';
import { claudeStructuredOutput } from './structuredOutput';
import { ClaudeFormatControl } from './formatControl';
import {
  createClaudeImageTransport,
  type ClaudeImageTransport,
  type ClaudeImageTransportFactory,
} from './imageTransport';
import type { ClaudeOriginalImage } from './imageRequestBody';

export type ClaudeSdk = typeof import('@closure/claude-cli-sdk');
export const loadClaudeSdk = (): Promise<ClaudeSdk> => import('@closure/claude-cli-sdk');
/** Provider facts remain available on failed invocations; they do not certify a backend. */
export class ClaudeCliTurnError extends Error {
  readonly usageComplete = false;
  readonly usage?: GenerationUsage;
  readonly reportedModelIds: readonly string[];
  readonly sdkCheckpoint?: ClaudeEventStream['checkpoint'];
  cleanupFailures: readonly string[] = [];
  constructor(
    error: unknown,
    usage: GenerationUsage | undefined,
    reportedModelIds: readonly string[],
    checkpoint?: ClaudeEventStream['checkpoint'],
  ) {
    super(error instanceof Error ? error.message : 'claude-cli-turn-failed', { cause: error });
    this.name = error instanceof Error ? error.name : 'Error';
    this.usage = usage;
    this.reportedModelIds = [...reportedModelIds];
    this.sdkCheckpoint = checkpoint;
  }
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
interface BoundCall {
  call: CliAssistantBatch['toolCalls'][number];
  reply: Promise<CliToolReply>;
}
/** Tokens correlate already-host-executed calls to SDK MCP results. They authorize no effect. */
export const CLAUDE_TOOL_RESULT_MAX_CHARS = 131_072;
export const CLAUDE_TOOL_RESULT_MAX_UTF8_BYTES = 384 * 1024;
const CLAUDE_TOOL_RESULT_WRAPPER_RESERVE_BYTES = 16 * 1024;
const CLAUDE_TOOL_METADATA_BUDGET_BYTES = 8 * 1024;

function truncateTextBounded(
  text: string,
  maxChars: number,
  maxUtf8Bytes: number,
): { text: string; truncated: boolean; keptChars: number } {
  const safeMaxChars = Math.max(0, Math.floor(maxChars));
  const safeMaxBytes = Math.max(0, Math.floor(maxUtf8Bytes));
  if (text.length <= safeMaxChars && Buffer.byteLength(text, 'utf8') <= safeMaxBytes) {
    return { text, truncated: false, keptChars: text.length };
  }
  let low = 0;
  let high = Math.min(text.length, safeMaxChars);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= safeMaxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) {
    end--;
  }
  return { text: text.slice(0, end), truncated: true, keptChars: end };
}

function pushChunkedText(content: { type: 'text'; text: string }[], text: string): void {
  for (let offset = 0; offset < text.length || (offset === 0 && !text.length); ) {
    let end = Math.min(offset + 4096, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    content.push({ type: 'text', text: text.slice(offset, end) });
    if (!text.length) break;
    offset = end;
  }
}

export class ClaudeToolReplies {
  private readonly disposed = new AbortController();
  private calls = new Map<string, BoundCall>();
  private waiters = new Map<
    string,
    { resolve(call: BoundCall): void; reject(error: unknown): void }
  >();
  private prepared = new Set<string>();
  private tokens = new Map<string, { call: BoundCall; generation: string }>();
  private generation = randomUUID();
  private face = new Map<string, PiNativeToolSpec>();
  constructor(
    private signal: AbortSignal,
    tools: readonly PiNativeToolSpec[],
    private readonly registerImages?: (
      callId: string,
      images: readonly { data: string; mimeType: string }[],
    ) => void,
  ) {
    this.refresh(tools);
  }
  refresh(tools: readonly PiNativeToolSpec[]): void {
    if (this.disposed.signal.aborted) throw new Error('claude-cli-tool-replies-closed');
    const next = new Map<string, PiNativeToolSpec>();
    for (const tool of tools) {
      canonicalClaudeTool(CLAUDE_TOOL_PREFIX + tool.id);
      if (
        next.has(tool.id) ||
        CLAUDE_CALL_TOKEN in ((tool.parametersJson.properties ?? {}) as object)
      )
        throw new Error('claude-cli-tool-face-invalid');
      next.set(tool.id, tool);
    }
    this.face = next;
  }
  tools(): readonly PiNativeToolSpec[] {
    return [...this.face.values()];
  }
  bind(batch: CliAssistantBatch, ready: Promise<readonly CliToolReply[]>): void {
    if (this.signal.aborted) throw this.signal.reason ?? abortError();
    if (this.disposed.signal.aborted) throw new Error('claude-cli-tool-replies-closed');
    for (const call of batch.toolCalls) {
      if (
        this.calls.has(call.id) ||
        !this.face.has(call.name) ||
        CLAUDE_CALL_TOKEN in call.arguments
      )
        throw new Error('claude-cli-tool-batch-conflict');
    }
    const ordered = ready.then((replies) => {
      if (
        replies.length !== batch.toolCalls.length ||
        replies.some((reply, index) => reply.id !== batch.toolCalls[index].id)
      )
        throw new Error('claude-cli-tool-reply-order-invalid');
      return replies;
    });
    void ordered.catch(() => undefined);
    batch.toolCalls.forEach((call, index) => {
      const reply = ordered.then((replies) => replies[index]);
      void reply.catch(() => undefined);
      // Native normalization must not alter the original SDK correlation input.
      const bound = { call: { ...call, arguments: structuredClone(call.arguments) }, reply };
      this.calls.set(call.id, bound);
      this.waiters.get(call.id)?.resolve(bound);
      this.waiters.delete(call.id);
    });
  }
  preToolUse: HookCallback = async (input, toolUseId, { signal: hookSignal }) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const deny = () => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse' as const,
        permissionDecision: 'deny' as const,
        permissionDecisionReason: 'Outside the current Closure tool face or cancelled',
      },
    });
    if (
      this.signal.aborted ||
      this.disposed.signal.aborted ||
      hookSignal.aborted ||
      !toolUseId ||
      input.tool_use_id !== toolUseId
    )
      return deny();
    let name: string;
    try {
      name = canonicalClaudeTool(input.tool_name);
    } catch {
      return deny();
    }
    const found = this.calls.get(toolUseId);
    if (
      (!this.face.has(name) && found?.call.name !== name) ||
      !input.tool_input ||
      typeof input.tool_input !== 'object' ||
      Array.isArray(input.tool_input) ||
      CLAUDE_CALL_TOKEN in input.tool_input ||
      this.prepared.has(toolUseId)
    )
      return deny();
    this.prepared.add(toolUseId);
    const wait = found
      ? Promise.resolve(found)
      : new Promise<BoundCall>((resolve, reject) => {
          this.waiters.set(toolUseId, { resolve, reject });
        });
    try {
      const bound = await abortable(
        wait,
        AbortSignal.any([this.signal, this.disposed.signal, hookSignal]),
      );
      if (
        bound.call.name !== name ||
        canonical(bound.call.arguments) !== canonical(input.tool_input)
      )
        throw new Error('claude-cli-hook-arguments-conflict');
      if (this.signal.aborted || this.disposed.signal.aborted || hookSignal.aborted) return deny();
      const token = randomBytes(32).toString('hex');
      this.tokens.set(token, { call: bound, generation: this.generation });
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: { ...bound.call.arguments, [CLAUDE_CALL_TOKEN]: token },
        },
      };
    } finally {
      this.waiters.delete(toolUseId);
    }
  };
  async result(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{
    content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
    isError: boolean;
  }> {
    if (this.signal.aborted) throw this.signal.reason ?? abortError();
    const token = args?.[CLAUDE_CALL_TOKEN];
    const bound = typeof token === 'string' ? this.tokens.get(token) : undefined;
    const original = { ...args };
    delete original[CLAUDE_CALL_TOKEN];
    if (
      !bound ||
      bound.generation !== this.generation ||
      bound.call.call.name !== name ||
      canonical(original) !== canonical(bound.call.call.arguments)
    )
      throw new Error('claude-cli-mcp-correlation-invalid');
    this.tokens.delete(token as string);
    const reply = await abortable(
      bound.call.reply,
      AbortSignal.any([this.signal, this.disposed.signal]),
    );
    if (this.signal.aborted) throw this.signal.reason ?? abortError();
    if (this.disposed.signal.aborted) throw this.disposed.signal.reason;
    const content: { type: 'text'; text: string }[] = [];
    const metadataRaw = reply.metadata ? JSON.stringify({ metadata: reply.metadata }) : undefined;
    const rawTotalChars = reply.output.length + (metadataRaw?.length ?? 0);
    const rawTotalBytes =
      Buffer.byteLength(reply.output, 'utf8') +
      (metadataRaw ? Buffer.byteLength(metadataRaw, 'utf8') : 0);
    const maxPayloadBytes =
      CLAUDE_TOOL_RESULT_MAX_UTF8_BYTES - CLAUDE_TOOL_RESULT_WRAPPER_RESERVE_BYTES;

    if (rawTotalChars <= CLAUDE_TOOL_RESULT_MAX_CHARS && rawTotalBytes <= maxPayloadBytes) {
      pushChunkedText(content, reply.output);
      if (metadataRaw !== undefined) pushChunkedText(content, metadataRaw);
    } else {
      // Wave 10 S3-P1-6: Gracefully truncate oversized tool outputs with explicit continuation offset
      // instead of throwing `claude-cli-tool-result-too-large` and aborting the turn.
      let metadataBlock = metadataRaw;
      if (
        metadataBlock !== undefined &&
        Buffer.byteLength(metadataBlock, 'utf8') > CLAUDE_TOOL_METADATA_BUDGET_BYTES
      ) {
        metadataBlock = JSON.stringify({
          metadata: {
            _truncated: true,
            originalBytes: Buffer.byteLength(metadataBlock, 'utf8'),
          },
        });
      }
      const metaChars = metadataBlock?.length ?? 0;
      const metaBytes = metadataBlock ? Buffer.byteLength(metadataBlock, 'utf8') : 0;
      const noticeReserveChars = 256;
      const noticeReserveBytes = 512;
      const outputMaxChars = Math.max(
        256,
        CLAUDE_TOOL_RESULT_MAX_CHARS - metaChars - noticeReserveChars,
      );
      const outputMaxBytes = Math.max(512, maxPayloadBytes - metaBytes - noticeReserveBytes);
      const truncated = truncateTextBounded(reply.output, outputMaxChars, outputMaxBytes);
      const finalOutput = truncated.truncated
        ? `${truncated.text}\n\n[Claude CLI 工具结果超长已安全截断：原长 ${reply.output.length} 字符（${Buffer.byteLength(reply.output, 'utf8')} 字节），已返回前 ${truncated.keptChars} 字符。请使用 offsetChar=${truncated.keptChars}（或 head/tail/focus/分页参数）分段续读剩余内容。]`
        : truncated.text;
      pushChunkedText(content, finalOutput);
      if (metadataBlock !== undefined) pushChunkedText(content, metadataBlock);
    }
    const images = reply.parts?.filter((part) => part.type === 'image') ?? [];
    if (images.length && !this.registerImages)
      throw new Error('claude-cli-tool-image-transport-unqualified');
    if (images.length) this.registerImages!(bound.call.call.id, images);
    return {
      content: [...content, ...images.map((image) => ({ ...image }))],
      isError: reply.isError,
    };
  }
  close(): void {
    this.disposed.abort(abortError());
    this.generation = randomUUID();
    this.tokens.clear();
    for (const waiter of this.waiters.values()) waiter.reject(this.signal.reason ?? abortError());
    this.waiters.clear();
    this.calls.clear();
    this.prepared.clear();
    this.face.clear();
  }
}
export function isolatedClaudeOptions(
  executable: string,
  profile: ClaudeProfile,
  owned: OwnedClaudeProcesses,
): Options {
  return {
    pathToClaudeCodeExecutable: executable,
    cwd: profile.cwd,
    env: profile.env,
    tools: [],
    allowedTools: [],
    skills: [],
    plugins: [],
    agents: {},
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    permissionMode: 'default',
    persistSession: false,
    includePartialMessages: true,
    promptSuggestions: false,
    agentProgressSummaries: false,
    systemPrompt: { type: 'custom', prompt: '', snapshot: false },
    extraArgs: { restricted: null, 'disable-slash-commands': null },
    spawnClaudeCodeProcess: owned.spawn,
  };
}
export async function checkClaudePolicy(sdk: ClaudeSdk, profile: ClaudeProfile): Promise<void> {
  const resolved = await sdk.resolveSettings({ cwd: profile.cwd, settingSources: [] }).catch(() => {
    throw new Error('claude-cli-policy-unavailable');
  });
  if (
    resolved.sources.some(
      (source) => source.source === 'managed' && Object.keys(source.settings).length,
    )
  )
    throw new Error('claude-cli-managed-policy-unqualified');
}
export interface ClaudeRunningTurn {
  run(): Promise<CliTurnCompletion>;
  refresh(tools: readonly PiNativeToolSpec[]): Promise<void>;
  cancel(reason: string): Promise<void>;
}
export function createClaudeTurn(
  sdk: ClaudeSdk,
  input: CliTurnInput,
  callbacks: CliTurnCallbacks,
  profile: ClaudeProfile,
  owned: OwnedClaudeProcesses,
  assertSource?: (signal: AbortSignal) => Promise<void>,
  imageTransportFactory: ClaudeImageTransportFactory = createClaudeImageTransport,
): ClaudeRunningTurn {
  const controller = new AbortController();
  let query: Query | undefined;
  let server: ReturnType<ClaudeSdk['createSdkMcpServer']> | undefined;
  let stopInput: (() => void) | undefined;
  let events: ClaudeEventStream | undefined;
  let format: ClaudeFormatControl | undefined;
  let imageTransport: ClaudeImageTransport | undefined;
  const reportedModelIds = new Set<string>();
  const replies = new ClaudeToolReplies(
    controller.signal,
    input.mode === 'closure-tools' ? input.tools : [],
    (callId, images) => {
      if (!imageTransport) throw new Error('claude-cli-tool-image-transport-unqualified');
      imageTransport.registerToolResult(callId, images);
    },
  );
  let cancellation: Promise<void> | undefined;
  let nativeTerminalCommitted = false;
  const cancel = async (reason: string) => {
    if (reason === 'native-terminal-committed') nativeTerminalCommitted = true;
    if (!cancellation) {
      if (!controller.signal.aborted)
        controller.abort(
          input.signal.aborted ? (input.signal.reason ?? abortError()) : abortError(),
        );
      replies.close();
      stopInput?.();
      cancellation = (async () => {
        if (!query) return;
        let failure: unknown;
        try {
          await bounded(query.interrupt(), 1000, 'claude-cli-interrupt-timeout');
        } catch (error) {
          failure = error;
        }
        const cleanup = await closeClaudeResources([
          {
            code: 'claude-cli-image-cleanup-failed',
            close: async () => {
              await imageTransport?.close();
            },
          },
          { code: 'claude-cli-query-cleanup-failed', close: () => query?.close() },
          { code: 'claude-cli-process-cleanup-failed', close: () => owned.close() },
        ]);
        // A committed native terminal rejects the held MCP reply, which closes the SDK query.
        // Its concurrent interrupt may lose its control receipt; usage remains partial/unknown.
        const terminalClosed =
          nativeTerminalCommitted &&
          controller.signal.aborted &&
          !events?.providerFailure &&
          failure instanceof Error &&
          failure.message === 'Query closed before response received';
        if (failure && !terminalClosed) throw failure;
        if (cleanup.length) throw new Error(cleanup[0]);
      })();
    }
    await cancellation;
  };
  const refresh = async (tools: readonly PiNativeToolSpec[]) => {
    if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
    await assertSource?.(controller.signal);
    if (input.mode === 'text-only' && tools.length)
      throw new Error('claude-cli-text-face-expansion-refused');
    replies.refresh(tools);
    if (!server || !query) {
      if (tools.length) throw new Error('claude-cli-tool-refresh-unavailable');
      return;
    }
    await abortable(server.instance.server.sendToolListChanged(), controller.signal);
    await verifyClaudeMcp(
      query,
      tools.map((tool) => tool.id),
      controller.signal,
    );
    await assertSource?.(controller.signal);
  };
  return {
    cancel,
    refresh,
    run: async () => {
      validateClaudeControls(input);
      const purpose = input.jsonCompletionAllowance;
      if (
        purpose &&
        (purpose.version !== 1 ||
          !['decon-p1b-facts', 'reader-audit-json-repair'].includes(purpose.source) ||
          Object.keys(purpose).some((key) => !['version', 'source'].includes(key)))
      )
        throw new Error('claude-cli-json-purpose-unqualified');
      const markdown = input.markdownOutputAllocation;
      if (
        markdown !== undefined &&
        (!piNativeMarkdownOutputAllocationSchema.safeParse(markdown).success ||
          purpose !== undefined ||
          input.generation?.outputSchema !== undefined ||
          input.mode !== 'text-only' ||
          input.tools.length !== 0)
      )
        throw new Error('claude-cli-markdown-output-purpose-unqualified');
      const structured = input.generation?.outputSchema
        ? claudeStructuredOutput(input.generation.outputSchema)
        : purpose
          ? claudeStructuredOutput(
              purpose.source === 'decon-p1b-facts'
                ? DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA
                : READER_AUDIT_WIRE_JSON_SCHEMA,
            )
          : undefined;
      if (input.signal.aborted) throw input.signal.reason ?? abortError();
      const aborted = () => {
        void cancel('native-abort').catch(() => undefined);
      };
      input.signal.addEventListener('abort', aborted, { once: true });
      let failure: ClaudeCliTurnError | undefined;
      let completion: CliTurnCompletion | undefined;
      try {
        await assertSource?.(controller.signal);
        await abortable(checkClaudePolicy(sdk, profile), controller.signal);
        const options = isolatedClaudeOptions(input.executable, profile, owned);
        options.model = input.modelId;
        options.systemPrompt = {
          type: 'custom',
          snapshot: false,
          prompt: input.system + (structured?.instruction ?? ''),
        };
        if (structured?.schema.type === 'object') {
          format = new ClaudeFormatControl(structured, controller.signal, profile.cwd);
          options.outputFormat = {
            type: 'json_schema',
            schema: structuredClone(structured.schema),
          };
        }
        const suppliedThinking = input.thinking ?? input.generation?.thinking;
        Object.assign(options, claudeThinking(suppliedThinking));
        // Main qualifies/freeze-binds the separate JSON and P5 Markdown purposes.
        // Auto shares the existing cap; neither hint grants a response or effect.
        const autoThinkingCap =
          (structured || purpose || markdown) &&
          (suppliedThinking === undefined || suppliedThinking.level === 'auto')
            ? input.maxOutputTokens
            : undefined;
        if (autoThinkingCap !== undefined) {
          const budgetTokens = Math.floor(autoThinkingCap / 4);
          // Main's P5 auto purpose prioritizes Markdown inside the existing cap.
          // Explicit controls, ordinary/JSON callers and absent caps stay unchanged.
          const p5TextPriority =
            markdown !== undefined && input.generation?.thinking?.level === 'auto';
          options.thinking =
            p5TextPriority || budgetTokens < 1024
              ? { type: 'disabled' }
              : { type: 'enabled', budgetTokens };
        }
        // This bounds one tool transport wait, independently of generation accounting.
        const sdkToolTimeoutMs = 30 * 60_000;
        options.env = {
          ...profile.env,
          MAX_MCP_OUTPUT_TOKENS: '131072',
          MCP_TOOL_TIMEOUT: String(sdkToolTimeoutMs),
          ...(input.maxOutputTokens
            ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(input.maxOutputTokens) }
            : {}),
        };
        options.hooks = {
          PreToolUse: [
            {
              hooks: [
                async (hookInput, id, context) => {
                  await assertSource?.(controller.signal);
                  if (
                    hookInput.hook_event_name === 'PreToolUse' &&
                    hookInput.tool_name === CLAUDE_FORMAT_TOOL &&
                    format
                  )
                    return format.hook(hookInput, id, context);
                  return replies.preToolUse(hookInput, id, context);
                },
              ],
              timeout: Math.ceil(sdkToolTimeoutMs / 1000),
            },
          ],
        };
        options.canUseTool = async () => ({
          behavior: 'deny',
          message: 'Only host-qualified Closure MCP calls are accepted',
        });
        if (input.mode === 'closure-tools') {
          server = sdk.createSdkMcpServer({ name: CLAUDE_MCP_SERVER, version: '1.0.0', tools: [] });
          server.instance.server.setRequestHandler(sdk.ListToolsRequestSchema, async () => ({
            tools: replies.tools().map((tool) => ({
              name: tool.id,
              description: tool.description,
              inputSchema: tool.parametersJson as { type: 'object' },
              annotations: { 'anthropic/maxResultSizeChars': 131072 },
            })),
          }));
          server.instance.server.setRequestHandler(sdk.CallToolRequestSchema, async (request) => {
            const result = await replies.result(request.params.name, request.params.arguments);
            await assertSource?.(controller.signal);
            return result;
          });
          options.mcpServers = { [CLAUDE_MCP_SERVER]: { ...server, timeout: sdkToolTimeoutMs } };
        }
        // One queued input only. Initialization/catalog/tool readiness finish before it is released.
        let releaseInput: (() => void) | undefined;
        const submitted = new Promise<void>((resolve) => {
          releaseInput = resolve;
        });
        const stopped = new Promise<void>((resolve) => {
          stopInput = resolve;
        });
        // Validate/snapshot media before SDK startup so rejected input keeps its
        // exact local cause instead of an asynchronous prompt cleanup abort.
        const images: ClaudeOriginalImage[] = [];
        const originalContent = composeClaudeInput(input.messages, (image, origin) =>
          images.push({ image, origin }),
        );
        if (images.length || (input.mode === 'closure-tools' && profile.imageRequestSource)) {
          if (!callbacks.onInputMediaAccess || !assertSource || !profile.imageRequestSource)
            throw new Error('claude-cli-image-admission-unavailable');
          imageTransport = await imageTransportFactory({
            source: profile.imageRequestSource,
            images,
            input,
            signal: controller.signal,
            assertSource,
            admitMedia: callbacks.onInputMediaAccess,
            toolNames: () => [
              ...replies.tools().map((tool) => CLAUDE_TOOL_PREFIX + tool.id),
              ...(format ? [CLAUDE_FORMAT_TOOL] : []),
            ],
            onFailure: (error) => {
              if (!controller.signal.aborted) controller.abort(error);
            },
          });
          options.env!.ANTHROPIC_BASE_URL = imageTransport.baseURL;
        }
        const content = imageTransport ? imageTransport.input(originalContent) : originalContent;
        async function* prompt(): AsyncGenerator<SDKUserMessage> {
          await abortable(submitted, controller.signal);
          yield {
            type: 'user',
            uuid: randomUUID(),
            parent_tool_use_id: null,
            message: { role: 'user', content },
          };
          await stopped;
        }
        const stream = new ClaudeEventStream(
          {
            ...callbacks,
            onAssistant: async (batch) => {
              if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
              await assertSource?.(controller.signal);
              const replies = await callbacks.onAssistant(batch);
              await assertSource?.(controller.signal);
              return replies;
            },
          },
          input.maxRounds,
          (batch, ready) => {
            replies.bind(batch, ready);
            void ready.catch((error) => {
              controller.abort(stream.providerFailure ? new Error(stream.providerFailure) : error);
              replies.close();
              void closeClaudeResources([
                { code: 'claude-cli-query-cleanup-failed', close: () => query?.close() },
              ]);
            });
          },
          format,
        );
        events = stream;
        query = sdk.query({ prompt: prompt(), options });
        const qualification: { expectedModel?: string } = {};
        const responseModels = new Map<string, string>();
        const observeModel = (
          message: { id?: unknown; model?: unknown; usage?: unknown },
          provisional = false,
        ) => {
          if (typeof message.model === 'string' && message.model) {
            if (
              message.model.length > 256 ||
              [...message.model].some(
                (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
              ) ||
              typeof message.id !== 'string'
            )
              throw new Error('claude-cli-observed-model-invalid');
            const prior = responseModels.get(message.id);
            reportedModelIds.add(message.model);
            if (prior && prior !== message.model) {
              stream.observeMessageUsage(message, provisional);
              throw new Error('claude-cli-observed-model-conflict');
            }
            if (!prior) {
              responseModels.set(message.id, message.model);
              callbacks.onModelIdentity?.(
                { requestedModelId: input.modelId, reportedModelId: message.model },
                'claude-model:' + message.id,
              );
            }
          }
          // An API gateway owns alias resolution; its returned ID is a fact, not a vendor-ID guarantee.
          if (
            qualification.expectedModel &&
            profile.configuration?.configurationSource !== 'api-config' &&
            typeof message.model === 'string' &&
            message.model &&
            message.model !== qualification.expectedModel
          ) {
            stream.observeMessageUsage(message, provisional);
            throw new Error('claude-cli-observed-model-mismatch');
          }
        };
        const drain = (async () => {
          for await (const event of query!) {
            if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
            if (event.type === 'assistant' && !event.error) {
              observeModel(event.message);
              stream.observeMessageUsage(event.message);
              await assertSource?.(controller.signal);
            } else if (event.type === 'stream_event' && event.event.type === 'message_start') {
              observeModel(event.event.message, true);
              stream.observeMessageUsage(event.event.message, true);
              await assertSource?.(controller.signal);
            }
            if (event.type === 'system' && event.subtype === 'init') {
              const visible = new Set(replies.tools().map((tool) => CLAUDE_TOOL_PREFIX + tool.id));
              if (format) visible.add(CLAUDE_FORMAT_TOOL);
              for (const tool of event.tools)
                if (!visible.has(tool) && tool !== 'EndConversation')
                  throw new Error('claude-cli-unexpected-visible-tool');
              if (format && event.tools.filter((tool) => tool === CLAUDE_FORMAT_TOOL).length !== 1)
                throw new Error('claude-cli-format-registration-unqualified');
            }
            let result: ReturnType<ClaudeEventStream['accept']>;
            try {
              result = stream.accept(event);
            } catch (error) {
              if (!controller.signal.aborted) controller.abort(error);
              throw error;
            }
            if (!result) continue;
            // SDK cleanup can reject control/host waiters as soon as its result is queued.
            // Preserve the provider verdict before awaiting those pending host replies.
            if (result.error) {
              const error = new Error(result.error);
              controller.abort(error);
              throw error;
            }
            stream.flushUsage();
            await stream.drain();
            await assertSource?.(controller.signal);
            if (imageTransport?.failure) throw imageTransport.failure;
            // The SDK terminal contains only the last suffix after its synthetic
            // max_tokens continuation. Preserve the exact proven no-tool prefix
            // as well, for plain text and structured callers; never strip prose
            // or drop an earlier response just to make JSON validation succeed.
            const text = result.continuedText ?? result.text;
            structured?.validate(text);
            completion = {
              text,
              usageComplete: stream.usageComplete,
              ...(reportedModelIds.size ? { reportedModelIds: [...reportedModelIds] } : {}),
              ...(stream.usage.snapshot() ? { usage: stream.usage.snapshot() } : {}),
              reference: {
                protocol: 'claude-code-cli',
                threadId: stream.threadId,
                ...(stream.terminalItemId ? { itemId: stream.terminalItemId } : {}),
              },
            };
            stopInput?.();
            return;
          }
          throw new Error('claude-cli-ended-without-result');
        })();
        void drain.catch(() => undefined);
        const initialized = await abortable(
          bounded(query.initializationResult(), 15_000, 'claude-cli-initialize-timeout'),
          controller.signal,
        );
        if (initialized.hooks_applied !== true) throw new Error('claude-cli-hooks-not-applied');
        if (
          profile.configuration?.configurationSource !== 'api-config' &&
          initialized.account.apiProvider !== 'firstParty'
        )
          throw new Error('claude-cli-backend-unqualified');
        const models = await abortable(query.supportedModels(), controller.signal);
        const selected = models.find(
          (model) => model.value === input.modelId || model.resolvedModel === input.modelId,
        );
        if (!selected) throw new Error('claude-cli-selected-model-unavailable');
        // This CLI converts a fixed budget to unbounded adaptive thinking on
        // adaptive models. Disable only this qualified automatic allocation,
        // before releasing input; do not infer capabilities from the model ID.
        if (
          autoThinkingCap !== undefined &&
          options.thinking?.type === 'enabled' &&
          selected.supportsAdaptiveThinking === true
        ) {
          await abortable(query.setMaxThinkingTokens(0), controller.signal);
        }
        const thinking = input.thinking ?? input.generation?.thinking;
        if (
          thinking &&
          ['low', 'medium', 'high', 'max'].includes(thinking.level) &&
          (!selected.supportsEffort ||
            !selected.supportedEffortLevels?.includes(
              thinking.level as 'low' | 'medium' | 'high' | 'max',
            ))
        )
          throw new Error('claude-cli-model-thinking-unsupported');
        // CLI context selectors are retained in options.model; the response reports the base model ID.
        qualification.expectedModel = (selected.resolvedModel ?? selected.value).replace(
          /\[1m\]$/i,
          '',
        );
        imageTransport?.bindModel(qualification.expectedModel);
        if (server)
          await verifyClaudeMcp(
            query,
            replies.tools().map((tool) => tool.id),
            controller.signal,
          );
        await assertSource?.(controller.signal);
        releaseInput?.();
        await abortable(drain, controller.signal);
        if (!completion) throw new Error('claude-cli-completion-missing');
      } catch (error) {
        const first = imageTransport
          ? (imageTransport.failure ??
            (controller.signal.aborted ? (controller.signal.reason ?? error) : error))
          : error instanceof Error && error.message === 'Query closed before response received'
            ? events?.providerFailure
              ? new Error(events.providerFailure)
              : controller.signal.aborted
                ? (controller.signal.reason ?? error)
                : error
            : error;
        if (!controller.signal.aborted) controller.abort(first);
        failure = new ClaudeCliTurnError(
          first,
          events?.usage.snapshot(),
          [...reportedModelIds],
          events?.checkpoint,
        );
      } finally {
        input.signal.removeEventListener('abort', aborted);
        replies.close();
        format?.close();
        stopInput?.();
        const cleanup = await closeClaudeResources([
          {
            code: 'claude-cli-image-cleanup-failed',
            close: async () => {
              await imageTransport?.close();
            },
          },
          { code: 'claude-cli-query-cleanup-failed', close: () => query?.close() },
          {
            code: 'claude-cli-mcp-cleanup-failed',
            close: async () => {
              await server?.instance.close();
            },
          },
          { code: 'claude-cli-process-cleanup-failed', close: () => owned.close() },
        ]);
        if (failure) failure.cleanupFailures = cleanup;
        else if (cleanup.length) {
          failure = new ClaudeCliTurnError(
            new Error(cleanup[0]),
            events?.usage.snapshot(),
            [...reportedModelIds],
            events?.checkpoint,
          );
          failure.cleanupFailures = cleanup;
        }
      }
      if (failure) {
        try {
          events?.flushUsage();
        } catch {
          failure.cleanupFailures = [
            ...failure.cleanupFailures,
            'claude-cli-usage-observation-failed',
          ];
        }
        throw failure;
      }
      return completion!;
    },
  };
}
export async function verifyClaudeMcp(
  query: Pick<Query, 'mcpServerStatus'>,
  names: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  await bounded(
    (async () => {
      for (;;) {
        const status = await abortable(query.mcpServerStatus(), signal);
        if (status.some((server) => server.name !== CLAUDE_MCP_SERVER || server.source !== 'sdk'))
          throw new Error('claude-cli-foreign-mcp');
        const own = status.find((server) => server.name === CLAUDE_MCP_SERVER);
        if (own?.status === 'failed' || own?.status === 'needs-auth' || own?.status === 'disabled')
          throw new Error('claude-cli-mcp-unavailable');
        if (
          own?.status === 'connected' &&
          JSON.stringify((own.tools ?? []).map((tool) => tool.name).sort()) ===
            JSON.stringify([...names].sort())
        )
          return;
        // The MCP connection/list-change acknowledgement is asynchronous.
        await abortable(new Promise<void>((resolve) => setTimeout(resolve, 50)), signal);
      }
    })(),
    5000,
    'claude-cli-mcp-refresh-timeout',
  );
}
export async function discoverClaudeModels(
  sdk: ClaudeSdk,
  executable: string,
  profile: ClaudeProfile,
  owned: OwnedClaudeProcesses,
  signal: AbortSignal,
) {
  await abortable(checkClaudePolicy(sdk, profile), signal);
  let finish: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const noInput: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        await done;
        return { done: true as const, value: undefined };
      },
    }),
  };
  const options = isolatedClaudeOptions(executable, profile, owned);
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
  const query = sdk.query({ prompt: noInput, options });
  const drain = (async () => {
    for await (const _event of query) {
      /* No input was submitted. */
    }
  })();
  void drain.catch(() => undefined);
  let failed = false;
  let failure: unknown;
  let result:
    | {
        models: Awaited<ReturnType<Query['supportedModels']>>;
        account: Awaited<ReturnType<Query['initializationResult']>>['account'];
      }
    | undefined;
  let cleanup: string[] = [];
  try {
    const initialize = await abortable(
      bounded(query.initializationResult(), 15_000, 'claude-cli-initialize-timeout'),
      signal,
    );
    if (initialize.hooks_applied !== true) throw new Error('claude-cli-hooks-not-applied');
    const servers = await abortable(query.mcpServerStatus(), signal);
    if (servers.length) throw new Error('claude-cli-foreign-mcp');
    result = {
      models: await abortable(query.supportedModels(), signal),
      account: initialize.account,
    };
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    finish?.();
    cleanup = await closeClaudeResources([
      { code: 'claude-cli-query-cleanup-failed', close: () => query.close() },
      { code: 'claude-cli-process-cleanup-failed', close: () => owned.close() },
      {
        code: 'claude-cli-discovery-drain-timeout',
        close: () => bounded(drain, 3000, 'claude-cli-discovery-drain-timeout'),
      },
    ]);
  }
  if (failed) throw failure;
  if (cleanup.length) throw new Error(cleanup[0]);
  return result!;
}
