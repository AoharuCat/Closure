import { parseJsonLoose } from '@closure/shared-contracts';

/**
 * Extract and parse a JSON object from an LLM response (masks reasoning blocks,
 * fences, and trailing commas). Returns `null` on missing braces, invalid JSON,
 * or non-object root.
 *
 * Extracted from `decon/deconLlmCore.ts` to break the `adaptiveDeconSplit <-> deconLlmCore`
 * import cycle.
 */
export function parseJsonObjectSlice(raw: string): Record<string, unknown> | null {
  return parseJsonLoose<Record<string, unknown>>(raw, { root: 'object' }) ?? null;
}
