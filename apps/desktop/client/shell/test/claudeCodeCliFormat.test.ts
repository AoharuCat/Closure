import { beforeAll, describe, expect, it, vi } from 'vitest';
import { lstat, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createClaudeTurn,
  isolatedClaudeOptions,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { abortable, bounded } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import { setup } from './claudeCodeCliQualificationFixture';
import type { FixtureResponse } from './claudeCodeCliQualificationFixture';
import { ClaudeFormatControl } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/formatControl';
import { claudeStructuredOutput } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/structuredOutput';
import { READER_AUDIT_WIRE_JSON_SCHEMA, type ThinkingControl } from '@closure/shared-contracts';

const suite = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1' ? describe : describe.skip;
const schema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};
const value = { answer: 'Owned brass key: 中文😀' };
const response = (
  input: Record<string, unknown>,
  id = 'owned-format-call',
  name = 'StructuredOutput',
): FixtureResponse => ({ text: '', stopReason: 'tool_use', calls: [{ id, name, input }] });
function formatUnit() {
  const controller = new AbortController();
  const validator = claudeStructuredOutput(schema);
  const control = new ClaudeFormatControl(validator, controller.signal, 'owned-cwd');
  const input = {
    hook_event_name: 'PreToolUse' as const,
    session_id: 'owned-session',
    transcript_path: 'owned-transcript',
    cwd: 'owned-cwd',
    tool_name: 'StructuredOutput',
    tool_use_id: 'call',
    tool_input: value,
  };
  const local = {
    type: 'user',
    uuid: 'local-result',
    session_id: 'owned-session',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call',
          content: 'Structured output provided successfully',
        },
      ],
    },
    tool_use_result: 'Structured output provided successfully',
  };
  const terminal = {
    session_id: 'owned-session',
    stop_reason: 'tool_use',
    result: JSON.stringify(value),
    structured_output: value,
  };
  const hook = (patch: object = {}) =>
    control.hook({ ...input, ...patch }, 'call', { signal: new AbortController().signal });
  return { controller, control, validator, input, local, terminal, hook };
}
describe('invocation-local zero-effect format binding', () => {
  it.each([
    undefined,
    '{"answer":"discarded","answer":"Owned brass key: 中文😀"}',
    '{"answer":9007199254740993}',
    '{"answer":0.100000000000000005}',
    '{"answer":1e0}',
  ])(
    'requires independent lossless raw control proof without any preceding visible text: %s',
    (raw) => {
      const f = formatUnit(),
        validation = vi.spyOn(f.validator, 'validateValue');
      const args = raw === undefined ? value : (JSON.parse(raw) as Record<string, unknown>);
      expect(() =>
        f.control.bind('response', 'owned-session', {
          id: 'call',
          arguments: args,
          rawArguments: raw,
        }),
      ).toThrow(
        'claude-cli-format-text-mismatch:' +
          (raw === undefined ? 'missing-raw' : 'raw-control-notcanonical'),
      );
      expect(validation).not.toHaveBeenCalled();
      expect(() => f.control.terminal(f.terminal)).toThrow('format-terminal-unqualified');
    },
  );
  it('binds lossless text before validation and preserves it through the exact terminal', async () => {
    const f = formatUnit(),
      text = JSON.stringify(value, null, 2);
    f.control.bind('response-2', 'owned-session', {
      id: 'call',
      arguments: value,
      rawArguments: JSON.stringify(value),
      precedingText: text,
    });
    await f.hook();
    f.control.observeResult(f.local);
    expect(f.control.terminal(f.terminal)).toBe(text);
    expect(() =>
      f.control.terminal({
        ...f.terminal,
        structured_output: { ...value, unknown: 'must not disappear' },
      }),
    ).toThrow('format-terminal-mismatch');
    expect(() =>
      f.control.terminal({
        ...f.terminal,
        result: '{"answer":"wrong","answer":' + JSON.stringify(value.answer) + '}',
      }),
    ).toThrow('format-terminal-mismatch');
  });
  it.each([
    { raw: undefined, reason: 'missing-raw' },
    {
      raw: '{"answer":"first","answer":"Owned brass key: 中文😀"}',
      reason: 'raw-control-notcanonical',
    },
    { raw: '{"answer":"different"}', reason: 'complete-value-different' },
    {
      raw: JSON.stringify(value),
      preceding: '{"answer":"first","answer":"Owned brass key: 中文😀"}',
      reason: 'preceding-notcanonical',
    },
    { raw: JSON.stringify(value).replace('中', '\\u4e2d'), reason: 'raw-control-notcanonical' },
  ])(
    'reports only the stable redacted $reason before schema validation',
    ({ raw, preceding, reason }) => {
      const f = formatUnit();
      const validation = vi.spyOn(f.validator, 'validateValue');
      let failure: unknown;
      try {
        f.control.bind('response-2', 'owned-session', {
          id: 'call',
          arguments: value,
          rawArguments: raw,
          precedingText: preceding ?? JSON.stringify(value),
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ message: 'claude-cli-format-text-mismatch:' + reason });
      expect(validation).not.toHaveBeenCalled();
      expect((failure as Error).message).not.toContain(value.answer);
    },
  );
  it('binds reordered complete values across hook and terminal while returning the original text', async () => {
    const original = { answer: 'Same complete object', nested: { x: 0.125, label: 'exact' } };
    const args = { nested: { label: 'exact', x: 0.125 }, answer: original.answer };
    const exactSchema = {
      type: 'object',
      properties: {
        answer: { type: 'string' },
        nested: {
          type: 'object',
          properties: { x: { type: 'number' }, label: { type: 'string' } },
          required: ['x', 'label'],
          additionalProperties: false,
        },
      },
      required: ['answer', 'nested'],
      additionalProperties: false,
    };
    const f = formatUnit(),
      text = JSON.stringify(original, null, 2);
    const control = new ClaudeFormatControl(
      claudeStructuredOutput(exactSchema),
      f.controller.signal,
      'owned-cwd',
    );
    control.bind('response-2', 'owned-session', {
      id: 'call',
      arguments: args,
      rawArguments: JSON.stringify(args),
      precedingText: text,
    });
    expect(
      await control.hook({ ...f.input, tool_input: args }, 'call', {
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    control.observeResult(f.local);
    expect(
      control.terminal({
        ...f.terminal,
        result: JSON.stringify(original),
        structured_output: args,
      }),
    ).toBe(text);
    expect(() =>
      control.terminal({
        ...f.terminal,
        result: JSON.stringify({ ...original, extra: true }),
        structured_output: args,
      }),
    ).toThrow('format-terminal-mismatch');
    expect(() =>
      control.terminal({
        ...f.terminal,
        result: JSON.stringify(original),
        structured_output: { ...args, answer: 'changed' },
      }),
    ).toThrow('format-terminal-mismatch');
  });
  it('waits for the complete original control, then requires hook, local result and exact terminal', async () => {
    const f = formatUnit();
    const waiting = f.hook();
    expect(() => f.control.terminal(f.terminal)).toThrow('format-terminal-unqualified');
    f.control.bind('response', 'owned-session', {
      id: 'call',
      arguments: value,
      rawArguments: JSON.stringify(value),
    });
    expect(await waiting).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(await f.hook()).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(() => f.control.assertSuccessor()).toThrow('format-successor-unqualified');
    f.control.observeResult(f.local);
    expect(f.control.terminal(f.terminal)).toBe(JSON.stringify(value));
    expect(() => f.control.observeResult({ ...f.local, uuid: 'replayed-new-event' })).toThrow(
      'format-result-replayed',
    );
    expect(() =>
      f.control.bind('other', 'owned-session', { id: 'call', arguments: value }),
    ).toThrow('format-binding-invalid');
  });
  it.each([
    { session_id: 'foreign' },
    { cwd: 'foreign' },
    { tool_use_id: 'foreign' },
    { tool_input: { answer: 'changed' } },
    { tool_input: { ...value, __closure_bridge_call: 'forged' } },
  ])('denies a forged hook binding %j', async (patch) => {
    const f = formatUnit();
    f.control.bind('response', 'owned-session', {
      id: 'call',
      arguments: value,
      rawArguments: JSON.stringify(value),
    });
    expect(await f.hook(patch)).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    expect(() => f.control.observeResult(f.local)).toThrow('format-result-unqualified');
  });
  it('rejects wrong terminal/session/local result and cancellation before releasing a format hook', async () => {
    const f = formatUnit();
    f.control.bind('response', 'owned-session', {
      id: 'call',
      arguments: value,
      rawArguments: JSON.stringify(value),
    });
    await f.hook();
    expect(() => f.control.observeResult({ ...f.local, session_id: 'foreign' })).toThrow(
      'format-result-unqualified',
    );
    f.control.observeResult(f.local);
    expect(() => f.control.terminal({ ...f.terminal, session_id: 'foreign' })).toThrow(
      'format-terminal-unqualified',
    );
    expect(() =>
      f.control.terminal({ ...f.terminal, result: JSON.stringify({ answer: 'changed' }) }),
    ).toThrow('format-terminal-mismatch');
    const cancelled = formatUnit();
    const waiting = cancelled.hook();
    cancelled.controller.abort(new Error('owned-format-cancelled'));
    await expect(waiting).rejects.toThrow('owned-format-cancelled');
    expect(() =>
      cancelled.control.bind('response', 'owned-session', { id: 'call', arguments: value }),
    ).toThrow('owned-format-cancelled');
  });
});
suite('installed SDK official JSON format qualification', () => {
  let evidenceDirectory: string;
  beforeAll(async () => {
    const requested = process.env.CLOSURE_CLAUDE_LOOPBACK_EVIDENCE_DIR;
    if (!requested || !isAbsolute(requested))
      throw new Error('owned-format-evidence-directory-required');
    const acceptanceRoot = fileURLToPath(
      new URL('../../../../../.trellis/tasks/10-11-cli-bridge-acceptance/', import.meta.url),
    );
    const target = resolve(requested),
      within = relative(acceptanceRoot, target);
    if (!within || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within))
      throw new Error('owned-format-evidence-directory-outside-task');
    for (let current = target; ; current = dirname(current)) {
      const stat = await lstat(current);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        relative(current, await realpath(current)) !== ''
      )
        throw new Error('owned-format-evidence-directory-link');
      if (dirname(current) === current) break;
    }
    if ((await readdir(target)).length !== 0)
      throw new Error('owned-format-evidence-directory-not-empty');
    evidenceDirectory = target;
  });
  const writeEvidence = (name: string, record: object) =>
    writeFile(join(evidenceDirectory, name), JSON.stringify(record, null, 2), { flag: 'wx' });
  it.each([false, true])(
    'records the exact official format control and terminal without Closure effects, repair=%s',
    async (repair) => {
      const finalResponse = {
        text: '',
        stopReason: 'tool_use' as const,
        calls: [{ id: 'owned-format-call', name: 'StructuredOutput', input: value }],
      };
      const f = await setup(
        'text',
        undefined,
        repair
          ? [
              {
                text: '',
                stopReason: 'tool_use',
                calls: [
                  { id: 'owned-format-invalid', name: 'StructuredOutput', input: { answer: 42 } },
                ],
              },
              finalResponse,
            ]
          : [finalResponse],
      );
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error('owned-format-timeout')), 25_000);
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      let stop!: () => void;
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const hooks: object[] = [];
      const frames: object[] = [];
      async function* prompt() {
        await ready;
        yield {
          type: 'user' as const,
          parent_tool_use_id: null,
          message: {
            role: 'user' as const,
            content: 'Return the owned response using the supplied exact JSON schema.',
          },
        };
        await stopped;
      }
      const query = f.sdk.query({
        prompt: prompt(),
        options: {
          ...isolatedClaudeOptions(f.executable, f.profile, f.owned),
          model: 'haiku',
          maxTurns: 2,
          thinking: { type: 'disabled' },
          outputFormat: { type: 'json_schema', schema },
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  async (input, toolUseId) => {
                    hooks.push(input);
                    return {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision:
                          input.hook_event_name === 'PreToolUse' &&
                          input.tool_name === 'StructuredOutput' &&
                          ['owned-format-call', 'owned-format-invalid'].includes(toolUseId ?? '')
                            ? 'allow'
                            : 'deny',
                      },
                    };
                  },
                ],
              },
            ],
          },
        },
      });
      const run = (async () => {
        for await (const event of query) {
          frames.push(event);
          if (event.type === 'result') {
            stop();
            return event;
          }
        }
        throw new Error('owned-format-ended-without-result');
      })();
      void run.catch(() => undefined);
      try {
        await abortable(
          bounded(query.initializationResult(), 15_000, 'owned-format-init-timeout'),
          controller.signal,
        );
        release();
        const result = await abortable(run, controller.signal);
        await writeEvidence(`official-format-probe-${repair}.json`, {
          schema,
          requests: f.fixture.requests,
          hooks,
          frames,
          result,
        });
        expect(result.subtype).toBe('success');
        expect('structured_output' in result && result.structured_output).toEqual(value);
        expect(f.fixture.requests).toHaveLength(repair ? 2 : 1);
      } finally {
        clearTimeout(timeout);
        release();
        stop();
        query.close();
        await f.owned.close();
      }
    },
    40_000,
  );
  it.each([false, true])(
    'production carrier completes exact schema without effects and counts SDK repair=%s',
    async (repair) => {
      const f = await setup(
        'text',
        undefined,
        repair ? [response({ answer: 42 }, 'invalid'), response(value)] : [response(value)],
      );
      const rounds: string[] = [];
      const effects = vi.fn(async () => []);
      const result = await createClaudeTurn(
        f.sdk,
        {
          ...f.input,
          maxRounds: 2,
          budget: { ...f.input.budget, maxVisibleRounds: 2 },
          generation: { outputSchema: schema },
        },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: (id) => {
            rounds.push(id);
          },
          onAssistant: effects,
        },
        f.profile,
        f.owned,
      ).run();
      expect(JSON.parse(result.text)).toEqual(value);
      expect(result.usageComplete).toBe(true);
      expect(effects).not.toHaveBeenCalled();
      expect(f.fixture.requests).toHaveLength(repair ? 2 : 1);
      expect(rounds).toHaveLength(repair ? 2 : 1);
      for (const request of f.fixture.requests)
        expect(
          request.tools?.find((tool) => tool.name === 'StructuredOutput')?.input_schema,
        ).toEqual(schema);
    },
    40_000,
  );
  it('the qualified reader-audit purpose uses its declared review wire shape; business validation stays independent', async () => {
    const review = { verdict: 'pass', summary: 'Owned clean review.', dimensions: [], reasons: [] };
    const f = await setup('text', undefined, [response(review)]);
    const effects = vi.fn(async () => []);
    const result = await createClaudeTurn(
      f.sdk,
      {
        ...f.input,
        maxRounds: 2,
        budget: { ...f.input.budget, maxVisibleRounds: 2 },
        jsonCompletionAllowance: { version: 1, source: 'reader-audit-json-repair' },
      },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: effects,
      },
      f.profile,
      f.owned,
    ).run();
    expect(JSON.parse(result.text)).toEqual(review);
    expect(effects).not.toHaveBeenCalled();
    expect(
      f.fixture.requests[0].tools?.find((tool) => tool.name === 'StructuredOutput')?.input_schema,
    ).toEqual(READER_AUDIT_WIRE_JSON_SCHEMA);
  }, 40_000);
  it('preserves the supplied composed/ref/nested schema exactly through the real SDK', async () => {
    const exactSchema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      definitions: {
        item: {
          type: 'object',
          properties: {
            kind: { enum: ['owned'] },
            alternatives: {
              type: 'array',
              items: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
            },
          },
          required: ['kind', 'alternatives'],
          additionalProperties: false,
        },
      },
      properties: {
        choice: {
          oneOf: [
            { type: 'string', enum: ['watch'] },
            { type: 'integer', minimum: 1 },
          ],
        },
        items: { type: 'array', items: { $ref: '#/definitions/item' } },
      },
      required: ['choice', 'items'],
      additionalProperties: false,
    };
    const exactValue = { choice: 'watch', items: [{ kind: 'owned', alternatives: ['中文😀', 3] }] };
    const f = await setup('text', undefined, [response(exactValue)]);
    const result = await createClaudeTurn(
      f.sdk,
      { ...f.input, generation: { outputSchema: exactSchema } },
      {
        onDelta: () => undefined,
        onUsage: () => undefined,
        onVisibleRound: () => undefined,
        onAssistant: async () => {
          throw new Error('format-must-not-be-native-effect');
        },
      },
      f.profile,
      f.owned,
    ).run();
    expect(JSON.parse(result.text)).toEqual(exactValue);
    expect(f.fixture.requests[0].tools?.[0].input_schema).toEqual(exactSchema);
  }, 40_000);
  it.each([
    { name: 'off', thinking: { level: 'off' }, modelId: 'haiku' },
    { name: 'custom', thinking: { level: 'custom', custom: '1024' }, modelId: 'haiku' },
    { name: 'high', thinking: { level: 'high' }, modelId: 'sonnet' },
  ] satisfies { name: string; thinking: ThinkingControl; modelId: string }[])(
    'official format retains explicit $name thinking and the per-request cap',
    async (test) => {
      const f = await setup('text', undefined, [response(value)]);
      const result = await createClaudeTurn(
        f.sdk,
        {
          ...f.input,
          thinking: test.thinking,
          modelId: test.modelId,
          maxOutputTokens: 8192,
          generation: { outputSchema: schema },
        },
        {
          onDelta: () => undefined,
          onUsage: () => undefined,
          onVisibleRound: () => undefined,
          onAssistant: async () => [],
        },
        f.profile,
        f.owned,
      ).run();
      expect(JSON.parse(result.text)).toEqual(value);
      const request = f.fixture.requests[0];
      expect(request.max_tokens).toBe(8192);
      if (test.name === 'off') expect(request.thinking).toEqual({ type: 'disabled' });
      if (test.name === 'custom')
        expect(request.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
      if (test.name === 'high') {
        expect(request.thinking).toEqual({ type: 'adaptive' });
        expect(request.output_config?.effort).toBe('high');
      }
    },
    40_000,
  );
  it.each([
    'no-proof',
    'transport-json',
    'private-name',
    'closure-name',
    'effect-mixed',
    'text-mixed',
    'third-response',
    'terminal-mismatch',
  ] as const)(
    'preserves actual SDK %s protocol verdict with reported usage and zero Closure effects',
    async (failure) => {
      const plan = failure.startsWith('third-')
        ? [
            response({ answer: 1 }, 'invalid-1'),
            response({ answer: 2 }, 'invalid-2'),
            response(value),
          ]
        : [response(value)];
      if (failure === 'private-name')
        plan[0].calls = [
          { id: 'fake-private', name: 'mcp__private__StructuredOutput', input: value },
        ];
      if (failure === 'closure-name')
        plan[0].calls = [
          { id: 'fake-closure', name: 'mcp__closure__StructuredOutput', input: value },
        ];
      if (failure === 'effect-mixed')
        plan[0].calls = [
          ...plan[0].calls!,
          { id: 'effect', name: 'mcp__closure__read_fixture', input: {} },
        ];
      if (failure === 'text-mixed')
        plan[0].text = 'Visible prose must remain, never silently stripped.';
      const f = await setup('text', undefined, plan);
      const effects = vi.fn(async () => []);
      const visible: string[] = [];
      const delta: string[] = [];
      const sdk = !['terminal-mismatch', 'third-response'].includes(failure)
        ? f.sdk
        : {
            ...f.sdk,
            query: (args: Parameters<typeof f.sdk.query>[0]) => {
              const query = f.sdk.query(args);
              return new Proxy(query, {
                get(target, key) {
                  if (key === Symbol.asyncIterator)
                    return async function* () {
                      for await (const event of target)
                        yield failure === 'terminal-mismatch' &&
                        event.type === 'result' &&
                        event.subtype === 'success'
                          ? { ...event, structured_output: { answer: 'different' } }
                          : event;
                    };
                  const member = Reflect.get(target, key);
                  return typeof member === 'function' ? member.bind(target) : member;
                },
              });
            },
          };
      const running = createClaudeTurn(
        sdk,
        {
          ...f.input,
          maxRounds: 2,
          budget: { ...f.input.budget, maxVisibleRounds: 2 },
          ...(failure === 'no-proof'
            ? {}
            : failure === 'transport-json'
              ? { generation: { responseMode: 'json' as const } }
              : { generation: { outputSchema: schema } }),
        },
        {
          onDelta: (field, text) => {
            if (field === 'text') delta.push(text);
          },
          onUsage: () => undefined,
          onVisibleRound: (id) => {
            visible.push(id);
          },
          onAssistant: effects,
        },
        f.profile,
        f.owned,
      ).run();
      const expected =
        failure === 'terminal-mismatch'
          ? 'format-terminal-mismatch'
          : failure === 'no-proof' || failure === 'transport-json'
            ? 'format-unqualified'
            : failure === 'private-name' || failure === 'closure-name'
              ? 'format-name-unqualified'
              : 'format-mixed-output';
      if (failure === 'third-response') expect(JSON.parse((await running).text)).toEqual(value);
      else
        await expect(running).rejects.toMatchObject({
          message: expect.stringContaining(expected),
          usageComplete: false,
          usage: { promptTokens: expect.any(Number) },
        });
      expect(effects).not.toHaveBeenCalled();
      if (failure === 'third-response') expect(f.fixture.requests).toHaveLength(3);
      else {
        expect(f.fixture.requests.length).toBeGreaterThanOrEqual(1);
        expect(f.fixture.requests.length).toBeLessThanOrEqual(2);
      }
      expect(visible).toHaveLength(failure === 'third-response' ? 3 : 1);
      if (failure === 'text-mixed') expect(delta.join('')).toBe(plan[0].text);
      await writeEvidence(`format-negative-${failure}.json`, {
        failure,
        requestCount: f.fixture.requests.length,
        visibleResponseIds: visible,
        effects: effects.mock.calls.length,
        incompleteUsageRemainsUnknown: failure !== 'third-response',
        expectedError: failure === 'third-response' ? null : expected,
      });
    },
    40_000,
  );
});
