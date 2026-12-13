import { createHash } from 'node:crypto';
import { CodexCliError, type RpcMessage } from '@closure/model-protocols/codex-cli';
import type { CliGenerationMessage } from '@closure/shared-contracts';

const imageLimit = 8,
  byteLimit = 8 * 1024 * 1024,
  metadataAllowance = 8192;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const keysOnly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const shortId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256;
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
type Image = { url: string; hash: string; bytes: number; mime: string };
function image(mime: string, base64: string): Image {
  if (
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime) ||
    typeof base64 !== 'string' ||
    !base64.length ||
    base64.length > Math.ceil(byteLimit / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
  )
    throw new CodexCliError('codex-original-image-invalid');
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.toString('base64') !== base64 || !bytes.length || bytes.length > byteLimit)
    throw new CodexCliError('codex-original-image-invalid');
  const url = `data:${mime};base64,${base64}`;
  return { url, mime, bytes: bytes.length, hash: digest(url) };
}

/** Memory-only frozen originals. No URLs, pixels or digests enter native facts/logs. */
export function freezeCodexOriginalImages(messages: readonly CliGenerationMessage[]) {
  const originals: Image[] = [];
  for (const message of messages) {
    if (Array.isArray(message.content))
      for (const part of message.content)
        if (part.type === 'image') originals.push(image(part.image.mimeType, part.image.b64Json));
    for (const part of message.parts ?? [])
      if (part.type === 'image') originals.push(image(part.mimeType, part.data));
  }
  if (
    originals.length > imageLimit ||
    originals.reduce((total, entry) => total + entry.bytes, 0) > byteLimit
  )
    throw new CodexCliError('codex-original-image-limit-exceeded');
  return {
    hasImages: originals.length > 0,
    echo(threadId: unknown, input: unknown): CodexOriginalImageEcho | undefined {
      if (!shortId(threadId) || !Array.isArray(input))
        throw new CodexCliError('codex-original-image-echo-input-invalid');
      const counts = new Map<string, number>();
      for (const original of originals)
        counts.set(original.hash, (counts.get(original.hash) ?? 0) + 1);
      const expected = input.map((raw) => {
        if (!object(raw)) throw new CodexCliError('codex-original-image-echo-input-invalid');
        if (raw.type === 'text' && typeof raw.text === 'string' && keysOnly(raw, ['type', 'text']))
          return { type: 'text' as const, text: raw.text };
        if (
          raw.type !== 'image' ||
          typeof raw.url !== 'string' ||
          raw.detail !== 'original' ||
          !keysOnly(raw, ['type', 'url', 'detail'])
        )
          throw new CodexCliError('codex-original-image-echo-input-invalid');
        const hash = digest(raw.url),
          original = originals.find((entry) => entry.hash === hash && entry.url === raw.url);
        if (!original || !counts.get(hash))
          throw new CodexCliError('codex-original-image-echo-input-invalid');
        counts.set(hash, counts.get(hash)! - 1);
        return { type: 'image' as const, original };
      });
      return expected.some((part) => part.type === 'image')
        ? new CodexOriginalImageEcho(threadId, expected)
        : undefined;
    },
  };
}

/** Only an oversized exact user-input echo gets extra finite wire capacity.
 * It grants no tool/native effect and never replaces CodexTurn identity checks. */
export class CodexOriginalImageEcho {
  private turnId?: string;
  private itemId?: string;
  private readonly seen = new Set<string>();
  private revoked = false;
  readonly maxFrameBytes: number;
  constructor(
    private readonly threadId: string,
    private readonly expected: readonly (
      | { type: 'text'; text: string }
      | { type: 'image'; original: Image }
    )[],
  ) {
    const inputBytes = Buffer.byteLength(
      JSON.stringify(
        expected.map((part) =>
          part.type === 'text'
            ? part
            : { type: 'image', url: part.original.url, detail: 'original' },
        ),
      ),
    );
    this.maxFrameBytes = Math.max(byteLimit, inputBytes + metadataAllowance);
  }
  revoke(): void {
    this.revoked = true;
  }
  observe(frame: RpcMessage): void {
    if (!('method' in frame) || !object(frame.params)) return;
    if (
      frame.method === 'turn/started' &&
      frame.params.threadId === this.threadId &&
      object(frame.params.turn) &&
      shortId(frame.params.turn.id)
    ) {
      if (this.turnId !== undefined && this.turnId !== frame.params.turn.id) this.revoke();
      this.turnId ??= frame.params.turn.id;
    }
    if (frame.method === 'turn/completed') this.revoke();
  }
  accept(frame: RpcMessage, wireBytes: number): boolean {
    if (
      this.revoked ||
      wireBytes > this.maxFrameBytes ||
      !('method' in frame) ||
      'id' in frame ||
      !['item/started', 'item/completed'].includes(frame.method) ||
      this.seen.has(frame.method) ||
      !object(frame.params)
    )
      return false;
    const envelope = frame as unknown as Record<string, unknown>;
    if (
      !keysOnly(envelope, ['method', 'params', 'jsonrpc']) ||
      (envelope.jsonrpc !== undefined && envelope.jsonrpc !== '2.0')
    )
      return false;
    const params = frame.params,
      item = params.item;
    if (
      !keysOnly(params, ['threadId', 'turnId', 'item', 'startedAtMs', 'completedAtMs']) ||
      params.threadId !== this.threadId ||
      this.turnId === undefined ||
      params.turnId !== this.turnId ||
      !object(item) ||
      !keysOnly(item, ['id', 'type', 'content', 'clientId']) ||
      item.type !== 'userMessage' ||
      !shortId(item.id) ||
      (this.itemId !== undefined && item.id !== this.itemId) ||
      (item.clientId != null && !shortId(item.clientId)) ||
      !Array.isArray(item.content) ||
      item.content.length !== this.expected.length
    )
      return false;
    for (const timestamp of ['startedAtMs', 'completedAtMs'])
      if (params[timestamp] !== undefined && !Number.isSafeInteger(params[timestamp])) return false;
    for (const [index, raw] of item.content.entries()) {
      const expected = this.expected[index];
      if (!object(raw)) return false;
      if (expected.type === 'text') {
        if (
          !keysOnly(raw, ['type', 'text', 'text_elements']) ||
          raw.type !== 'text' ||
          raw.text !== expected.text ||
          (raw.text_elements !== undefined &&
            (!Array.isArray(raw.text_elements) || raw.text_elements.length !== 0))
        )
          return false;
      } else if (
        !keysOnly(raw, ['type', 'url', 'detail']) ||
        raw.type !== 'image' ||
        raw.detail !== 'original' ||
        raw.url !== expected.original.url ||
        digest(raw.url) !== expected.original.hash
      )
        return false;
    }
    // Exact strings above account for all large fields; fixed metadata cannot
    // use an admitted original's capacity for text, unknown keys or tool args.
    this.itemId ??= item.id;
    this.seen.add(frame.method);
    return true;
  }
}
