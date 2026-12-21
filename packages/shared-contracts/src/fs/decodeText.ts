/**
 * Encoding detection for reading user text files (.md / .txt).
 *
 * Orison Space is a Chinese novel editor: imported .txt files are commonly
 * saved as GBK on Windows, not UTF-8. Reading those bytes blindly as UTF-8
 * produces mojibake. This module sniffs the encoding and decodes to a clean
 * UTF-8 JS string.
 *
 * No third-party dependency is needed: Node's built-in WHATWG `TextDecoder`
 * (backed by ICU) supports 'utf-8', 'utf-16le', 'utf-16be' and 'gbk' labels,
 * so detection is done purely with built-ins.
 *
 * Newlines are normalized to LF on read — the editor works in LF internally,
 * and writes are LF + UTF-8 — so a read/write round-trip is stable.
 */

/** Normalize CRLF and lone CR to LF (editor uses LF everywhere). */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Detect BOM-less UTF-16 by NUL-byte distribution. UTF-16 encodes ASCII-range
 * characters as a significant byte + a 0x00 byte, so a UTF-16LE text has NULs
 * concentrated at odd offsets and UTF-16BE at even offsets. A high ratio of NULs
 * on one parity (and few on the other) is a strong UTF-16 signal — far more
 * reliable than letting a NUL-laden buffer fall through to GBK (which decodes
 * NULs happily and yields mojibake). Returns the decoder label or null.
 */
function sniffBomlessUtf16(buffer: Buffer): 'utf-16le' | 'utf-16be' | null {
  const sample = Math.min(buffer.length, 4096);
  if (sample < 4) return null;
  let evenNul = 0;
  let oddNul = 0;
  for (let i = 0; i < sample; i++) {
    if (buffer[i] === 0x00) {
      if (i % 2 === 0) evenNul++;
      else oddNul++;
    }
  }
  const pairs = Math.floor(sample / 2);
  // LE: NULs at odd offsets; BE: NULs at even offsets. Require the dominant
  // parity to cover most code units and the other parity to be near-zero.
  if (oddNul > pairs * 0.6 && evenNul < pairs * 0.1) return 'utf-16le';
  if (evenNul > pairs * 0.6 && oddNul < pairs * 0.1) return 'utf-16be';
  return null;
}

export type DecodedTextEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'gb18030';

export interface DecodedTextResult {
  text: string;
  encoding: DecodedTextEncoding;
  replacementCharRatio: number;
  /** True when decoded text contains excessive C0 control chars/NUL or GB18030 PUA garbage. */
  binarySuspect: boolean;
}

/** Count U+FFFD replacement characters in an already-decoded JS string. */
export function countReplacementCharRatio(text: string): number {
  if (text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0xfffd) count += 1;
  }
  return count / text.length;
}

/** Detect binary/mojibake masquerading as valid text (especially after GB18030 fallback). */
export function isBinarySuspectText(text: string, encoding: DecodedTextEncoding): boolean {
  if (text.length === 0) return false;
  let ctrlCount = 0;
  let puaCount = 0;
  let hasNul = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x00) {
      hasNul = true;
      ctrlCount += 1;
    } else if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      ctrlCount += 1;
    } else if (encoding === 'gb18030' && code >= 0xe000 && code <= 0xf8ff) {
      puaCount += 1;
    }
  }
  if (ctrlCount / text.length > 0.01) return true;
  if (encoding === 'gb18030' && (hasNul || puaCount / text.length > 0.05)) return true;
  return false;
}

function makeDecodedResult(text: string, encoding: DecodedTextEncoding): DecodedTextResult {
  const normalized = normalizeNewlines(text);
  return {
    text: normalized,
    encoding,
    replacementCharRatio: countReplacementCharRatio(normalized),
    binarySuspect: isBinarySuspectText(normalized, encoding),
  };
}

/**
 * Decode a raw file buffer into a UTF-8 JS string along with detected encoding
 * and post-decode U+FFFD replacement ratio.
 *
 * Detection order:
 *   1. UTF-8 BOM (EF BB BF)      → strip BOM, decode as UTF-8.
 *   2. UTF-16 LE BOM (FF FE)     → strip BOM, decode as UTF-16 LE.
 *   3. UTF-16 BE BOM (FE FF)     → strip BOM, decode as UTF-16 BE.
 *   4. No BOM, NUL pattern looks like UTF-16 → decode as UTF-16 LE/BE.
 *   5. No BOM, strict UTF-8 OK   → decode as UTF-8.
 *   6. No BOM, strict UTF-8 fails (illegal byte sequence) → decode as GB18030.
 */
export function decodeFileToUtf8WithMeta(buffer: Buffer): DecodedTextResult {
  if (buffer.length === 0) {
    return { text: '', encoding: 'utf-8', replacementCharRatio: 0, binarySuspect: false };
  }

  // 1. UTF-8 BOM
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return makeDecodedResult(new TextDecoder('utf-8').decode(buffer.subarray(3)), 'utf-8-bom');
  }

  // 2. UTF-16 LE BOM
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return makeDecodedResult(new TextDecoder('utf-16le').decode(buffer.subarray(2)), 'utf-16le');
  }

  // 3. UTF-16 BE BOM
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return makeDecodedResult(new TextDecoder('utf-16be').decode(buffer.subarray(2)), 'utf-16be');
  }

  // 4. No BOM but NUL distribution looks like UTF-16 (e.g. Windows Notepad
  //    "Unicode" saved without BOM). Decode before the UTF-8/GB18030 fallback.
  const utf16 = sniffBomlessUtf16(buffer);
  if (utf16) {
    return makeDecodedResult(new TextDecoder(utf16).decode(buffer), utf16);
  }

  // 5. No BOM: try strict UTF-8. Pure ASCII and valid UTF-8 stay UTF-8.
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return makeDecodedResult(text, 'utf-8');
  } catch {
    // 6. Illegal UTF-8 byte sequence → decode as GB18030 (strict superset of GBK).
    let decoded: string;
    try {
      decoded = new TextDecoder('gb18030').decode(buffer);
    } catch {
      decoded = new TextDecoder('gbk').decode(buffer);
    }
    return makeDecodedResult(decoded, 'gb18030');
  }
}

/** Decode a raw file buffer into a normalized LF UTF-8 string. */
export function decodeFileToUtf8(buffer: Buffer): string {
  return decodeFileToUtf8WithMeta(buffer).text;
}
