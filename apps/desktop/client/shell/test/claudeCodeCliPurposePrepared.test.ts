import { describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import {
  DECON_ENTITY_TYPES,
  DECON_INFO_GAP_TYPES,
  DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA,
  READER_AUDIT_WIRE_JSON_SCHEMA,
  type CliTurnCallbacks,
} from '@closure/shared-contracts';
import { parseDeconFactsSegmentResponse } from '../main/decon/p1Extract';
import { claudeStructuredOutput } from '../main/runtime/cliBridge/claudeCode/structuredOutput';
import {
  formatResponse,
  preparedPurposeFixture,
  purposeFacts,
} from './claudeCodeCliPurposePreparedFixture';

const suite = process.env.CLOSURE_CLAUDE_LOOPBACK_TEST === '1' ? describe : describe.skip;
const callbacks = (): CliTurnCallbacks => ({
  onDelta: vi.fn(),
  onUsage: vi.fn(),
  onVisibleRound: vi.fn(),
  onAssistant: vi.fn(async () => []),
});
const review = {
  verdict: 'pass',
  summary: 'Owned review reports no grounded defects.',
  dimensions: [],
  reasons: [],
};

describe('canonical Reader-Audit wire contract', () => {
  it('preserves open verdict/names, clean empty reviews, parser defaults and exact grounded findings', () => {
    const validator = claudeStructuredOutput(READER_AUDIT_WIRE_JSON_SCHEMA);
    for (const value of [
      review,
      { verdict: 'open-verdict', summary: '' },
      { ...review, dimensions: [{ name: 'open-dimension' }] },
      {
        ...review,
        dimensions: [
          {
            name: 'authenticity',
            findings: [
              {
                severity: 'warn',
                quote: 'Owned quote',
                location: 'paragraph 1',
                explanation: '',
                attribution: 'execution_gap',
                source: 'agent',
                flag: 'needs-verification',
                basis: 'model-knowledge',
              },
            ],
          },
        ],
      },
    ]) {
      const before = JSON.stringify(value);
      expect(() => validator.validateValue(value)).not.toThrow();
      expect(JSON.stringify(value)).toBe(before);
    }
  });
  it.each([
    {},
    { ...review, summary: 1 },
    { ...review, reasons: [null] },
    { ...review, dimensions: [{ name: 1 }] },
    {
      ...review,
      dimensions: [
        {
          name: 'x',
          findings: [{ severity: 'critical', quote: 'q', location: 'p1', explanation: '' }],
        },
      ],
    },
    {
      ...review,
      dimensions: [
        { name: 'x', findings: [{ severity: 'warn', quote: '', location: 'p1', explanation: '' }] },
      ],
    },
    { ...review, extra: 'not silently stripped' },
  ])('refuses an invalid declared review without normalization: %j', (value) => {
    const before = JSON.stringify(value);
    expect(() =>
      claudeStructuredOutput(READER_AUDIT_WIRE_JSON_SCHEMA).validateValue(value),
    ).toThrow('json-output-schema-invalid');
    expect(JSON.stringify(value)).toBe(before);
  });
});

describe('canonical p1b segment-wire format contract', () => {
  const anchor = { paraRange: { start: 0, end: 1 }, quote: 'An owned brass watch.' };
  const full = {
    synopsis: purposeFacts.synopsis,
    entities: [{ name: 'watch', type: DECON_ENTITY_TYPES[0], ...anchor }],
    events: [{ what: 'A witnessed choice.', kernel: true, ...anchor }],
    relationshipEdges: [{ from: 'Ada', to: 'Bo', kind: 'witness', ...anchor }],
    foreshadowPlanted: [{ hint: 'A brass mark.', ...anchor }],
    infoGap: [{ type: DECON_INFO_GAP_TYPES[0], ...anchor }],
  };
  it('accepts exact raw paraRange/quote shapes and empty collections without creating persisted spans', () => {
    const validator = claudeStructuredOutput(DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA);
    for (const value of [full, purposeFacts]) {
      expect(() => validator.validateValue(value)).not.toThrow();
      const parsed = parseDeconFactsSegmentResponse(JSON.stringify(value));
      expect(parsed?.output).toEqual(value);
      expect(parsed?.droppedMalformed).toBe(0);
    }
  });
  it.each([
    {},
    { ...purposeFacts, synopsis: ' \n\t ' },
    { ...purposeFacts, events: {} },
    { ...full, entities: [{ ...full.entities[0], type: 'invented-enum' }] },
    { ...full, events: [{ ...full.events[0], paraRange: { start: -1, end: 1 } }] },
    { ...full, infoGap: [{ ...full.infoGap[0], paraRange: { start: 0, end: 1.5 } }] },
    { ...full, foreshadowPlanted: [{ hint: 'missing anchor' }] },
    { ...full, events: [{ ...full.events[0], kernel: 'true' }] },
    {
      ...full,
      entities: [{ name: 'wrong persisted carrier', type: DECON_ENTITY_TYPES[0], span: anchor }],
    },
  ])('refuses an invalid raw segment without coercion, repair or field removal: %j', (value) => {
    const before = JSON.stringify(value);
    expect(() =>
      claudeStructuredOutput(DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA).validateValue(value),
    ).toThrow('json-output-schema-invalid');
    expect(JSON.stringify(value)).toBe(before);
  });
});

suite('prepared p1b official format purpose', () => {
  it.each([false, true])(
    'preserves real preparation, canonical schema and complete facts within two responses, repair=%s',
    async (repair) => {
      const f = await preparedPurposeFixture([
        ...(repair ? [formatResponse({}, 'empty-before-repair')] : []),
        formatResponse(purposeFacts),
      ]);
      const lease = await f.adapter.prepareTurn!({
        protocol: 'claude-code-cli',
        executable: f.executable,
        configRef: f.settings,
        modelId: 'haiku',
      });
      const observed = callbacks(),
        schemaBefore = JSON.stringify(DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA);
      expect(f.remote.requests).toHaveLength(0);
      try {
        const input = f.turn();
        await lease.assertCurrent(input.signal);
        const result = await lease.run(input, observed);
        expect(JSON.parse(result.text)).toEqual(purposeFacts);
        expect(parseDeconFactsSegmentResponse(result.text)?.output).toEqual(purposeFacts);
        expect(f.queries.at(-1)?.outputFormat).toEqual({
          type: 'json_schema',
          schema: DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA,
        });
        for (const request of f.remote.requests)
          expect(
            request.tools?.find((tool) => tool.name === 'StructuredOutput')?.input_schema,
          ).toEqual(DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA);
        expect(f.remote.requests).toHaveLength(repair ? 2 : 1);
        expect(observed.onVisibleRound).toHaveBeenCalledTimes(repair ? 2 : 1);
        expect(observed.onAssistant).not.toHaveBeenCalled();
        expect(result.usageComplete).toBe(true);
        expect(f.profiles).toHaveLength(1);
        const output = f.queries.at(-1)?.outputFormat;
        expect(output?.type).toBe('json_schema');
        if (output?.type === 'json_schema')
          expect(output.schema).not.toBe(DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA);
        expect(JSON.stringify(DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA)).toBe(schemaBefore);
      } finally {
        await lease.close();
      }
    },
    45_000,
  );

  it('preserves an explicitly supplied schema over the qualified purpose', async () => {
    const value = { answer: 'Explicit exact schema' },
      schema = {
        type: 'object',
        properties: { answer: { type: 'string' } },
        required: ['answer'],
        additionalProperties: false,
      };
    const f = await preparedPurposeFixture([formatResponse(value)]);
    const lease = await f.adapter.prepareTurn!({
      protocol: 'claude-code-cli',
      executable: f.executable,
      configRef: f.settings,
      modelId: 'haiku',
    });
    try {
      expect(
        (await lease.run(f.turn({ generation: { outputSchema: schema } }), callbacks())).text,
      ).toBe(JSON.stringify(value));
      expect(
        f.remote.requests[0].tools?.find((tool) => tool.name === 'StructuredOutput')?.input_schema,
      ).toEqual(schema);
    } finally {
      await lease.close();
    }
  }, 45_000);

  it('refuses repeated empty controls without releasing a business answer or accepting response three', async () => {
    const f = await preparedPurposeFixture([
      formatResponse({}, 'empty-1'),
      formatResponse({}, 'empty-2'),
      formatResponse(purposeFacts, 'too-late'),
    ]);
    const lease = await f.adapter.prepareTurn!({
      protocol: 'claude-code-cli',
      executable: f.executable,
      configRef: f.settings,
      modelId: 'haiku',
    });
    const observed = callbacks();
    try {
      await expect(lease.run(f.turn(), observed)).rejects.toMatchObject({
        usageComplete: false,
        usage: { totalTokens: 32 },
      });
      expect(f.remote.requests).toHaveLength(2);
      expect(observed.onVisibleRound).toHaveBeenCalledTimes(2);
      expect(observed.onAssistant).not.toHaveBeenCalled();
    } finally {
      await lease.close();
    }
  }, 45_000);

  it.each([false, true])(
    'qualifies the actual SDK lossless text-first reader format continuation without dropping its earlier JSON, pretty=%s',
    async (pretty) => {
      const text = JSON.stringify(review, null, pretty ? 2 : undefined);
      const f = await preparedPurposeFixture([
        { text, stopReason: 'end_turn' },
        formatResponse(review),
      ]);
      const lease = await f.adapter.prepareTurn!({
        protocol: 'claude-code-cli',
        executable: f.executable,
        configRef: f.settings,
        modelId: 'haiku',
      });
      const observed = callbacks();
      try {
        const result = await lease.run(
          f.turn({ jsonCompletionAllowance: { version: 1, source: 'reader-audit-json-repair' } }),
          observed,
        );
        expect(result.text).toBe(text);
        expect(result.usageComplete).toBe(true);
        expect(f.remote.requests).toHaveLength(2);
        for (const request of f.remote.requests)
          expect(
            request.tools?.find((tool) => tool.name === 'StructuredOutput')?.input_schema,
          ).toEqual(READER_AUDIT_WIRE_JSON_SCHEMA);
        // The format follow-up must contain the exact preceding native text.
        expect(
          f.remote.requests[1].messages?.some(
            (message) =>
              message.role === 'assistant' &&
              JSON.stringify(message.content).includes(JSON.stringify(text).slice(1, -1)),
          ),
        ).toBe(true);
        expect(
          vi
            .mocked(observed.onDelta)
            .mock.calls.filter((call) => call[0] === 'text')
            .map((call) => call[1])
            .join(''),
        ).toBe(text);
        expect(observed.onAssistant).not.toHaveBeenCalled();
        expect(observed.onVisibleRound).toHaveBeenCalledTimes(2);
      } finally {
        await lease.close();
      }
    },
    45_000,
  );

  it('repairs an empty official reader control into a complete review within the same two-response allowance', async () => {
    const f = await preparedPurposeFixture([
      formatResponse({}, 'empty-reader'),
      formatResponse(review, 'complete-reader'),
    ]);
    const lease = await f.adapter.prepareTurn!({
      protocol: 'claude-code-cli',
      executable: f.executable,
      configRef: f.settings,
      modelId: 'haiku',
    });
    const observed = callbacks();
    try {
      const result = await lease.run(
        f.turn({ jsonCompletionAllowance: { version: 1, source: 'reader-audit-json-repair' } }),
        observed,
      );
      expect(JSON.parse(result.text)).toEqual(review);
      expect(result.usageComplete).toBe(true);
      expect(f.remote.requests).toHaveLength(2);
      expect(observed.onVisibleRound).toHaveBeenCalledTimes(2);
      expect(observed.onAssistant).not.toHaveBeenCalled();
    } finally {
      await lease.close();
    }
  }, 45_000);

  it('preserves canonical finite decimals in an exact supplied schema through the actual SDK text-first format control', async () => {
    const value = {
      measures: { lower: 0.1, ratio: 0.125, scale: 1.25 },
      samples: [0.1, 0.125, 1.25],
    };
    const schema = {
      type: 'object',
      properties: {
        measures: {
          type: 'object',
          properties: {
            lower: { type: 'number' },
            ratio: { type: 'number' },
            scale: { type: 'number' },
          },
          required: ['lower', 'ratio', 'scale'],
          additionalProperties: false,
        },
        samples: { type: 'array', items: { type: 'number' } },
      },
      required: ['measures', 'samples'],
      additionalProperties: false,
    };
    const text = JSON.stringify(value, null, 2);
    const f = await preparedPurposeFixture([
      { text, stopReason: 'end_turn' },
      formatResponse(value, 'owned-decimal-format'),
    ]);
    const lease = await f.adapter.prepareTurn!({
      protocol: 'claude-code-cli',
      executable: f.executable,
      configRef: f.settings,
      modelId: 'haiku',
    });
    const observed = callbacks();
    try {
      const result = await lease.run(
        f.turn({ generation: { outputSchema: schema }, jsonCompletionAllowance: undefined }),
        observed,
      );
      expect(result.text).toBe(text);
      expect(result.usageComplete).toBe(true);
      expect(result.usage?.totalTokens).toBe(32);
      expect(f.remote.requests).toHaveLength(2);
      expect(observed.onVisibleRound).toHaveBeenCalledTimes(2);
      expect(observed.onAssistant).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(observed.onDelta)
          .mock.calls.filter((call) => call[0] === 'text')
          .map((call) => call[1])
          .join(''),
      ).toBe(text);
      for (const request of f.remote.requests)
        expect(
          request.tools?.find((tool) => tool.name === 'StructuredOutput')?.input_schema,
        ).toEqual(schema);
    } finally {
      await lease.close();
    }
  }, 45_000);

  it.each(['top', 'nested'] as const)(
    'preserves complete p1b values through actual SDK %s object-key reordering',
    async (order) => {
      const value = {
        ...purposeFacts,
        entities: [
          {
            name: 'Owned witness',
            type: DECON_ENTITY_TYPES[0],
            paraRange: { start: 0, end: 1 },
            quote: 'Owned witness records the watch.',
          },
        ],
      };
      const formatted =
        order === 'top'
          ? Object.fromEntries(Object.entries(value).reverse())
          : {
              ...value,
              entities: [Object.fromEntries(Object.entries(value.entities[0]).reverse())],
            };
      const text = JSON.stringify(value, null, 2);
      const f = await preparedPurposeFixture([
        { text, stopReason: 'end_turn' },
        formatResponse(formatted, 'owned-reordered-format'),
      ]);
      const lease = await f.adapter.prepareTurn!({
        protocol: 'claude-code-cli',
        executable: f.executable,
        configRef: f.settings,
        modelId: 'haiku',
      });
      const observed = callbacks();
      try {
        const result = await lease.run(f.turn(), observed);
        expect(result.text).toBe(text);
        expect(result.usageComplete).toBe(true);
        expect(result.usage?.totalTokens).toBe(32);
        expect(parseDeconFactsSegmentResponse(result.text)?.output).toEqual(value);
        expect(f.remote.requests).toHaveLength(2);
        expect(observed.onVisibleRound).toHaveBeenCalledTimes(2);
        expect(observed.onAssistant).not.toHaveBeenCalled();
        expect(
          vi
            .mocked(observed.onDelta)
            .mock.calls.filter((call) => call[0] === 'text')
            .map((call) => call[1])
            .join(''),
        ).toBe(text);
        for (const request of f.remote.requests)
          expect(
            request.tools?.find((tool) => tool.name === 'StructuredOutput')?.input_schema,
          ).toEqual(DECON_P1B_SEGMENT_WIRE_JSON_SCHEMA);
      } finally {
        await lease.close();
      }
    },
    45_000,
  );

  it.each([
    'changed',
    'prose-before',
    'prose-after',
    'second-object',
    'duplicate-key',
    'unsafe-number',
    'effect-mixed',
    'same-name',
    'initial-block',
  ] as const)(
    'rejects actual SDK text-first %s without losing the original text/usage or releasing effects',
    async (kind) => {
      let text = JSON.stringify(review);
      if (kind === 'prose-before') text = 'Explanation: ' + text;
      if (kind === 'prose-after') text += ' Explanation';
      if (kind === 'second-object') text += JSON.stringify(review);
      if (kind === 'duplicate-key')
        text = text.replace('"verdict":"pass"', '"verdict":"pass","verdict":"pass"');
      if (kind === 'unsafe-number')
        text = text.replace('"reasons":[]', '"reasons":[],"unsafe":9007199254740993');
      const next = formatResponse(
        kind === 'changed' ? { ...review, summary: 'Changed by second response' } : review,
      );
      if (kind === 'effect-mixed')
        next.calls = [
          ...next.calls!,
          { id: 'forbidden-effect', name: 'mcp__closure__read_fixture', input: {} },
        ];
      if (kind === 'same-name')
        next.calls = [
          { id: 'forged-format', name: 'mcp__private__StructuredOutput', input: review },
        ];
      const f = await preparedPurposeFixture([
        {
          text: kind === 'initial-block' ? '' : text,
          ...(kind === 'initial-block' ? { initialText: text } : {}),
          stopReason: 'end_turn',
        },
        next,
      ]);
      const lease = await f.adapter.prepareTurn!({
        protocol: 'claude-code-cli',
        executable: f.executable,
        configRef: f.settings,
        modelId: 'haiku',
      });
      const observed = callbacks();
      try {
        const error =
          kind === 'effect-mixed'
            ? 'format-mixed-output'
            : kind === 'same-name'
              ? 'format-name-unqualified'
              : kind === 'initial-block'
                ? 'continuation-history-unqualified'
                : kind === 'changed'
                  ? 'format-text-mismatch:complete-value-different'
                  : 'format-text-mismatch:preceding-notcanonical';
        await expect(
          lease.run(
            f.turn({ jsonCompletionAllowance: { version: 1, source: 'reader-audit-json-repair' } }),
            observed,
          ),
        ).rejects.toMatchObject({
          message: expect.stringContaining(error),
          usageComplete: false,
          usage: { promptTokens: expect.any(Number) },
        });
        expect(
          vi
            .mocked(observed.onDelta)
            .mock.calls.filter((call) => call[0] === 'text')
            .map((call) => call[1])
            .join(''),
        ).toBe(text);
        expect(observed.onAssistant).not.toHaveBeenCalled();
        if (kind === 'initial-block') {
          // The opaque SDK may already have started/retried another HTTP call
          // before it observes cancellation. It never qualifies another visible
          // response or settles that unknown consumption here.
          expect(f.remote.requests.length).toBeGreaterThanOrEqual(1);
          await writeFile(
            'C:/workspace/closure/.trellis/tasks/10-11-cli-bridge-claude/research/purpose-initial-history-refusal-20261015.json',
            JSON.stringify(
              {
                actualHttpRequests: f.remote.requests.length,
                visibleResponseIds: vi
                  .mocked(observed.onVisibleRound)
                  .mock.calls.map((call) => call[0]),
                usageSnapshots: vi.mocked(observed.onUsage).mock.calls.map((call) => call[0]),
                usageComplete: false,
                nativeEffects: 0,
                error,
              },
              null,
              2,
            ),
          );
        } else expect(f.remote.requests.length).toBeLessThanOrEqual(2);
        expect(vi.mocked(observed.onVisibleRound).mock.calls.length).toBe(
          kind === 'initial-block' ? 1 : 2,
        );
      } finally {
        await lease.close();
      }
    },
    45_000,
  );
});
