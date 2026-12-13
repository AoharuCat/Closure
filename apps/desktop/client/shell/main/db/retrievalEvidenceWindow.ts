import { sanitizeFtsTerm } from './closureRetrieval';

/**
 * A contiguous original-text preview around the first literal FTS phrase.
 * The existing cap counts source UTF-16 units; ellipses mark omitted sides.
 * A semantic-only hit has no located phrase and keeps the bounded head preview.
 * This does not qualify a source revision or create an absolute source anchor.
 */
export function retrievalEvidenceWindow(text: string, query: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;

  const term = sanitizeFtsTerm(query);
  const phrase = term?.slice(1, -1);
  // Unicode regexp indices refer to the original string even when case folding
  // changes string length (e.g. U+0130); lowercasing the whole body would not.
  const literal = phrase?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = literal ? new RegExp(literal, 'iu').exec(text) : null;
  const context = match === null ? 0 : Math.max(0, Math.floor((maxChars - match[0].length) / 2));
  let start =
    match === null ? 0 : Math.min(text.length - maxChars, Math.max(0, match.index - context));
  let end = Math.min(text.length, start + maxChars);

  // Round inward at a surrogate pair; never emit half an original character.
  const splitsPair = (offset: number): boolean =>
    offset > 0 &&
    offset < text.length &&
    text.charCodeAt(offset - 1) >= 0xd800 &&
    text.charCodeAt(offset - 1) <= 0xdbff &&
    text.charCodeAt(offset) >= 0xdc00 &&
    text.charCodeAt(offset) <= 0xdfff;
  if (splitsPair(start)) start += 1;
  if (splitsPair(end)) end -= 1;

  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}
