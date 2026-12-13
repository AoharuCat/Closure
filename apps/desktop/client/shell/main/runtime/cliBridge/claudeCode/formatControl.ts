import type { HookCallback } from '@closure/claude-cli-sdk';
import {
  CLAUDE_CALL_TOKEN,
  CLAUDE_FORMAT_TOOL,
  type ClaudeFormatCall,
  type ClaudeFormatPort,
} from '@closure/model-protocols/claudeCodeCli/protocol';
import {
  claudeJsonObjectIdentityFailure,
  isLosslessClaudeJsonObject,
} from '@closure/model-protocols/claudeCodeCli/jsonIdentity';
import { abortable } from './process';
import { claudeStructuredOutput } from './structuredOutput';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
interface FormatCall {
  id: string;
  responseId: string;
  session: string;
  args: Record<string, unknown>;
  precedingText?: string;
  valid: boolean;
  hooked: boolean;
  result?: 'success' | 'error';
}
/** The pinned SDK builtin formats data locally. It never enters the native effect callback. */
export class ClaudeFormatControl implements ClaudeFormatPort {
  private current?: FormatCall;
  private ids = new Set<string>();
  private waiters = new Map<
    string,
    { resolve(call: FormatCall): void; reject(error: unknown): void }
  >();
  constructor(
    private validator: ReturnType<typeof claudeStructuredOutput>,
    private signal: AbortSignal,
    private cwd: string,
  ) {}
  bind(responseId: string, sessionId: string | undefined, call: ClaudeFormatCall): void {
    if (this.signal.aborted) throw this.signal.reason;
    if (
      !responseId ||
      !sessionId ||
      !call.id ||
      this.ids.has(call.id) ||
      CLAUDE_CALL_TOKEN in call.arguments
    )
      throw new Error('claude-cli-format-binding-invalid');
    this.assertSuccessor();
    // Compare the original wire values before any schema validation. A complete
    // earlier visible object may only be formatted without changing its complete
    // value. Every raw object proves its own lexical integrity before comparison.
    if (call.rawArguments === undefined)
      throw new Error('claude-cli-format-text-mismatch:missing-raw');
    const raw = claudeJsonObjectIdentityFailure(call.rawArguments, call.arguments);
    if (raw)
      throw new Error(
        'claude-cli-format-text-mismatch:' +
          (raw === 'notcanonical' ? 'raw-control-notcanonical' : 'complete-value-different'),
      );
    if (call.precedingText !== undefined) {
      const preceding = claudeJsonObjectIdentityFailure(call.precedingText, call.arguments);
      const reason =
        preceding === 'notcanonical'
          ? 'preceding-notcanonical'
          : preceding
            ? 'complete-value-different'
            : undefined;
      if (reason) throw new Error('claude-cli-format-text-mismatch:' + reason);
    }
    let valid = true;
    try {
      this.validator.validateValue(call.arguments);
    } catch {
      valid = false;
    }
    this.ids.add(call.id);
    const bound: FormatCall = {
      id: call.id,
      responseId,
      session: sessionId,
      args: structuredClone(call.arguments),
      valid,
      hooked: false,
      ...(call.precedingText === undefined ? {} : { precedingText: call.precedingText }),
    };
    this.current = bound;
    this.waiters.get(call.id)?.resolve(bound);
    this.waiters.delete(call.id);
  }
  hook: HookCallback = async (input, toolUseId, { signal }) => {
    if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== CLAUDE_FORMAT_TOOL)
      throw new Error('claude-cli-format-hook-invalid');
    const deny = () => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse' as const,
        permissionDecision: 'deny' as const,
        permissionDecisionReason: 'Unqualified invocation-local format control',
      },
    });
    if (
      this.signal.aborted ||
      signal.aborted ||
      !toolUseId ||
      input.tool_use_id !== toolUseId ||
      input.cwd !== this.cwd ||
      !input.tool_input ||
      typeof input.tool_input !== 'object' ||
      Array.isArray(input.tool_input) ||
      CLAUDE_CALL_TOKEN in input.tool_input
    )
      return deny();
    const found = this.current?.id === toolUseId ? this.current : undefined;
    if (found?.hooked || this.waiters.has(toolUseId)) return deny();
    const waiting = found
      ? Promise.resolve(found)
      : new Promise<FormatCall>((resolve, reject) => {
          this.waiters.set(toolUseId, { resolve, reject });
        });
    try {
      const bound = await abortable(abortable(waiting, this.signal), signal);
      if (
        this.signal.aborted ||
        signal.aborted ||
        bound.hooked ||
        input.session_id !== bound.session ||
        canonical(input.tool_input) !== canonical(bound.args)
      )
        return deny();
      bound.hooked = true;
      // Invalid schema values may only get a local denial; its correlated error
      // may trigger a counted SDK repair, never a native tool effect or result.
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: bound.valid ? 'allow' : 'deny',
        },
      };
    } finally {
      this.waiters.delete(toolUseId);
    }
  };
  observeResult(frame: Record<string, unknown>): void {
    const call = this.current;
    if (!call) return;
    const message = frame.message as { role?: unknown; content?: unknown } | undefined;
    const blocks = message?.content;
    if (
      message?.role !== 'user' ||
      !Array.isArray(blocks) ||
      !blocks.some((block) => block?.tool_use_id === call.id)
    )
      return;
    if (call.result) throw new Error('claude-cli-format-result-replayed');
    if (
      frame.session_id !== call.session ||
      frame.parent_tool_use_id ||
      blocks.length !== 1 ||
      blocks[0].type !== 'tool_result' ||
      blocks[0].tool_use_id !== call.id
    )
      throw new Error('claude-cli-format-result-unqualified');
    const block = blocks[0];
    if (block.is_error === true) {
      call.result = 'error';
      return;
    }
    if (
      !call.valid ||
      !call.hooked ||
      (block.is_error && block.is_error !== false) ||
      block.content !== 'Structured output provided successfully' ||
      frame.tool_use_result !== block.content
    )
      throw new Error('claude-cli-format-result-unqualified');
    call.result = 'success';
  }
  assertSuccessor(): void {
    if (this.current && this.current.result !== 'error')
      throw new Error('claude-cli-format-successor-unqualified');
  }
  terminal(frame: Record<string, unknown>): string {
    const call = this.current;
    if (
      !call ||
      this.signal.aborted ||
      call.result !== 'success' ||
      !call.valid ||
      !call.hooked ||
      frame.session_id !== call.session ||
      frame.stop_reason !== 'tool_use' ||
      typeof frame.result !== 'string'
    )
      throw new Error('claude-cli-format-terminal-unqualified');
    if (
      call.precedingText !== undefined &&
      (!isLosslessClaudeJsonObject(frame.result, call.args) ||
        !isLosslessClaudeJsonObject(call.precedingText, frame.structured_output))
    )
      throw new Error('claude-cli-format-terminal-mismatch');
    this.validator.validate(frame.result);
    this.validator.validateValue(frame.structured_output);
    if (
      canonical(JSON.parse(frame.result)) !== canonical(call.args) ||
      canonical(frame.structured_output) !== canonical(call.args)
    )
      throw new Error('claude-cli-format-terminal-mismatch');
    return call.precedingText ?? frame.result;
  }
  close(): void {
    for (const waiter of this.waiters.values())
      waiter.reject(this.signal.reason ?? new Error('claude-cli-format-closed'));
    this.waiters.clear();
  }
}
