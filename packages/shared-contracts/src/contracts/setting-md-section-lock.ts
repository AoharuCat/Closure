export const BLIND_REF_TOKEN_PREFIX = '[[CLOSURE_LOCKED_REF:';
export const BLIND_REF_TOKEN_SUFFIX = ']]';
export const SETTING_MD_LOCK_OPEN_MARKER = '<!-- CLOSURE_LOCKED -->';
export const SETTING_MD_LOCK_CLOSE_MARKER = '<!-- /CLOSURE_LOCKED -->';
export const SETTING_MD_HEADING_LOCK_MARKER = '<!-- closure_locked -->';

export type LockedSegmentKind =
  'comment_fence' | 'heading_section' | 'whole_doc_frontmatter' | 'inline_author_only';

export interface LockedSegmentSpan {
  readonly index: number;
  readonly kind: LockedSegmentKind;
  readonly start: number;
  readonly end: number;
  readonly rawText: string;
}

export interface MaskedTokenSpan {
  readonly token: string;
  readonly from: number;
  readonly to: number;
}

/** Immutable opaque session handle; raw locked text lives solely in the module-private WeakMap. */
export interface BlindRefVaultHandle {
  readonly docId: string;
  readonly tokenCount: number;
  readonly frontmatterEnd: number;
  readonly writableCharCount: number;
  readonly maskedDocument: string;
  readonly maskedTokenSpans: readonly MaskedTokenSpan[];
  readonly baselineNormalizedSha256Hint?: string;
}

export type BlindRefRestoreErrorCode =
  | 'vault_handle_invalid'
  | 'token_deleted'
  | 'token_duplicated'
  | 'token_reordered'
  | 'token_forged_or_tampered'
  | 'token_fragment_corrupted'
  | 'locked_boundary_tampered'
  | 'injected_lock_or_restricted_marker';

export type BlindRefRestoreResult =
  | { readonly ok: true; readonly restoredDocument: string; readonly verifiedTokenCount: number }
  | { readonly ok: false; readonly code: BlindRefRestoreErrorCode; readonly reason: string };

interface BlindRefVaultRecord {
  readonly originalNormalized: string;
  readonly frontmatterEnd: number;
  readonly wholeDocLockedOption: boolean | undefined;
  readonly segments: readonly LockedSegmentSpan[];
  readonly orderedTokens: readonly string[];
  readonly tokenToRaw: ReadonlyMap<string, string>;
  readonly preExistingMarkerCount: number;
  readonly preExistingRestrictedMarkerCount: number;
}

type FenceState = { char: '`' | '~'; len: number } | null;
type LineSlice = { readonly text: string; readonly start: number; readonly end: number };
type ActiveBlock =
  | { kind: 'heading_section'; start: number; level: number; lockDepth: number }
  | { kind: 'comment_fence' | 'inline_author_only'; pair: RegExp; start: number; depth: number };

const BLIND_REF_VAULT = new WeakMap<BlindRefVaultHandle, BlindRefVaultRecord>();
const FM_OPEN_RE = /^(?:[ \t]*\r?\n)*---[ \t]*\r?\n/;
const FM_CLOSE_RE = /^---[ \t]*(?:\r?\n|$)/m;
const FM_LOCKED_RE =
  /^[ \t]*(?:locked[ \t]*:[ \t]*['"]?true['"]?|(?:ai_editable|aiEditable)[ \t]*:[ \t]*['"]?false['"]?)(?:[ \t]+#.*)?[ \t]*$/im;
const CODE_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^(#{1,6})(?:\s|$)/;
const HEADING_LOCK_RE = /^(#{1,6})\s+.+?<!--\s*(?:closure_)?lock(?:ed)?\s*-->[ \t]*$/i;

const LOCK_OPEN = '<!--\\s*(?:CLOSURE_)?LOCKED(?:\\s*[:：](?:(?!-->)[^\\r\\n]){0,64})?\\s*-->';
const LOCK_CLOSE = '<!--\\s*\\/\\s*(?:CLOSURE_)?LOCKED\\s*-->';
const mkPair = (o: string, c: string): RegExp => new RegExp(`(${o})|(${c})`, 'gi');
const LOCK_PAIR_RE = mkPair(LOCK_OPEN, LOCK_CLOSE);
const BLOCK_FAMILIES = [
  ['comment_fence', LOCK_OPEN, LOCK_PAIR_RE],
  [
    'inline_author_only',
    '<!--\\s*AUTHOR_ONLY\\s*-->',
    mkPair('<!--\\s*AUTHOR_ONLY\\s*-->', '<!--\\s*\\/\\s*AUTHOR_ONLY\\s*-->'),
  ],
  [
    'inline_author_only',
    '<\\s*author_only\\b[^>]*>',
    mkPair('<\\s*author_only\\b[^>]*>', '<\\s*\\/\\s*author_only\\s*>'),
  ],
  [
    'inline_author_only',
    '\\[\\s*AUTHOR_ONLY\\s*\\]',
    mkPair('\\[\\s*AUTHOR_ONLY\\s*\\]', '\\[\\s*\\/\\s*AUTHOR_ONLY\\s*\\]'),
  ],
] as const;

const ANY_BLOCK_OPEN_RE = new RegExp(BLOCK_FAMILIES.map((f) => `(${f[1]})`).join('|'), 'gi');
const LOCK_MARKER_STRIP_RE = new RegExp(
  `${LOCK_OPEN}|${LOCK_CLOSE}|<!--\\s*(?:closure_)?lock(?:ed)?\\s*-->`,
  'gi',
);
const LOCK_OR_RESTRICTED_MARKER_RE = new RegExp(
  [
    LOCK_OPEN,
    LOCK_CLOSE,
    '<!--\\s*(?:closure_)?lock(?:ed)?\\s*-->',
    '<!--\\s*\\/?\\s*(?:AUTHOR_ONLY|ADULT_ONLY)\\s*-->',
    '<\\s*\\/?\\s*(?:author_only|adult_only)\\b[^>]*>',
    '\\[\\s*\\/?\\s*(?:AUTHOR_ONLY|ADULT_ONLY)\\s*\\]',
  ].join('|'),
  'gi',
);
const BRACKETED_TOKEN_RE = /\[\[CLOSURE_LOCKED_REF:[^\r\n\]]*\]\]/g;
const RESIDUAL_TOKEN_MARKER_RE = /CLOSURE_LOCKED_REF/gi;

const fail = (code: BlindRefRestoreErrorCode, reason: string): BlindRefRestoreResult => ({
  ok: false,
  code,
  reason,
});

function normalizeDoc(text: string): string {
  const noBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return noBom.includes('\r\n') ? noBom.replace(/\r\n/g, '\n') : noBom;
}

function generateCsprngNonceHex(): string {
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') {
    throw new Error('CSPRNG unavailable: globalThis.crypto.getRandomValues is required');
  }
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function splitLines(doc: string, from: number): LineSlice[] {
  const lines: LineSlice[] = [];
  for (let pos = from; pos < doc.length; ) {
    const nl = doc.indexOf('\n', pos);
    if (nl === -1) {
      lines.push({ text: doc.slice(pos), start: pos, end: doc.length });
      break;
    }
    const end = nl > pos && doc.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    lines.push({ text: doc.slice(pos, end), start: pos, end });
    pos = nl + 1;
  }
  return lines;
}

function detectFrontmatter(doc: string): { frontmatterEnd: number; frontmatterLocked: boolean } {
  const open = FM_OPEN_RE.exec(doc);
  if (!open) return { frontmatterEnd: 0, frontmatterLocked: false };
  const rest = doc.slice(open[0].length);
  const close = FM_CLOSE_RE.exec(rest);
  if (!close) return { frontmatterEnd: 0, frontmatterLocked: false };
  return {
    frontmatterEnd: open[0].length + close.index + close[0].length,
    frontmatterLocked: FM_LOCKED_RE.test(rest.slice(0, close.index)),
  };
}

function stepCodeFence(line: string, fence: FenceState): { next: FenceState; skip: boolean } {
  if (fence) {
    const closed = new RegExp(`^[ \\t]{0,3}${fence.char}{${fence.len},}[ \\t]*$`).test(line);
    return { next: closed ? null : fence, skip: true };
  }
  const m = CODE_FENCE_OPEN_RE.exec(line);
  if (!m) return { next: null, skip: false };
  const ch = m[1]![0] as '`' | '~';
  if (ch === '`' && (m[2] ?? '').includes('`')) return { next: null, skip: false };
  return { next: { char: ch, len: m[1]!.length }, skip: true };
}

function countRestrictedOutsideFences(text: string): number {
  let fence: FenceState = null;
  let total = 0;
  for (const line of splitLines(text, 0)) {
    const step = stepCodeFence(line.text, fence);
    fence = step.next;
    if (!step.skip) total += line.text.match(LOCK_OR_RESTRICTED_MARKER_RE)?.length ?? 0;
  }
  return total;
}

export function hasBlindRefTokenReference(text: string): boolean {
  RESIDUAL_TOKEN_MARKER_RE.lastIndex = 0;
  return RESIDUAL_TOKEN_MARKER_RE.test(text);
}

export function containsLockOrRestrictedMarker(text: string): boolean {
  LOCK_OR_RESTRICTED_MARKER_RE.lastIndex = 0;
  return LOCK_OR_RESTRICTED_MARKER_RE.test(text);
}

export function parseSettingMdLockedSegments(
  normalizedDoc: string,
  options?: { readonly wholeDocLocked?: boolean },
): { readonly frontmatterEnd: number; readonly segments: readonly LockedSegmentSpan[] } {
  const { frontmatterEnd, frontmatterLocked } = detectFrontmatter(normalizedDoc);
  const segments: LockedSegmentSpan[] = [];
  const push = (kind: LockedSegmentKind, start: number, end: number): void => {
    segments.push({
      index: segments.length,
      kind,
      start,
      end,
      rawText: normalizedDoc.slice(start, end),
    });
  };
  if (options?.wholeDocLocked === true || frontmatterLocked) {
    if (frontmatterEnd < normalizedDoc.length)
      push('whole_doc_frontmatter', frontmatterEnd, normalizedDoc.length);
    return { frontmatterEnd, segments };
  }

  const lines = splitLines(normalizedDoc, frontmatterEnd);
  let fence: FenceState = null;
  let active: ActiveBlock | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const step = stepCodeFence(line.text, fence);
    fence = step.next;
    if (step.skip) continue;

    if (active?.kind === 'heading_section') {
      const heading = ATX_HEADING_RE.exec(line.text);
      if (heading && active.lockDepth === 0 && heading[1]!.length <= active.level) {
        push('heading_section', active.start, i > 0 ? lines[i - 1]!.end : line.start);
        active = null;
      } else {
        LOCK_PAIR_RE.lastIndex = 0;
        for (let m = LOCK_PAIR_RE.exec(line.text); m; m = LOCK_PAIR_RE.exec(line.text)) {
          if (m[1]) active.lockDepth += 1;
          else if (active.lockDepth > 0) active.lockDepth -= 1;
        }
        continue;
      }
    }

    if (!active) {
      const m = HEADING_LOCK_RE.exec(line.text);
      if (m) {
        active = { kind: 'heading_section', start: line.start, level: m[1]!.length, lockDepth: 0 };
        continue;
      }
    }

    for (let col = 0; col <= line.text.length; ) {
      if (!active) {
        ANY_BLOCK_OPEN_RE.lastIndex = col;
        const m = ANY_BLOCK_OPEN_RE.exec(line.text);
        if (!m) break;
        const spec = BLOCK_FAMILIES.find((_, idx) => m[idx + 1] !== undefined) ?? BLOCK_FAMILIES[0];
        active = { kind: spec[0], pair: spec[2], start: line.start + m.index, depth: 1 };
        col = m.index + m[0].length;
        continue;
      }
      active.pair.lastIndex = col;
      const m = active.pair.exec(line.text);
      if (!m) break;
      col = m.index + m[0].length;
      if (m[1]) active.depth += 1;
      else if (--active.depth === 0) {
        push(active.kind, active.start, line.start + col);
        active = null;
      }
    }
  }

  // Fail-Closed: unclosed lock / author_only blocks extend to EOF.
  if (active) push(active.kind, active.start, normalizedDoc.length);
  return { frontmatterEnd, segments };
}

export function sealSettingMdLockedSections(
  rawDocument: string,
  options: { readonly docId: string; readonly wholeDocLocked?: boolean },
): BlindRefVaultHandle {
  const normalized = normalizeDoc(rawDocument);
  const { frontmatterEnd, segments } = parseSettingMdLockedSegments(normalized, {
    wholeDocLocked: options.wholeDocLocked,
  });
  const nonce = generateCsprngNonceHex();
  const orderedTokens: string[] = [];
  const tokenToRaw = new Map<string, string>();
  const spans: MaskedTokenSpan[] = [];
  const maskedParts: string[] = frontmatterEnd > 0 ? [normalized.slice(0, frontmatterEnd)] : [];
  const writableParts: string[] = [];

  let cursor = frontmatterEnd;
  let maskedLen = frontmatterEnd;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.start > cursor) {
      const slice = normalized.slice(cursor, seg.start);
      maskedParts.push(slice);
      writableParts.push(slice);
      maskedLen += slice.length;
    }
    const token = `${BLIND_REF_TOKEN_PREFIX}${nonce}:${i}${BLIND_REF_TOKEN_SUFFIX}`;
    orderedTokens.push(token);
    tokenToRaw.set(token, seg.rawText);
    spans.push(Object.freeze({ token, from: maskedLen, to: maskedLen + token.length }));
    maskedParts.push(token);
    maskedLen += token.length;
    cursor = seg.end;
  }
  if (cursor < normalized.length) {
    const tail = normalized.slice(cursor);
    maskedParts.push(tail);
    writableParts.push(tail);
  }

  const maskedDocument = maskedParts.join('');
  const writableText = writableParts.join('');
  const handle: BlindRefVaultHandle = Object.freeze({
    docId: options.docId,
    tokenCount: orderedTokens.length,
    frontmatterEnd,
    writableCharCount: writableText.trim().length === 0 ? 0 : writableText.length,
    maskedDocument,
    maskedTokenSpans: Object.freeze(spans),
  });
  BLIND_REF_VAULT.set(handle, {
    originalNormalized: normalized,
    frontmatterEnd,
    wholeDocLockedOption: options.wholeDocLocked,
    segments,
    orderedTokens,
    tokenToRaw,
    preExistingMarkerCount: writableText.match(RESIDUAL_TOKEN_MARKER_RE)?.length ?? 0,
    preExistingRestrictedMarkerCount: countRestrictedOutsideFences(writableText),
  });
  return handle;
}

/** Verifies an upstream vault handle belongs to this vault and matches the exact normalized document. */
export function verifyBlindRefHandleMatchesDocument(
  handle: BlindRefVaultHandle,
  rawDoc: string,
): boolean {
  const record = BLIND_REF_VAULT.get(handle);
  return record !== undefined && record.originalNormalized === normalizeDoc(rawDoc);
}

/** Strips pure LOCKED comment markers for indexing while preserving locked prose and code blocks. */
export function stripSettingMdLockMarkersForIndex(bodyText: string): string {
  const out: string[] = [];
  let fence: FenceState = null;
  for (const line of splitLines(normalizeDoc(bodyText), 0)) {
    const step = stepCodeFence(line.text, fence);
    fence = step.next;
    LOCK_MARKER_STRIP_RE.lastIndex = 0;
    if (step.skip || !LOCK_MARKER_STRIP_RE.test(line.text)) {
      out.push(line.text);
      continue;
    }
    const stripped = line.text.replace(LOCK_MARKER_STRIP_RE, '');
    if (stripped.trim().length > 0) out.push(stripped.replace(/[ \t]+$/g, ''));
  }
  return out.join('\n');
}

export function restoreBlindRefTokens(
  handle: BlindRefVaultHandle,
  candidateMaskedDocument: string,
): BlindRefRestoreResult {
  const record = BLIND_REF_VAULT.get(handle);
  if (!record) return fail('vault_handle_invalid', 'Blind-reference vault handle is invalid');

  const candidate = normalizeDoc(candidateMaskedDocument);
  const matched: Array<{ token: string; start: number; end: number }> = [];
  const seen = new Set<string>();
  BRACKETED_TOKEN_RE.lastIndex = 0;
  for (let m = BRACKETED_TOKEN_RE.exec(candidate); m; m = BRACKETED_TOKEN_RE.exec(candidate)) {
    const token = m[0];
    if (!record.tokenToRaw.has(token))
      return fail('token_forged_or_tampered', `Forged token: ${token}`);
    if (seen.has(token)) return fail('token_duplicated', `Duplicate token: ${token}`);
    seen.add(token);
    matched.push({ token, start: m.index, end: m.index + token.length });
  }

  const outsideParts: string[] = [];
  const restoredParts: string[] = [];
  let cursor = 0;
  for (const span of matched) {
    if (span.start > cursor) {
      const slice = candidate.slice(cursor, span.start);
      outsideParts.push(slice);
      restoredParts.push(slice);
    }
    restoredParts.push(record.tokenToRaw.get(span.token)!);
    cursor = span.end;
  }
  if (cursor < candidate.length) {
    const tail = candidate.slice(cursor);
    outsideParts.push(tail);
    restoredParts.push(tail);
  }

  const outside = outsideParts.join('');
  if ((outside.match(RESIDUAL_TOKEN_MARKER_RE)?.length ?? 0) > record.preExistingMarkerCount) {
    return fail('token_fragment_corrupted', 'Corrupted blind-reference token fragment detected');
  }
  if (matched.length < record.orderedTokens.length) {
    const missing = record.orderedTokens.find((t) => !seen.has(t)) ?? 'unknown';
    return fail('token_deleted', `Locked token deleted: ${missing}`);
  }
  for (let i = 0; i < record.orderedTokens.length; i += 1) {
    if (matched[i]!.token !== record.orderedTokens[i]) {
      return fail('token_reordered', `Locked token order changed at #${i}`);
    }
  }

  const restoredDocument = restoredParts.join('');
  const reparsed = parseSettingMdLockedSegments(restoredDocument, {
    wholeDocLocked: record.wholeDocLockedOption,
  });
  if (record.frontmatterEnd > 0 && reparsed.frontmatterEnd !== record.frontmatterEnd) {
    return fail('locked_boundary_tampered', 'Frontmatter boundary changed during restoration');
  }
  let origIdx = 0;
  for (let j = 0; j < reparsed.segments.length && origIdx < record.segments.length; j += 1) {
    const a = record.segments[origIdx]!;
    const b = reparsed.segments[j]!;
    if (b.kind === a.kind && b.rawText === a.rawText) origIdx += 1;
  }
  if (origIdx !== record.segments.length) {
    return fail('locked_boundary_tampered', 'Locked segment boundary or content tampered');
  }
  if (reparsed.segments.length > record.segments.length) {
    return fail('injected_lock_or_restricted_marker', 'Injected new lock or restricted block');
  }
  const bodyOutside = record.frontmatterEnd > 0 ? outside.slice(record.frontmatterEnd) : outside;
  if (countRestrictedOutsideFences(bodyOutside) > record.preExistingRestrictedMarkerCount) {
    return fail('injected_lock_or_restricted_marker', 'Injected forbidden lock/restricted marker');
  }
  return { ok: true, restoredDocument, verifiedTokenCount: record.orderedTokens.length };
}
