import type { CliAssistantBatch, CliTurnCallbacks } from '@closure/shared-contracts';
import { ProtocolSchemaError } from '../errors';
import { ClaudeInvocationUsage, record } from './usage';

export const CLAUDE_MCP_SERVER = 'closure';
export const CLAUDE_TOOL_PREFIX = 'mcp__closure__';
export const CLAUDE_CALL_TOKEN = '__closure_bridge_call';
export const CLAUDE_FORMAT_TOOL = 'StructuredOutput';
export interface ClaudeFormatCall {
  id: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
  precedingText?: string;
}
/** Invocation-local format control. No native tool execution or authority is exposed. */
export interface ClaudeFormatPort {
  bind(responseId: string, sessionId: string | undefined, call: ClaudeFormatCall): void;
  observeResult(frame: Record<string, unknown>): void;
  assertSuccessor(): void;
  terminal(frame: Record<string, unknown>): string;
}
export function canonicalClaudeTool(name: string): string {
  if (!name.startsWith(CLAUDE_TOOL_PREFIX))
    throw new ProtocolSchemaError('claude-cli-foreign-tool');
  const id = name.slice(CLAUDE_TOOL_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(id))
    throw new ProtocolSchemaError('claude-cli-invalid-tool-name');
  return id;
}
interface Response {
  id: string;
  blocks: Map<number, Record<string, unknown>>;
  json: Map<number, string>;
  streamed: boolean;
  finished: boolean;
  text: string;
  deltaText: string;
  initialText: boolean;
  hasTools: boolean;
  stopReason?: string;
  continuationPrefix?: string;
}
/** The SDK emits one assistant frame per content block. message_stop closes the complete batch. */
export class ClaudeEventStream {
  readonly usage = new ClaudeInvocationUsage();
  private current?: Response;
  private frames = new Map<string, string>();
  private ids = new Set<string>();
  private pending: Promise<unknown>[] = [];
  private awaitingHost = 0;
  private terminalId?: string;
  private text = '';
  private usageSequence = 0;
  private lastUsage?: string;
  private sdkFailure?: string;
  private incomplete = false;
  private completeUsage = false;
  private continuationFrom?: string;
  private plainFormatPrefix?: { id: string; text: string };
  private heartbeatCalls = new Map<string, { name: string; ordinal: number }>();
  threadId?: string;
  constructor(
    private callbacks: CliTurnCallbacks,
    _maxRounds: number,
    private onBatch: (
      batch: CliAssistantBatch,
      replies: ReturnType<CliTurnCallbacks['onAssistant']>,
    ) => void,
    private format?: ClaudeFormatPort,
  ) {}
  get accumulatedText(): string {
    return this.text;
  }
  get terminalItemId(): string | undefined {
    return this.terminalId;
  }
  get usageComplete(): boolean {
    return this.completeUsage;
  }
  get providerFailure(): string | undefined {
    return this.sdkFailure;
  }
  get checkpoint(): {
    visibleResponses: number;
    pendingHostBatches: number;
    responseFinished: boolean;
    stopReason?: string;
  } {
    const stopReason = this.current?.stopReason;
    return {
      visibleResponses: this.ids.size,
      pendingHostBatches: this.awaitingHost,
      responseFinished: this.current?.finished ?? false,
      ...(stopReason === undefined
        ? {}
        : {
            stopReason: [
              'end_turn',
              'stop_sequence',
              'max_tokens',
              'tool_use',
              'pause_turn',
              'refusal',
            ].includes(stopReason)
              ? stopReason
              : 'unknown',
          }),
    };
  }
  /** Retain usage on an identity/protocol rejection before emitting any content or effect. */
  observeMessageUsage(value: unknown, provisional = false): void {
    const message = record(value);
    if (typeof message.id === 'string')
      this.publishUsage(this.usage.observeResponse(message.id, message.usage, provisional));
  }
  async drain(): Promise<void> {
    await Promise.all(this.pending);
  }
  /** Publish received counters on a failed drain; this never certifies completion. */
  flushUsage(): void {
    this.publishUsage(this.usage.snapshot());
  }
  accept(
    value: unknown,
  ): { terminal: true; text: string; continuedText?: string; error?: string } | undefined {
    const frame = record(value);
    if (frame.aborted === true || (frame.type === 'system' && frame.subtype === 'api_retry'))
      this.incomplete = true;
    const heartbeat = frame.type === 'tool_progress' ? this.heartbeat(frame) : undefined;
    if (
      !heartbeat &&
      (frame.parent_tool_use_id ||
        (frame.type === 'system' &&
          ['task_started', 'task_progress', 'task_updated', 'task_notification'].includes(
            String(frame.subtype),
          )))
    )
      throw new ProtocolSchemaError('claude-cli-unexpected-subagent');
    if (typeof frame.session_id === 'string') {
      if (this.threadId && this.threadId !== frame.session_id)
        throw new ProtocolSchemaError('claude-cli-session-changed');
      this.threadId = frame.session_id;
    }
    if (typeof frame.uuid === 'string') {
      const encoded = JSON.stringify(frame);
      const previous = this.frames.get(frame.uuid);
      if (previous) {
        if (previous !== encoded) throw new ProtocolSchemaError('claude-cli-conflicting-event');
        return;
      }
      this.frames.set(frame.uuid, encoded);
    }
    if (heartbeat) {
      if (heartbeat.ordinal <= heartbeat.call.ordinal)
        throw new ProtocolSchemaError('claude-cli-tool-progress-replayed');
      heartbeat.call.ordinal = heartbeat.ordinal;
      return; // Correlated activity only: no output, usage, round or host reply.
    }
    if (frame.type === 'stream_event') this.stream(record(frame.event));
    else if (frame.type === 'assistant') {
      if (Array.isArray(frame.supersedes) && frame.supersedes.length)
        throw new ProtocolSchemaError('claude-cli-response-retraction-unavailable');
      if (typeof frame.error === 'string') {
        const known = [
          'authentication_failed',
          'oauth_org_not_allowed',
          'account_on_hold',
          'verification_required',
          'billing_error',
          'rate_limit',
          'overloaded',
          'invalid_request',
          'model_not_found',
          'server_error',
          'max_output_tokens',
          'cloud_credential_error',
        ];
        this.sdkFailure ??= known.includes(frame.error)
          ? 'claude-cli-' + frame.error.replace(/_/g, '-')
          : 'claude-cli-provider-error';
        this.observeMessageUsage(frame.message);
      } else this.assistant(record(frame.message));
    } else if (frame.type === 'user') {
      this.format?.observeResult(frame);
      const message = record(frame.message);
      this.continuationFrom = undefined;
      if (
        frame.isSynthetic === true &&
        this.current?.finished &&
        this.current.stopReason === 'max_tokens' &&
        !this.current.hasTools &&
        message.role === 'user' &&
        Array.isArray(message.content) &&
        message.content.length > 0 &&
        message.content.every((block) => record(block).type === 'text')
      )
        this.continuationFrom = this.current.id;
    } else if (frame.type === 'result') {
      if (this.terminalId) throw new ProtocolSchemaError('claude-cli-multiple-results');
      const usage = this.usage.observeResult(frame.usage, frame.modelUsage);
      try {
        const error =
          this.sdkFailure ??
          (frame.subtype !== 'success' || frame.is_error === true
            ? `claude-cli-result:${String(frame.subtype)}`
            : undefined);
        if (error) this.sdkFailure ??= error;
        else if (!this.ids.size)
          throw new ProtocolSchemaError('claude-cli-success-without-assistant');
        this.finish();
        this.terminalId = String(frame.uuid ?? 'terminal');
        this.heartbeatCalls.clear();
        this.completeUsage =
          !error && !this.incomplete && this.usage.resultIsComplete(frame.usage, frame.modelUsage);
        let text =
          !error && this.format
            ? this.format.terminal(frame)
            : typeof frame.result === 'string'
              ? frame.result
              : this.text;
        let continuedText: string | undefined;
        if (
          !error &&
          this.current &&
          !this.current.hasTools &&
          ['end_turn', 'stop_sequence'].includes(this.current.stopReason ?? '')
        ) {
          // The pinned SDK terminal can omit nonempty text delivered at block
          // start. Restore only that exact observed delta-only projection.
          if (text === this.current.deltaText) text = this.current.text;
          if (this.current.continuationPrefix !== undefined) {
            const whole = this.current.continuationPrefix + this.current.text;
            if (text === this.current.text) continuedText = whole;
            else if (text !== whole)
              throw new ProtocolSchemaError('claude-cli-terminal-text-unqualified');
          } else if (text !== this.current.text)
            throw new ProtocolSchemaError('claude-cli-terminal-text-unqualified');
        }
        // A result is not a completed host batch. Failed/unfinished work remains
        // immediately observable; only validated no-wait success can defer to run().
        if (error || this.awaitingHost > 0) this.publishUsage(usage);
        return {
          terminal: true,
          text,
          ...(continuedText === undefined ? {} : { continuedText }),
          ...(error ? { error } : {}),
        };
      } catch (error) {
        this.completeUsage = false;
        this.publishUsage(usage);
        throw error;
      }
    }
    return;
  }
  private heartbeat(frame: Record<string, unknown>): {
    call: { name: string; ordinal: number };
    ordinal: number;
  } {
    const reject = (): never => {
      throw new ProtocolSchemaError('claude-cli-tool-progress-unqualified');
    };
    if (
      frame.heartbeat !== true ||
      typeof frame.parent_tool_use_id !== 'string' ||
      typeof frame.tool_use_id !== 'string' ||
      typeof frame.tool_name !== 'string' ||
      typeof frame.session_id !== 'string' ||
      frame.session_id !== this.threadId ||
      typeof frame.uuid !== 'string' ||
      !frame.uuid ||
      typeof frame.elapsed_time_seconds !== 'number' ||
      !Number.isFinite(frame.elapsed_time_seconds) ||
      frame.elapsed_time_seconds < 0 ||
      ['subagent_type', 'subagent_retry', 'repl_call', 'parent_agent_id'].some(
        (key) => frame[key] !== undefined && frame[key] !== null,
      )
    )
      return reject();
    const call = this.heartbeatCalls.get(frame.parent_tool_use_id);
    if (!call || frame.tool_name !== CLAUDE_TOOL_PREFIX + call.name) return reject();
    const prefix = frame.parent_tool_use_id + '-heartbeat-';
    const suffix = frame.tool_use_id.startsWith(prefix)
      ? frame.tool_use_id.slice(prefix.length)
      : '';
    if (!/^(0|[1-9]\d*)$/.test(suffix)) return reject();
    const ordinal = Number(suffix);
    if (!Number.isSafeInteger(ordinal)) return reject();
    return { call, ordinal };
  }
  private start(id: string, streamed: boolean): Response {
    if (this.current?.id === id) return this.current;
    this.finish();
    if (this.awaitingHost) throw new ProtocolSchemaError('claude-cli-successor-before-host-reply');
    this.format?.assertSuccessor();
    if (this.ids.has(id)) throw new ProtocolSchemaError('claude-cli-response-replayed');
    this.ids.add(id);
    this.callbacks.onVisibleRound(id);
    const previous = this.current;
    const continuationPrefix =
      previous &&
      this.continuationFrom === previous.id &&
      previous.stopReason === 'max_tokens' &&
      !previous.hasTools
        ? (previous.continuationPrefix ?? '') + previous.text
        : undefined;
    this.continuationFrom = undefined;
    this.current = {
      id,
      blocks: new Map(),
      json: new Map(),
      streamed,
      finished: false,
      text: '',
      deltaText: '',
      initialText: false,
      hasTools: false,
      ...(continuationPrefix === undefined ? {} : { continuationPrefix }),
    };
    return this.current;
  }
  private assistant(message: Record<string, unknown>): void {
    if (typeof message.id !== 'string' || !Array.isArray(message.content))
      throw new ProtocolSchemaError('claude-cli-assistant-invalid');
    const usage = this.usage.observeResponse(message.id, message.usage, true);
    this.publishUsage(usage);
    const response = this.start(message.id, false);
    if (typeof message.stop_reason === 'string') response.stopReason = message.stop_reason;
    if (response.streamed) return;
    if (response.finished) throw new ProtocolSchemaError('claude-cli-late-content');
    for (const block of message.content) response.blocks.set(response.blocks.size, record(block));
  }
  private stream(event: Record<string, unknown>): void {
    if (event.type === 'message_start') {
      const message = record(event.message);
      if (typeof message.id !== 'string')
        throw new ProtocolSchemaError('claude-cli-stream-id-missing');
      const usage = this.usage.observeResponse(message.id, message.usage, true);
      this.publishUsage(usage);
      this.start(message.id, true);
      return;
    }
    const response = this.current;
    if (!response || response.finished)
      throw new ProtocolSchemaError('claude-cli-stream-order-invalid');
    const index = event.index;
    if (event.type === 'content_block_start') {
      if (!Number.isInteger(index) || response.blocks.has(index as number))
        throw new ProtocolSchemaError('claude-cli-block-order-invalid');
      const block = { ...record(event.content_block) };
      if (block.type === 'text') {
        if (typeof block.text !== 'string')
          throw new ProtocolSchemaError('claude-cli-text-block-invalid');
        if (block.text) {
          response.initialText = true;
          this.text += block.text;
          this.callbacks.onDelta('text', block.text);
        }
      }
      response.blocks.set(index as number, block);
    } else if (event.type === 'content_block_delta') {
      const block = response.blocks.get(index as number);
      const delta = record(event.delta);
      if (!block) throw new ProtocolSchemaError('claude-cli-block-missing');
      if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string')
        response.json.set(
          index as number,
          (response.json.get(index as number) ?? '') + delta.partial_json,
        );
      else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        block.text = String(block.text ?? '') + delta.text;
        response.deltaText += delta.text;
        this.text += delta.text;
        this.callbacks.onDelta('text', delta.text);
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        block.thinking = String(block.thinking ?? '') + delta.thinking;
        this.callbacks.onDelta('reasoning', delta.thinking);
      }
    } else if (event.type === 'message_delta') {
      const delta = record(event.delta);
      if (typeof delta.stop_reason === 'string') response.stopReason = delta.stop_reason;
      const usage = this.usage.observeResponse(response.id, event.usage, false);
      this.publishUsage(usage);
    } else if (event.type === 'message_stop') this.finish();
  }
  private publishUsage(usage: ReturnType<ClaudeInvocationUsage['snapshot']>): void {
    if (!usage) return;
    const encoded = JSON.stringify(usage);
    if (encoded === this.lastUsage) return;
    this.lastUsage = encoded;
    this.callbacks.onUsage(usage, `claude-usage:${++this.usageSequence}`);
  }
  private finish(): void {
    const response = this.current;
    if (!response || response.finished) return;
    response.finished = true;
    // A known failed response cannot commit its unfinished/truncated tool blocks.
    if (this.sdkFailure) return;
    const calls: CliAssistantBatch['toolCalls'][number][] = [];
    const formats: ClaudeFormatCall[] = [];
    let text = '';
    let reasoning = '';
    for (const [index, block] of [...response.blocks].sort(([a], [b]) => a - b)) {
      if (block.type === 'text') text += String(block.text ?? '');
      else if (block.type === 'thinking') reasoning += String(block.thinking ?? '');
      else if (block.type === 'tool_use') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string')
          throw new ProtocolSchemaError('claude-cli-tool-call-invalid');
        let args = block.input;
        const json = response.json.get(index);
        if (json !== undefined) {
          try {
            args = JSON.parse(json);
          } catch {
            throw new ProtocolSchemaError('claude-cli-tool-json-invalid');
          }
        }
        if (!args || typeof args !== 'object' || Array.isArray(args) || CLAUDE_CALL_TOKEN in args)
          throw new ProtocolSchemaError('claude-cli-tool-arguments-invalid');
        if (block.name === CLAUDE_FORMAT_TOOL) {
          if (!this.format) throw new ProtocolSchemaError('claude-cli-format-unqualified');
          formats.push({
            id: block.id,
            arguments: args as Record<string, unknown>,
            ...(json === undefined ? {} : { rawArguments: json }),
          });
        } else {
          if (this.format && block.name.endsWith('__' + CLAUDE_FORMAT_TOOL))
            throw new ProtocolSchemaError('claude-cli-format-name-unqualified');
          calls.push({
            id: block.id,
            name: canonicalClaudeTool(block.name),
            arguments: args as Record<string, unknown>,
          });
        }
      }
    }
    if (!response.streamed) {
      response.deltaText = text;
      this.text += text;
      if (text) this.callbacks.onDelta('text', text);
      if (reasoning) this.callbacks.onDelta('reasoning', reasoning);
    }
    response.text = text;
    response.hasTools = calls.length > 0 || formats.length > 0;
    if (
      response.stopReason === 'max_tokens' &&
      !response.hasTools &&
      (response.initialText ||
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text))
    ) {
      // The pinned CLI's queued continuation omits initial text and sanitizes
      // isolated surrogates. No public SDK control can repair that history.
      throw new ProtocolSchemaError('claude-cli-continuation-history-unqualified');
    }
    if (formats.length) {
      const prefix = this.plainFormatPrefix;
      if (
        formats.length !== 1 ||
        calls.length ||
        text ||
        response.continuationPrefix ||
        (this.text &&
          (!prefix ||
            prefix.id === response.id ||
            this.ids.size !== 2 ||
            this.text !== prefix.text))
      )
        throw new ProtocolSchemaError('claude-cli-format-mixed-output');
      this.format!.bind(response.id, this.threadId, {
        ...formats[0],
        ...(this.text ? { precedingText: prefix!.text } : {}),
      });
      return;
    }
    if (
      this.format &&
      this.ids.size === 1 &&
      !response.hasTools &&
      !response.continuationPrefix &&
      text &&
      ['end_turn', 'stop_sequence'].includes(response.stopReason ?? '')
    ) {
      // The pinned CLI also omits initial-block text in its format follow-up's
      // assistant history. Do not qualify a completion using altered context.
      if (response.initialText)
        throw new ProtocolSchemaError('claude-cli-continuation-history-unqualified');
      this.plainFormatPrefix = { id: response.id, text };
    }
    if (!calls.length) return;
    if (new Set(calls.map((call) => call.id)).size !== calls.length)
      throw new ProtocolSchemaError('claude-cli-tool-id-duplicate');
    if (calls.some((call) => this.heartbeatCalls.has(call.id)))
      throw new ProtocolSchemaError('claude-cli-tool-id-replayed');
    for (const call of calls) this.heartbeatCalls.set(call.id, { name: call.name, ordinal: -1 });
    const batch: CliAssistantBatch = {
      id: response.id,
      text,
      ...(reasoning ? { reasoning } : {}),
      toolCalls: calls,
      boundary: 'assistant-round',
      reference: { protocol: 'claude-code-cli', threadId: this.threadId, itemId: response.id },
    };
    let registered = false;
    const replies = Promise.resolve().then(() => {
      if (!registered) throw new ProtocolSchemaError('claude-cli-batch-unregistered');
      return this.callbacks.onAssistant(batch);
    });
    // Attach rejection observation before the SDK's concurrently dispatched hook awaits it.
    this.pending.push(replies);
    void replies.catch(() => undefined);
    this.awaitingHost++;
    void replies.then(
      () => {
        this.awaitingHost--;
      },
      () => {
        this.awaitingHost--;
      },
    );
    this.onBatch(batch, replies);
    registered = true;
  }
}
