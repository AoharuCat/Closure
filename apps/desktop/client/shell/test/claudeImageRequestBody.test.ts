import { describe, expect, it } from 'vitest';
import {
  createClaudeImageBodyBinding,
  type ClaudeOriginalImage,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/imageRequestBody';

const image = (data = 'iVBORw0KGgo='): ClaudeOriginalImage => ({
  image: { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
  origin: { messageIndex: 0, role: 'user', partIndex: 0 },
});
function fixture(count = 1) {
  const originals = Array.from({ length: count }, (_, index) =>
    image(index ? 'iVBORw0KGgoAAA==' : undefined),
  );
  const binding = createClaudeImageBodyBinding(originals),
    content = binding
      .input(originals.map((part) => part.image))
      .filter((part) => part.type === 'image');
  const body = { model: 'exact-alias', max_tokens: 512, messages: [{ role: 'user', content }] };
  return { binding, originals, content, body, raw: () => JSON.stringify(body) };
}
describe('Claude invocation image body token surgery', () => {
  it('changes only proven source spans; preserves whitespace, key order, raw numbers, strings and every other field', () => {
    const f = fixture(),
      source = JSON.stringify(f.content[0].source);
    const raw =
      '{ "messages" : [ {"role":"system","content":[{"type":"text","text":"Owned system"}]}, {"role":"user","content":[{"type":"text","text":"\\u4E2D\\nOwned"},{"type":"image","source":' +
      source +
      ',"cache_control":{"type":"ephemeral"}}]}], "model":"exact-alias", "max_tokens":512, "metadata":{"a":1e0,"b":0.1000,"nested":[1.25,0.125]} }';
    const result = f.binding.request(raw, 'exact-alias', [], 512);
    expect(result).toBe(raw.replace(source, JSON.stringify(f.originals[0].image.source)));
    expect(result).not.toContain('closure-input.invalid');
    expect(result).toContain('"a":1e0,"b":0.1000');
  });
  it('keeps repeated equal images distinct and ordered by the original occurrence', () => {
    const f = fixture(2);
    const result = JSON.parse(f.binding.request(f.raw(), 'exact-alias', [], 512));
    expect(result.messages[0].content.map((part: { source: unknown }) => part.source)).toEqual(
      f.originals.map((part) => part.image.source),
    );
    f.body.messages[0].content.reverse();
    expect(() => f.binding.request(f.raw(), 'exact-alias', [], 512)).toThrow(
      'image-binding-invalid',
    );
  });
  it.each(['missing', 'duplicate', 'foreign', 'base64', 'extra-field', 'assistant'] as const)(
    'refuses %s image binding',
    (kind) => {
      const f = fixture(2),
        parts = f.body.messages[0].content;
      if (kind === 'missing') parts.pop();
      if (kind === 'duplicate') parts[1] = parts[0];
      if (kind === 'foreign')
        parts[0] = {
          type: 'image',
          source: { type: 'url', url: 'https://closure-input.invalid/foreign/0' },
        };
      const body = JSON.parse(f.raw());
      if (kind === 'base64') body.messages[0].content[0].source = f.originals[0].image.source;
      if (kind === 'extra-field') body.messages[0].content[0].source.extra = true;
      if (kind === 'assistant') body.messages[0].role = 'assistant';
      expect(() => f.binding.request(JSON.stringify(body), 'exact-alias', [], 512)).toThrow(
        /image-(?:missing|binding-invalid|source-invalid|invalid)/,
      );
    },
  );
  it('refuses model, cap, closed tool face and manifest substitution', () => {
    const f = fixture();
    expect(() => f.binding.request(f.raw(), 'different-alias', [], 512)).toThrow(
      'model-controls-mismatch',
    );
    expect(() => f.binding.request(f.raw(), 'exact-alias', [], 513)).toThrow(
      'model-controls-mismatch',
    );
    expect(() => f.binding.request(f.raw(), 'exact-alias', ['Bash'], 512)).toThrow(
      'tools-mismatch',
    );
    expect(() => f.binding.input([image('changed').image])).toThrow('manifest-input-mismatch');
    expect(() => createClaudeImageBodyBinding([])).toThrow('manifest-invalid');
    expect(() => createClaudeImageBodyBinding(Array.from({ length: 9 }, () => image()))).toThrow(
      'manifest-invalid',
    );
  });
  it('counts the same exact image/model/tool input without generation controls or generation authority', () => {
    const f = fixture();
    const count: { model: string; max_tokens?: number; messages: typeof f.body.messages } = {
      ...f.body,
    };
    delete count.max_tokens;
    const raw = JSON.stringify(count);
    const restored = f.binding.request(raw, 'exact-alias', [], 512, 'count-tokens');
    expect(JSON.parse(restored).messages[0].content).toEqual([f.originals[0].image]);
    expect(restored).not.toContain('max_tokens');
    expect(() => f.binding.request(raw, 'exact-alias', [], 512)).toThrow('model-controls-mismatch');
    expect(() => f.binding.request(f.raw(), 'exact-alias', [], 512, 'count-tokens')).toThrow(
      'count-controls-invalid',
    );
    expect(() => f.binding.request(raw, 'foreign', [], 512, 'count-tokens')).toThrow(
      'model-controls-mismatch',
    );
    expect(() => f.binding.request(raw, 'exact-alias', ['Bash'], 512, 'count-tokens')).toThrow(
      'tools-mismatch',
    );
    for (const extra of [{ stream: true }, { stop_sequences: [] }])
      expect(() =>
        f.binding.request(
          JSON.stringify({ ...count, ...extra }),
          'exact-alias',
          [],
          512,
          'count-tokens',
        ),
      ).toThrow('count-controls-invalid');
  });
  it('refuses duplicate keys including escaped aliases and invalid JSON', () => {
    const f = fixture();
    for (const raw of [
      f.raw().replace('"max_tokens":512', '"max_tokens":512,"max_\\u0074okens":512'),
      f.raw() + '{}',
      '{"model":NaN}',
    ]) {
      expect(() => f.binding.request(raw, 'exact-alias', [], 512)).toThrow(
        /json-(?:duplicate-key|invalid)/,
      );
    }
  });
  it('rejects nonce copies outside the image even when raw Unicode escapes hide them', () => {
    const f = fixture(),
      body = JSON.parse(f.raw());
    body.metadata = { url: f.content[0].source.url };
    const raw = JSON.stringify(body).replace('"metadata":', '"metadata":');
    expect(() => f.binding.request(raw, 'exact-alias', [], 512)).toThrow('nonce-outside-image');
    const encoded = raw.replace(/closure-input/g, 'closure-\\u0069nput');
    expect(() => f.binding.request(encoded, 'exact-alias', [], 512)).toThrow('nonce-outside-image');
  });
  it('binds live MCP image originals to the real tool-use ID and ordinal after SDK resizing', () => {
    const binding = createClaudeImageBodyBinding([], true);
    const originals = [
      { data: 'b3JpZ2luYWwtb25l', mimeType: 'image/png' },
      { data: 'b3JpZ2luYWwtdHdv', mimeType: 'image/png' },
    ];
    binding.registerToolResult('native-tool-use', originals);
    const body = {
      model: 'exact-alias',
      max_tokens: 512,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'native-tool-use',
              content: originals.map(() => ({
                type: 'image',
                source: { type: 'base64', media_type: 'image/jpeg', data: 'c2RrLXJlc2l6ZWQ=' },
              })),
            },
          ],
        },
      ],
    };
    const rewritten = JSON.parse(binding.request(JSON.stringify(body), 'exact-alias', [], 512));
    expect(
      rewritten.messages[0].content[0].content.map((part: { source: unknown }) => part.source),
    ).toEqual(
      originals.map((part) => ({ type: 'base64', media_type: part.mimeType, data: part.data })),
    );
    body.messages[0].content[0].tool_use_id = 'foreign';
    expect(() => binding.request(JSON.stringify(body), 'exact-alias', [], 512)).toThrow(
      'tool-result-image-unqualified',
    );
    body.messages[0].content[0].tool_use_id = 'native-tool-use';
    body.messages[0].content[0].content.pop();
    expect(() => binding.request(JSON.stringify(body), 'exact-alias', [], 512)).toThrow(
      'tool-result-image-missing',
    );
    expect(() => binding.registerToolResult('native-tool-use', originals)).toThrow(
      'tool-result-binding-invalid',
    );
  });
  it('keeps eight user uploads separate from twelve historical frames and consecutive twelve-frame tool observations', () => {
    const uploads = Array.from({ length: 8 }, () => image());
    const frames: ClaudeOriginalImage[] = Array.from({ length: 12 }, (_, partIndex) => ({
      ...image(),
      origin: { messageIndex: 0, role: 'tool', toolCallId: 'committed-frames', partIndex },
    }));
    const originals = [...frames, ...uploads];
    const binding = createClaudeImageBodyBinding(originals, true);
    const body = {
      model: 'exact-alias',
      max_tokens: 512,
      messages: [
        {
          role: 'user',
          content: binding.input(originals.map((original) => original.image)) as unknown[],
        },
      ],
    };
    for (const callId of ['observe-page', 'observe-video']) {
      const pixels = Array.from({ length: 12 }, (_, index) => ({
        data: Buffer.from(callId + ':' + index).toString('base64'),
        mimeType: 'image/png',
      }));
      binding.registerToolResult(callId, pixels);
      body.messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: callId,
            content: pixels.map(() => ({
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: 'c2RrLXJlc2l6ZWQ=' },
            })),
          },
        ],
      });
      const sent = JSON.parse(binding.request(JSON.stringify(body), 'exact-alias', [], 512));
      expect(sent.messages[0].content).toEqual(originals.map((original) => original.image));
      expect(
        sent.messages.at(-1).content[0].content.map((part: { source: unknown }) => part.source),
      ).toEqual(
        pixels.map((part) => ({ type: 'base64', media_type: part.mimeType, data: part.data })),
      );
    }
    expect(() => createClaudeImageBodyBinding([...originals, image()], true)).toThrow(
      'manifest-invalid',
    );
  });
  it('refuses actual context bytes before registering an over-budget tool reply without consuming its call identity', () => {
    const limit = 8 * 1024 * 1024;
    const binding = createClaudeImageBodyBinding(
      [image(Buffer.alloc(limit - 8).toString('base64'))],
      true,
    );
    expect(() =>
      binding.registerToolResult('frames', [
        { data: Buffer.alloc(9).toString('base64'), mimeType: 'image/png' },
      ]),
    ).toThrow('claude-cli-image-context-bytes-limit-exceeded');
    expect(() =>
      binding.registerToolResult('frames', [
        { data: Buffer.alloc(8).toString('base64'), mimeType: 'image/png' },
      ]),
    ).not.toThrow();
    expect(() =>
      binding.registerToolResult('next', [{ data: 'AA==', mimeType: 'image/png' }]),
    ).toThrow('claude-cli-image-context-bytes-limit-exceeded');
    expect(() =>
      createClaudeImageBodyBinding([image(Buffer.alloc(limit + 1).toString('base64'))], true),
    ).toThrow('claude-cli-image-context-bytes-limit-exceeded');
  });
  it('reports the existing request-byte budget when original restoration expands a smaller SDK body past it', () => {
    const original = image(Buffer.alloc(8 * 1024 * 1024).toString('base64'));
    const binding = createClaudeImageBodyBinding([original]);
    const raw = JSON.stringify({
      model: 'exact-alias',
      max_tokens: 512,
      metadata: { text: 'x'.repeat(24 * 1024 * 1024) },
      messages: [{ role: 'user', content: binding.input([original.image]) }],
    });
    expect(Buffer.byteLength(raw)).toBeLessThan(32 * 1024 * 1024);
    expect(() => binding.request(raw, 'exact-alias', [], 512)).toThrow(
      'claude-cli-image-request-limit',
    );
  });
  it('bounds body bytes, depth, node count and unsafe numbers without rewriting', () => {
    const f = fixture();
    expect(() => f.binding.request(' '.repeat(32 * 1024 * 1024 + 1), 'exact-alias', [])).toThrow(
      'request-limit',
    );
    for (const extra of [
      '['.repeat(65) + '0' + ']'.repeat(65),
      '[' + '0,'.repeat(65536) + '0]',
      '9007199254740993',
    ]) {
      const raw = f.raw().slice(0, -1) + ',"extra":' + extra + '}';
      expect(() => f.binding.request(raw, 'exact-alias', [])).toThrow(/json-limit|number-invalid/);
    }
  });
});
