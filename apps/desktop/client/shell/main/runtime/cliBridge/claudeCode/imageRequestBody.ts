import { randomBytes } from 'node:crypto';
import type {
  ClaudeInputBlock,
  ClaudeInputImage,
  ClaudeImageOrigin,
} from '@closure/model-protocols/claudeCodeCli/transcript';
import { NATIVE_ORIGINAL_IMAGE_BYTES } from '@closure/shell-core/research/imagePayloadLimits';

export interface ClaudeOriginalImage {
  readonly image: ClaudeInputImage;
  readonly origin: ClaudeImageOrigin;
}
type JsonRecord = Record<string, unknown>;
type JsonPath = readonly (string | number)[];
type Span = { start: number; end: number };
const isRecord = (value: unknown): value is JsonRecord =>
  !!value && typeof value === 'object' && !Array.isArray(value);
function fail(reason: string): never {
  throw new Error('claude-cli-image-' + reason);
}

/** Duplicate-aware bounded locations; replacements never stringify the request. */
function locate(raw: string): { parsed: JsonRecord; spans: Map<string, Span> } {
  if (Buffer.byteLength(raw) > 32 * 1024 * 1024) fail('request-limit');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail('request-json-invalid');
  }
  if (!isRecord(parsed)) fail('request-json-invalid');
  let at = 0,
    nodes = 0;
  const spans = new Map<string, Span>();
  const whitespace = () => {
    while (at < raw.length && /[ \t\r\n]/.test(raw[at])) at++;
  };
  const quoted = () => {
    const start = at++;
    while (at < raw.length) {
      if (raw[at] === '\\') {
        at += 2;
        continue;
      }
      if (raw[at++] === '"') return raw.slice(start, at);
    }
    return fail('request-json-invalid');
  };
  const value = (path: JsonPath, depth: number): void => {
    if (++nodes > 65536 || depth > 64) fail('request-json-limit');
    whitespace();
    const start = at;
    if (raw[at] === '{') {
      at++;
      whitespace();
      const keys = new Set<string>();
      if (raw[at] !== '}')
        for (;;) {
          whitespace();
          if (raw[at] !== '"') fail('request-json-invalid');
          const key = JSON.parse(quoted()) as string;
          if (keys.has(key)) fail('request-json-duplicate-key');
          keys.add(key);
          whitespace();
          if (raw[at++] !== ':') fail('request-json-invalid');
          value([...path, key], depth + 1);
          whitespace();
          if (raw[at] !== ',') break;
          at++;
        }
      if (raw[at++] !== '}') fail('request-json-invalid');
    } else if (raw[at] === '[') {
      at++;
      whitespace();
      let index = 0;
      if (raw[at] !== ']')
        for (;;) {
          value([...path, index++], depth + 1);
          whitespace();
          if (raw[at] !== ',') break;
          at++;
        }
      if (raw[at++] !== ']') fail('request-json-invalid');
    } else if (raw[at] === '"') quoted();
    else {
      while (at < raw.length && !/[ \t\r\n,}\]]/.test(raw[at])) at++;
      const token = raw.slice(start, at);
      if (!['true', 'false', 'null'].includes(token)) {
        const number = Number(token);
        if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number)))
          fail('request-number-invalid');
      }
    }
    if (at <= start) fail('request-json-invalid');
    spans.set(JSON.stringify(path), { start, end: at });
  };
  value([], 0);
  whitespace();
  if (at !== raw.length) fail('request-json-invalid');
  return { parsed, spans };
}

/** Opaque URLs correlate one closed input set. They are never authority or outbound URLs. */
export function createClaudeImageBodyBinding(
  originals: readonly ClaudeOriginalImage[],
  allowToolResults = false,
) {
  if (
    (!originals.length && !allowToolResults) ||
    originals.filter((original) => original.origin.role === 'user').length > 8
  )
    fail('manifest-invalid');
  const images = originals.map((original) => ({
    image: structuredClone(original.image),
    origin: Object.freeze({ ...original.origin }),
  }));
  let imageBytes = images.reduce(
    (total, original) => total + Buffer.byteLength(original.image.source.data, 'base64'),
    0,
  );
  if (imageBytes > NATIVE_ORIGINAL_IMAGE_BYTES) fail('context-bytes-limit-exceeded');
  const toolImages = new Map<string, readonly { data: string; mimeType: string }[]>();
  const registerToolResult = (
    callId: string,
    parts: readonly { data: string; mimeType: string }[],
  ) => {
    if (!allowToolResults || !callId || !parts.length || toolImages.has(callId))
      fail('tool-result-binding-invalid');
    // These groups remain in this invocation's context and must appear in every
    // request below. Budget their actual original bytes, not the upload count.
    const bytes = parts.reduce((total, part) => total + Buffer.byteLength(part.data, 'base64'), 0);
    if (imageBytes + bytes > NATIVE_ORIGINAL_IMAGE_BYTES) fail('context-bytes-limit-exceeded');
    toolImages.set(
      callId,
      parts.map((part) => Object.freeze({ ...part })),
    );
    imageBytes += bytes;
  };
  const nonce = randomBytes(32).toString('hex');
  const urls = images.map((_, index) => 'https://closure-input.invalid/' + nonce + '/' + index);
  const urlToIndex = new Map(urls.map((url, index) => [url, index]));
  const input = (content: readonly ClaudeInputBlock[]) => {
    let index = 0;
    const result = content.map((block) => {
      if (block.type !== 'image') return block;
      const expected = images[index];
      if (
        !expected ||
        expected.image.source.data !== block.source.data ||
        expected.image.source.media_type !== block.source.media_type
      )
        fail('manifest-input-mismatch');
      return { type: 'image' as const, source: { type: 'url' as const, url: urls[index++] } };
    });
    if (index !== images.length) fail('manifest-input-mismatch');
    return result;
  };
  const request = (
    raw: string,
    model: string,
    allowedTools: readonly string[],
    cap?: number,
    kind: 'generation' | 'count-tokens' = 'generation',
  ): string => {
    const { parsed, spans } = locate(raw);
    if (parsed.model !== model) fail('request-model-controls-mismatch');
    if (kind === 'generation') {
      if (
        !Number.isSafeInteger(parsed.max_tokens) ||
        Number(parsed.max_tokens) < 1 ||
        (cap !== undefined && parsed.max_tokens !== cap)
      )
        fail('request-model-controls-mismatch');
    } else if (
      kind !== 'count-tokens' ||
      ['max_tokens', 'stream', 'stop_sequences'].some((key) => key in parsed)
    )
      fail('count-controls-invalid');
    const tools = parsed.tools === undefined ? [] : parsed.tools;
    if (
      !Array.isArray(tools) ||
      tools.some((tool) => !isRecord(tool) || typeof tool.name !== 'string')
    )
      fail('request-tools-mismatch');
    const actualNames = tools.map((tool) => String((tool as JsonRecord).name)).sort(),
      expectedNames = [...allowedTools].sort();
    if (
      actualNames.length !== expectedNames.length ||
      actualNames.some((name, index) => name !== expectedNames[index])
    )
      fail('request-tools-mismatch');
    if (!Array.isArray(parsed.messages) || parsed.messages.length > 4096)
      fail('request-messages-invalid');
    const changes: { start: number; end: number; text: string }[] = [];
    const seen = new Set<number>();
    const seenTools = new Map<string, number>();
    const noncePaths = new Set<string>();
    const visit = (parts: unknown, path: JsonPath, role: unknown, toolCallId?: string): void => {
      if (typeof parts === 'string') return;
      if (!Array.isArray(parts)) fail('request-content-invalid');
      parts.forEach((part, index) => {
        if (!isRecord(part)) fail('request-content-invalid');
        const partPath = [...path, index];
        if (part.type === 'tool_result' && part.content !== undefined) {
          if (typeof part.tool_use_id !== 'string') fail('tool-result-binding-invalid');
          visit(part.content, [...partPath, 'content'], role, part.tool_use_id);
        }
        if (part.type !== 'image') return;
        if (
          role !== 'user' ||
          Object.keys(part).some((key) => !['type', 'source', 'cache_control'].includes(key))
        )
          fail('request-image-invalid');
        const source = part.source;
        if (toolCallId !== undefined) {
          const group = toolImages.get(toolCallId),
            imageIndex = seenTools.get(toolCallId) ?? 0;
          const original = group?.[imageIndex];
          if (
            !original ||
            !isRecord(source) ||
            source.type !== 'base64' ||
            typeof source.data !== 'string' ||
            typeof source.media_type !== 'string' ||
            !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(source.media_type) ||
            Object.keys(source).some((key) => !['type', 'data', 'media_type'].includes(key))
          )
            fail('tool-result-image-unqualified');
          const span = spans.get(JSON.stringify([...partPath, 'source']));
          if (!span) fail('request-image-span-missing');
          // SDK MCP results may resize their base64. The exact native call ID
          // and image ordinal bind the original, never that transformed copy.
          changes.push({
            ...span,
            text: JSON.stringify({
              type: 'base64',
              media_type: original.mimeType,
              data: original.data,
            }),
          });
          seenTools.set(toolCallId, imageIndex + 1);
          return;
        }
        if (
          !isRecord(source) ||
          Object.keys(source).length !== 2 ||
          source.type !== 'url' ||
          typeof source.url !== 'string'
        )
          fail('request-image-source-invalid');
        const imageIndex = urlToIndex.get(source.url);
        if (imageIndex === undefined || seen.has(imageIndex) || imageIndex !== seen.size)
          fail('request-image-binding-invalid');
        seen.add(imageIndex);
        noncePaths.add(JSON.stringify([...partPath, 'source', 'url']));
        const span = spans.get(JSON.stringify([...partPath, 'source']));
        if (!span) fail('request-image-span-missing');
        changes.push({ ...span, text: JSON.stringify(images[imageIndex].image.source) });
      });
    };
    parsed.messages.forEach((message, index) => {
      // Do not reinterpret untouched SDK system/update messages as native roles.
      // Only the image-bearing user block below has transport identity meaning.
      if (!isRecord(message)) fail('request-messages-invalid');
      visit(message.content, ['messages', index, 'content'], message.role);
    });
    if (seen.size !== images.length) fail('request-image-missing');
    for (const [callId, group] of toolImages)
      if (seenTools.get(callId) !== group.length) fail('tool-result-image-missing');
    const pending: { value: unknown; path: JsonPath }[] = [{ value: parsed, path: [] }];
    while (pending.length) {
      const { value, path } = pending.pop()!;
      if (
        typeof value === 'string' &&
        (value.includes(nonce) || value.includes('closure-input.invalid')) &&
        !noncePaths.has(JSON.stringify(path))
      )
        fail('request-nonce-outside-image');
      if (Array.isArray(value))
        value.forEach((item, index) => pending.push({ value: item, path: [...path, index] }));
      else if (isRecord(value))
        Object.entries(value).forEach(([key, item]) => {
          if (key.includes(nonce) || key.includes('closure-input.invalid'))
            fail('request-nonce-outside-image');
          pending.push({ value: item, path: [...path, key] });
        });
    }
    let output = raw;
    for (const change of changes.sort((a, b) => b.start - a.start))
      output = output.slice(0, change.start) + change.text + output.slice(change.end);
    if (output.includes(nonce)) fail('request-output-invalid');
    if (Buffer.byteLength(output) > 32 * 1024 * 1024) fail('request-limit');
    return output;
  };
  return { input, request, registerToolResult };
}
