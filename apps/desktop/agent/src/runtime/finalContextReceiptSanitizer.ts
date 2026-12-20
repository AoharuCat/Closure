import type { ContextDeliveryBlockReceipt, ContextDeliveryReceipt } from './contextDeliveryReceipt';

export type InspectorTextRedactor = (input: string) => {
  readonly text: string;
  readonly redactionCount: number;
};
export type InspectorSecretLeakAsserter = (text: string) => void;
export interface SanitizedDeliveryReceiptResult {
  readonly receipt: ContextDeliveryReceipt;
  readonly redactionCount: number;
}
type BlockWithOptionalPreview = ContextDeliveryBlockReceipt & { readonly preview?: string };

const REDACTED_MARKER = '[REDACTED_SECRET]';
const MAX_BLOCK_PREVIEW_CHARS = 320;

/** Clip a redacted string to `maxChars` without bisecting `[REDACTED_SECRET]` or UTF-16 surrogates. */
export function clipRedactedSafely(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  const searchFrom = Math.max(0, cut - REDACTED_MARKER.length + 1);
  const markerStart = text.indexOf(REDACTED_MARKER, searchFrom);
  if (markerStart !== -1 && markerStart < cut && markerStart + REDACTED_MARKER.length > cut) {
    cut = markerStart;
  }
  if (cut > 0) {
    const prevCode = text.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) cut -= 1;
  }
  return `${text.slice(0, cut)}…[truncated]`;
}

/** Redact, assert zero secret leaks, and deeply freeze a `ContextDeliveryReceipt`. */
export function sanitizeAndFreezeDeliveryReceipt(
  receipt: ContextDeliveryReceipt,
  redact: InspectorTextRedactor,
  assertClean: InspectorSecretLeakAsserter,
): SanitizedDeliveryReceiptResult {
  let redactionCount = 0;
  const cleanStr = (value: string): string => {
    const res = redact(value);
    assertClean(res.text);
    redactionCount += res.redactionCount;
    return res.text;
  };
  const blocks = Object.freeze(
    receipt.blocks.map((rawBlock) => {
      const block = rawBlock as BlockWithOptionalPreview;
      const blockId = cleanStr(block.blockId);
      const reason = typeof block.reason === 'string' ? cleanStr(block.reason) : undefined;
      let preview: string | undefined;
      if (typeof block.preview === 'string') {
        preview = clipRedactedSafely(cleanStr(block.preview), MAX_BLOCK_PREVIEW_CHARS);
        assertClean(preview);
      }
      return Object.freeze({
        blockId,
        status: block.status,
        required: block.required,
        estimatedTokens: block.estimatedTokens,
        charLength: block.charLength,
        ...(reason !== undefined ? { reason } : {}),
        ...(preview !== undefined ? { preview } : {}),
      });
    }),
  );
  return {
    receipt: Object.freeze({
      schemaVersion: receipt.schemaVersion,
      episodeId: cleanStr(receipt.episodeId),
      effectiveEpisodeIds: Object.freeze(receipt.effectiveEpisodeIds.map(cleanStr)),
      totalEstimatedTokens: receipt.totalEstimatedTokens,
      selectedCount: receipt.selectedCount,
      compressedCount: receipt.compressedCount,
      droppedCount: receipt.droppedCount,
      missingRequiredCount: receipt.missingRequiredCount,
      mutedClosureSlots: Object.freeze(receipt.mutedClosureSlots.map(cleanStr)),
      blocks,
    }),
    redactionCount,
  };
}
