import type { ContentBlock } from '@agentclientprotocol/sdk/unstable';
import type { CliGenerationMessage } from '@closure/shared-contracts';
import type { AgyInputImage } from '@closure/model-protocols/antigravityCli/inputMedia';
import {
  AGY_SINGLE_PROMPT_SAFE_BYTES,
  resolveAgyToolIsolationDirective,
  type BuiltNativeAgySegments,
} from '@closure/model-protocols/antigravityCli/nativeProtocol';
import { DEFAULT_SLASH_COMMAND_SET, defuseSlashCommands } from './antigravityAcpOutputFilter';

export const ACP_MAX_TEXT_BLOCK_BYTES = 120 * 1024;
export const ACP_SINGLE_PROMPT_SAFE_BYTES = AGY_SINGLE_PROMPT_SAFE_BYTES;
export const QUALIFIED_INPUT_TRANSFER_BYTES = ACP_SINGLE_PROMPT_SAFE_BYTES;
export const ACP_CHUNKED_REPLAY_MAX_BYTES = 540_000;
export const ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES = 160_000;
export const ACP_CHUNKED_REPLAY_MAX_SEED_CHUNKS = 3;

export class AntigravityAcpInputTransferError extends Error {
  readonly code = 'cli-acp-input-transfer-unqualified';
  constructor(readonly inputBytes: number) {
    super('cli-acp-input-transfer-unqualified');
    this.name = 'AntigravityAcpInputTransferError';
  }
}

export function assertQualifiedAcpInputTransfer(
  segments: readonly string[],
  maxBytes: number = QUALIFIED_INPUT_TRANSFER_BYTES,
): number {
  const bytes = utf8SegmentsBytes(segments);
  if (bytes > maxBytes) throw new AntigravityAcpInputTransferError(bytes);
  return bytes;
}

function utf8CharStep(text: string, i: number): readonly [units: number, bytes: number] {
  const code = text.charCodeAt(i);
  const pair =
    (code & 0xfc00) === 0xd800 &&
    i + 1 < text.length &&
    (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
  return pair ? [2, 4] : [1, code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3];
}

function snapOffLowSurrogate(text: string, i: number): number {
  return i > 0 &&
    i < text.length &&
    (text.charCodeAt(i) & 0xfc00) === 0xdc00 &&
    (text.charCodeAt(i - 1) & 0xfc00) === 0xd800
    ? i - 1
    : i;
}

/** Splits UTF-8 text into `<= maxBytes` ACP blocks without breaking multi-byte chars/surrogates. */
export function splitUtf8TextBlocks(
  text: string,
  maxBytes: number = ACP_MAX_TEXT_BLOCK_BYTES,
): Array<Extract<ContentBlock, { type: 'text' }>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 4)
    throw new RangeError('cli-acp-prompt-chunk-limit-invalid');
  if (text.length === 0) return [];
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [{ type: 'text', text }];

  const floor = Math.floor(maxBytes * 0.5);
  const blocks: Array<Extract<ContentBlock, { type: 'text' }>> = [];
  let start = 0;
  let bytes = 0;
  let nlEnd = -1;
  let nlBytes = 0;
  for (let i = 0; i < text.length; ) {
    const [units, charBytes] = utf8CharStep(text, i);
    if (bytes + charBytes > maxBytes) {
      const splitAt = nlEnd > start && nlBytes >= floor ? nlEnd : i;
      blocks.push({ type: 'text', text: text.slice(start, splitAt) });
      start = i = splitAt;
      bytes = nlBytes = 0;
      nlEnd = -1;
      continue;
    }
    const isNl = text.charCodeAt(i) === 0x0a;
    bytes += charBytes;
    i += units;
    if (isNl) [nlEnd, nlBytes] = [i, bytes];
  }
  if (start < text.length) blocks.push({ type: 'text', text: text.slice(start) });
  return blocks;
}

export type AcpPromptBuildMode = 'full' | 'continuation';

export interface PrepareAcpPromptPayloadOptions {
  readonly mode: AcpPromptBuildMode;
  readonly system: string;
  readonly messages: readonly CliGenerationMessage[];
  readonly fullMessages?: readonly CliGenerationMessage[];
  readonly structured: boolean;
  readonly closureTools?: boolean;
  readonly maxTransferBytes?: number;
  readonly slashCommands?: Iterable<string>;
  readonly allowChunkedSeedReplay?: boolean;
  readonly maxChunkedReplayBytes?: number;
  readonly chunkedReplayChunkSafeBytes?: number;
  readonly maxSeedChunks?: number;
}

export interface PreparedAcpPromptPayload {
  readonly mode: AcpPromptBuildMode;
  readonly textSegments: readonly string[];
  readonly images: readonly AgyInputImage[];
  readonly hasImages: boolean;
  readonly totalTextBytes: number;
  readonly maxTransferBytes: number;
  readonly foldedToolCount: number;
  readonly seedRounds?: readonly (readonly string[])[];
  readonly maxSeedChunkBytes?: number;
}

const ACP_FULL_HISTORY_PREFIX = 'Closure committed native history (JSON):\n';
const ACP_CURRENT_USER_PREFIX = 'Closure current user request (JSON):\n';
const MARKDOWN_SPLIT_PRIORITY = [
  ['\n## ', 1],
  ['\n\n', 2],
  ['\n', 1],
] as const;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const utf8SegmentsBytes = (segments: readonly string[]): number =>
  segments.reduce((total, seg) => total + Buffer.byteLength(seg, 'utf8'), 0);

function advanceUtf8BudgetIndex(text: string, start: number, maxBytes: number): number {
  let bytes = 0;
  let i = start;
  while (i < text.length) {
    const [units, charBytes] = utf8CharStep(text, i);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += units;
  }
  return i;
}

function takeLosslessMarkdownSlice(
  text: string,
  start: number,
  maxBytes: number,
  measure: (slice: string) => number,
): number {
  if (start >= text.length || measure(text.slice(start)) <= maxBytes) return text.length;
  const overhead = measure('');
  if (overhead >= maxBytes) return start;
  let hardEnd = advanceUtf8BudgetIndex(text, start, maxBytes - overhead);
  if (hardEnd <= start) return start;
  if (measure(text.slice(start, hardEnd)) > maxBytes) {
    let lo = start;
    let hi = hardEnd;
    while (lo < hi) {
      const rawMid = Math.ceil((lo + hi) / 2);
      const snapped = snapOffLowSurrogate(text, rawMid);
      const mid = snapped > lo ? snapped : rawMid + 1 <= hi ? rawMid + 1 : lo;
      if (mid <= lo) break;
      if (measure(text.slice(start, mid)) <= maxBytes) lo = mid;
      else hi = snapOffLowSurrogate(text, mid - 1);
    }
    hardEnd = snapOffLowSurrogate(text, lo);
  }
  if (hardEnd <= start || hardEnd >= text.length) return hardEnd;
  const floor = snapOffLowSurrogate(text, start + Math.floor((hardEnd - start) * 0.5));
  for (const [needle, offset] of MARKDOWN_SPLIT_PRIORITY) {
    const searchFrom = Math.min(text.length - needle.length, hardEnd - offset);
    if (searchFrom < floor) continue;
    const idx = text.lastIndexOf(needle, searchFrom);
    const at = idx + offset;
    if (idx >= floor && at > start && at <= hardEnd && measure(text.slice(start, at)) <= maxBytes)
      return at;
  }
  return hardEnd;
}

interface SplittableUserPayload {
  readonly text: string;
  readonly imageDescriptors: readonly Record<string, unknown>[];
  readonly meta?: Record<string, unknown>;
}

const USER_ALLOWED_KEYS = new Set(['role', 'content', 'parts', 'name', 'timestamp']);

function scanUserParts(
  parts: readonly unknown[],
  joinWith: string,
  seenIds: Set<string>,
  images: Record<string, unknown>[],
): { text: string; hasText: boolean } | null {
  const chunks: string[] = [];
  for (const raw of parts) {
    const p = asRecord(raw);
    if (p?.type === 'text' && typeof p.text === 'string') chunks.push(p.text);
    else if (p?.type === 'image' && typeof asRecord(p.image)?.inputImageId === 'string') {
      const id = String((p.image as { inputImageId: string }).inputImageId);
      if (!seenIds.has(id)) {
        seenIds.add(id);
        images.push(p);
      }
    } else return null;
  }
  return { text: chunks.join(joinWith), hasText: chunks.length > 0 };
}

function extractSplittableUserPayload(msg: unknown): SplittableUserPayload | null {
  const rec = asRecord(msg);
  if (!rec || rec.role !== 'user' || Object.keys(rec).some((k) => !USER_ALLOWED_KEYS.has(k)))
    return null;
  const imageDescriptors: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();
  const scannedContent = Array.isArray(rec.content)
    ? scanUserParts(rec.content, '\n', seenIds, imageDescriptors)
    : typeof rec.content === 'string'
      ? { text: rec.content, hasText: true }
      : null;
  const text = scannedContent?.text ?? '';
  if (!text) return null;
  if (rec.parts !== undefined) {
    if (!Array.isArray(rec.parts)) return null;
    const scanned = scanUserParts(rec.parts, '', seenIds, imageDescriptors);
    if (!scanned || (scanned.hasText && scanned.text !== text)) return null;
  }
  const meta: Record<string, unknown> = {};
  if (rec.name !== undefined) meta.name = rec.name;
  if (rec.timestamp !== undefined) meta.timestamp = rec.timestamp;
  return { text, imageDescriptors, ...(Object.keys(meta).length ? { meta } : {}) };
}

function extractSplittableCurrentUserPayload(currentSegment: string): SplittableUserPayload | null {
  if (!currentSegment.startsWith(ACP_CURRENT_USER_PREFIX)) return null;
  try {
    return extractSplittableUserPayload(
      JSON.parse(currentSegment.slice(ACP_CURRENT_USER_PREFIX.length)),
    );
  } catch {
    return null;
  }
}

function groupAtomicHistoryMessages(history: readonly unknown[]): unknown[][] {
  const groups: unknown[][] = [];
  for (let i = 0; i < history.length; ) {
    const msg = history[i];
    const rec = asRecord(msg);
    if (rec?.role === 'assistant' && Array.isArray(rec.toolCalls) && rec.toolCalls.length > 0) {
      const ids = new Set(
        rec.toolCalls
          .map((c) => asRecord(c)?.id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      );
      const group: unknown[] = [msg];
      for (i += 1; i < history.length; i += 1) {
        const next = asRecord(history[i]);
        if (next?.role === 'tool' && (ids.size === 0 || ids.has(String(next.toolCallId ?? ''))))
          group.push(history[i]);
        else break;
      }
      groups.push(group);
      continue;
    }
    groups.push([msg]);
    i += 1;
  }
  return groups;
}

export function planAcpChunkedSeedReplay(
  rendered: BuiltNativeAgySegments,
  defusedSingleBytes: number,
  options: PrepareAcpPromptPayloadOptions,
  images: readonly AgyInputImage[],
  baselineSlashCommands: Iterable<string>,
): PreparedAcpPromptPayload {
  const maxReplayBytes = options.maxChunkedReplayBytes ?? ACP_CHUNKED_REPLAY_MAX_BYTES;
  const optMax = options.maxTransferBytes ?? ACP_SINGLE_PROMPT_SAFE_BYTES;
  const chunkSafe = Math.min(
    options.chunkedReplayChunkSafeBytes ?? ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES,
    optMax,
  );
  const maxSeeds = options.maxSeedChunks ?? ACP_CHUNKED_REPLAY_MAX_SEED_CHUNKS;
  const finalSafe = Math.min(optMax, Math.max(chunkSafe, ACP_SINGLE_PROMPT_SAFE_BYTES));
  const transferErr = () => new AntigravityAcpInputTransferError(defusedSingleBytes);
  if (defusedSingleBytes > maxReplayBytes || chunkSafe < 4_096 || maxSeeds < 1) throw transferErr();

  const meas = (segs: readonly string[]): number =>
    utf8SegmentsBytes(segs.map((seg) => defuseSlashCommands(seg, baselineSlashCommands)));
  const directive = resolveAgyToolIsolationDirective({
    closureTools: options.closureTools,
    structured: options.structured,
    hasInputMediaTool: false,
  });
  const suffixLine = `${directive ? `\n${directive}` : ''}${options.structured ? '\nReturn the final result with the finish tool and supplied schema.' : ''}`;
  const fin = (
    tail: readonly unknown[],
    totalSeeds: number,
    split?: { totalParts: number; text: string; imgs?: readonly Record<string, unknown>[] },
  ): string[] => [
    split
      ? `[Context Seed Complete (${totalSeeds}/${totalSeeds} loaded)] All prior parts (1..${split.totalParts - 1}) of the current user request and any preloaded Closure system instructions/history were delivered verbatim in Context Seeds 1..${totalSeeds} above. Respond based on the complete combined request below.${suffixLine}`
      : `[Context Seed Complete (${totalSeeds}/${totalSeeds} loaded)] Apply the preloaded Closure system instructions, tool-isolation rules, and committed history from Context Seeds 1..${totalSeeds} above, followed by the remaining history and current request below.${suffixLine}`,
    ...(tail.length > 0 ? [`${ACP_FULL_HISTORY_PREFIX}${JSON.stringify(tail)}`] : []),
    split
      ? `Closure current user request (Part ${split.totalParts}/${split.totalParts} — final part):\n${split.text}${split.imgs?.length ? `\nAttached image descriptors (JSON):\n${JSON.stringify(split.imgs)}` : ''}`
      : rendered.currentSegment,
    ...(rendered.mediaSegment ? [rendered.mediaSegment] : []),
  ];
  const seed = (
    idx: number,
    total: number,
    hasSys: boolean,
    msgs: readonly unknown[],
    part?: { index: number; total: number; text: string },
  ): string[] => [
    hasSys
      ? `[Context Seed ${idx}/${total}] Preloading Closure system instructions and committed context chunk ${idx} of ${total}. Absorb this context silently. Do NOT answer any prior requests and do NOT call ANY tools (neither MCP nor built-in). Reply ONLY with: OK`
      : `[Context Seed ${idx}/${total}] Continuing Closure committed context chunk ${idx} of ${total}. Absorb this context silently. Do NOT answer yet and do NOT call ANY tools (neither MCP nor built-in). Reply ONLY with: OK`,
    ...(hasSys ? [rendered.systemSegment] : []),
    ...(msgs.length > 0 ? [`${ACP_FULL_HISTORY_PREFIX}${JSON.stringify(msgs)}`] : []),
    ...(part
      ? [
          `Closure current user request (Part ${part.index}/${part.total} — continued below):\n${part.text}`,
        ]
      : []),
  ];

  if (meas(seed(1, maxSeeds, true, [])) > chunkSafe) throw transferErr();

  const groups = groupAtomicHistoryMessages(rendered.fittedHistory);
  const currentPayload = extractSplittableCurrentUserPayload(rendered.currentSegment);
  const currentText = currentPayload?.text ?? null;
  const currentImages = currentPayload?.imageDescriptors ?? [];
  const seedSpecs: Array<{ chunkMessages: unknown[]; currentSlice?: string }> = [];
  let cursor = 0,
    currentOffset = 0,
    finalTailMessages: unknown[] | undefined,
    finalCurrentSlice: string | undefined;

  for (let i = 1; i <= maxSeeds; i++) {
    const hasSys = i === 1;
    const chunkMessages: unknown[] = [];
    let packedAny = false;
    while (cursor < groups.length) {
      const candidate = [...chunkMessages, ...groups[cursor]!];
      if (meas(seed(i, maxSeeds, hasSys, candidate)) <= chunkSafe) {
        chunkMessages.push(...groups[cursor]!);
        cursor += 1;
        packedAny = true;
      } else {
        const hist =
          chunkMessages.length === 0 && groups[cursor]!.length === 1
            ? extractSplittableUserPayload(groups[cursor]![0])
            : null;
        if (hist !== null) {
          const base = hist.meta ? { role: 'user', ...hist.meta } : { role: 'user' };
          const cut = takeLosslessMarkdownSlice(hist.text, 0, chunkSafe, (s) =>
            meas(seed(i, maxSeeds, hasSys, [{ ...base, content: s }])),
          );
          if (cut > 0 && cut < hist.text.length) {
            chunkMessages.push({ ...base, content: hist.text.slice(0, cut) });
            const rest = hist.text.slice(cut);
            groups[cursor] = [
              hist.imageDescriptors.length > 0
                ? { ...base, content: rest, parts: hist.imageDescriptors }
                : { ...base, content: rest },
            ];
            packedAny = true;
          }
        }
        break;
      }
    }

    const remaining = groups.slice(cursor).flat();
    if (currentOffset === 0 && meas(fin(remaining, i)) <= finalSafe) {
      seedSpecs.push({ chunkMessages });
      finalTailMessages = remaining;
      break;
    }

    if (cursor === groups.length) {
      if (currentText === null) throw transferErr();
      let cut = takeLosslessMarkdownSlice(currentText, currentOffset, chunkSafe, (s) =>
        meas(
          seed(i, maxSeeds, hasSys, chunkMessages, {
            index: maxSeeds,
            total: maxSeeds + 1,
            text: s,
          }),
        ),
      );
      if (cut >= currentText.length) {
        cut = snapOffLowSurrogate(
          currentText,
          currentOffset + Math.floor((currentText.length - currentOffset) * 0.5),
        );
      }
      if (cut <= currentOffset || cut >= currentText.length) {
        if (!hasSys && !packedAny) throw transferErr();
        seedSpecs.push({ chunkMessages });
        continue;
      }
      seedSpecs.push({ chunkMessages, currentSlice: currentText.slice(currentOffset, cut) });
      currentOffset = cut;
      const tailSlice = currentText.slice(currentOffset);
      const totalParts = seedSpecs.filter((s) => s.currentSlice !== undefined).length + 1;
      if (
        meas(fin([], seedSpecs.length, { totalParts, text: tailSlice, imgs: currentImages })) <=
        finalSafe
      ) {
        finalTailMessages = [];
        finalCurrentSlice = tailSlice;
        break;
      }
      continue;
    }

    if (!hasSys && !packedAny) throw transferErr();
    seedSpecs.push({ chunkMessages });
  }

  if (finalTailMessages === undefined) throw transferErr();
  const totalSeeds = seedSpecs.length;
  const totalParts =
    finalCurrentSlice !== undefined
      ? seedSpecs.filter((s) => s.currentSlice !== undefined).length + 1
      : 0;
  let partSeq = 0;
  const seedRounds = seedSpecs.map((spec, idx) =>
    seed(
      idx + 1,
      totalSeeds,
      idx === 0,
      spec.chunkMessages,
      spec.currentSlice !== undefined
        ? { index: ++partSeq, total: totalParts, text: spec.currentSlice }
        : undefined,
    ),
  );
  const finalSegments = fin(
    finalTailMessages,
    totalSeeds,
    finalCurrentSlice !== undefined
      ? { totalParts, text: finalCurrentSlice, imgs: currentImages }
      : undefined,
  );

  let totalTextBytes = 0;
  for (const roundSegments of seedRounds) {
    const bytes = meas(roundSegments);
    if (bytes > chunkSafe) throw transferErr();
    totalTextBytes += bytes;
  }
  const finalBytes = meas(finalSegments);
  const finalMaxBytes = finalBytes <= chunkSafe ? chunkSafe : finalSafe;
  if (finalBytes > finalMaxBytes) throw transferErr();
  return {
    mode: 'full',
    textSegments: finalSegments,
    images,
    hasImages: images.length > 0,
    totalTextBytes: totalTextBytes + finalBytes,
    maxTransferBytes: finalMaxBytes,
    foldedToolCount: rendered.foldedToolCount,
    seedRounds,
    maxSeedChunkBytes: chunkSafe,
  };
}

export function tryPlanAcpChunkedSeedReplay(
  ...args: Parameters<typeof planAcpChunkedSeedReplay>
): PreparedAcpPromptPayload | null {
  try {
    return planAcpChunkedSeedReplay(...args);
  } catch (error) {
    if (error instanceof AntigravityAcpInputTransferError) return null;
    throw error;
  }
}

export function finalizeAcpSeedRoundBlocks(
  seedSegments: readonly string[],
  slashCommands: Iterable<string> = DEFAULT_SLASH_COMMAND_SET,
  maxChunkBytes: number = ACP_CHUNKED_REPLAY_CHUNK_SAFE_BYTES,
  maxTextBlockBytes: number = ACP_MAX_TEXT_BLOCK_BYTES,
): ContentBlock[] {
  const cmds = Array.from(slashCommands);
  const defused = seedSegments.map((s) => defuseSlashCommands(s, cmds));
  assertQualifiedAcpInputTransfer(defused, maxChunkBytes);
  return defused.flatMap((s) => splitUtf8TextBlocks(s, maxTextBlockBytes));
}
