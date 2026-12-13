import type { SelectionAnchor } from './attachment';
import { locateSelection } from './passage-splice';
import {
  normalizeSettingMdContent,
  type SettingMdAction,
  updateFrontmatter,
} from './setting-md-edit';
import {
  type BlindRefRestoreErrorCode,
  type BlindRefVaultHandle,
  containsLockOrRestrictedMarker,
  hasBlindRefTokenReference,
  restoreBlindRefTokens,
  sealSettingMdLockedSections,
  verifyBlindRefHandleMatchesDocument,
} from './setting-md-section-lock';

export const SURGICAL_PATCH_MAX_OLD_TEXT_CHARS = 256 as const;
export const SURGICAL_PATCH_MAX_COVERAGE_RATIO = 0.6 as const;
export const SURGICAL_PATCH_MIN_WRITABLE_CHARS_FOR_RATIO = 40 as const;
export const SURGICAL_PATCH_MAX_INSERTION_CHARS = 512 as const;
export const SURGICAL_PATCH_MAX_REPLACEMENT_EXPANSION_RATIO = 4 as const;
export const SURGICAL_PATCH_MAX_OPS_PER_DOC = 16 as const;

export type SurgicalGuardMode = 'strict' | 'lock_only';

export type SurgicalGuardErrorCode =
  | 'empty_ops'
  | 'too_many_ops'
  | 'create_file_on_existing_doc'
  | 'no_writable_content'
  | 'old_text_empty'
  | 'old_text_exceeds_256'
  | 'old_text_multiline_forbidden'
  | 'replacement_multiline_forbidden'
  | 'replacement_excessive_expansion'
  | 'insertion_exceeds_limit'
  | 'token_reference_forbidden'
  | 'injected_lock_or_restricted_marker'
  | 'frontmatter_span_forbidden'
  | 'locked_section_violation'
  | 'anchor_not_found'
  | 'anchor_ambiguous'
  | 'overlapping_patch_ranges'
  | 'coverage_ratio_exceeded'
  | BlindRefRestoreErrorCode;

export interface SurgicalGuardStats {
  readonly opCount: number;
  readonly writableCharCount: number;
  readonly replacedOrRemovedChars: number;
  readonly insertedChars: number;
  readonly coverageRatio: number;
  readonly verifiedLockedTokens: number;
}

export type SurgicalPatchApplyResult =
  | {
      readonly ok: true;
      readonly content: string;
      readonly appliedCount: number;
      readonly stats: SurgicalGuardStats;
    }
  | {
      readonly ok: false;
      readonly code: SurgicalGuardErrorCode;
      readonly reason: string;
      readonly failedIndex?: number;
    };

type SpanAction = Extract<SettingMdAction, { op: 'replace_span' | 'insert_after' | 'remove_span' }>;
type MetaAction = Extract<SettingMdAction, { op: 'update_meta' }>;

interface LocatedSpanOp {
  readonly actionIndex: number;
  readonly action: SpanAction;
  readonly from: number;
  readonly to: number;
}

const ALLOWED_UPDATE_META_KEYS = new Set(['op', 'type', 'tags', 'linked_entities']);

function fail(
  code: SurgicalGuardErrorCode,
  reason: string,
  failedIndex?: number,
): SurgicalPatchApplyResult {
  return failedIndex === undefined
    ? { ok: false, code, reason }
    : { ok: false, code, reason, failedIndex };
}

function collectActionStrings(action: SpanAction): readonly string[] {
  const fields: string[] = [action.anchor.quote];
  if (action.anchor.prefix !== undefined) fields.push(action.anchor.prefix);
  if (action.anchor.suffix !== undefined) fields.push(action.anchor.suffix);
  if (action.op === 'replace_span') fields.push(action.replacement);
  if (action.op === 'insert_after') fields.push(action.insertion);
  return fields;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function validateSpanStaticGuards(
  action: SpanAction,
  actionIndex: number,
  mode: SurgicalGuardMode,
): SurgicalPatchApplyResult | null {
  for (const value of collectActionStrings(action)) {
    if (hasBlindRefTokenReference(value)) {
      return fail(
        'token_reference_forbidden',
        'Patch text must not reference blind-reference lock tokens',
        actionIndex,
      );
    }
    if (containsLockOrRestrictedMarker(value)) {
      return fail(
        'injected_lock_or_restricted_marker',
        'Patch text must not contain lock or restricted-section markers',
        actionIndex,
      );
    }
  }

  const oldText = action.anchor.quote;
  if (oldText.length === 0) {
    return fail('old_text_empty', 'Anchor quote must not be empty', actionIndex);
  }

  if (mode !== 'strict') return null;

  if (oldText.length > SURGICAL_PATCH_MAX_OLD_TEXT_CHARS) {
    return fail(
      'old_text_exceeds_256',
      `Anchor quote length ${oldText.length} exceeds ${SURGICAL_PATCH_MAX_OLD_TEXT_CHARS} chars`,
      actionIndex,
    );
  }
  if (/[\r\n]/.test(oldText)) {
    return fail(
      'old_text_multiline_forbidden',
      'Anchor quote must be single-line in strict mode',
      actionIndex,
    );
  }

  if (action.op === 'replace_span') {
    if (/[\r\n]/.test(action.replacement)) {
      return fail(
        'replacement_multiline_forbidden',
        'replace_span replacement must be single-line in strict mode',
        actionIndex,
      );
    }
    const maxAllowed = Math.max(
      SURGICAL_PATCH_MAX_INSERTION_CHARS,
      oldText.length * SURGICAL_PATCH_MAX_REPLACEMENT_EXPANSION_RATIO,
    );
    if (action.replacement.length > maxAllowed) {
      return fail(
        'replacement_excessive_expansion',
        `Replacement length ${action.replacement.length} exceeds limit ${maxAllowed}`,
        actionIndex,
      );
    }
  } else if (action.op === 'insert_after') {
    const normalizedInsertion = action.insertion.replace(/\r\n/g, '\n');
    if (normalizedInsertion.includes('\r') || countNewlines(normalizedInsertion) > 2) {
      return fail(
        'replacement_multiline_forbidden',
        'insert_after allows at most 2 newlines (no multi-paragraph rewrite in strict mode)',
        actionIndex,
      );
    }
    const bodyWithoutLeadingNewlines = normalizedInsertion.replace(/^\n{1,2}/, '');
    if (bodyWithoutLeadingNewlines.length > SURGICAL_PATCH_MAX_INSERTION_CHARS) {
      return fail(
        'insertion_exceeds_limit',
        `Insertion body length ${bodyWithoutLeadingNewlines.length} exceeds ${SURGICAL_PATCH_MAX_INSERTION_CHARS} chars`,
        actionIndex,
      );
    }
  }

  return null;
}

function validateMetaAction(
  action: MetaAction,
  actionIndex: number,
): SurgicalPatchApplyResult | null {
  for (const key of Object.keys(action)) {
    if (!ALLOWED_UPDATE_META_KEYS.has(key)) {
      return fail(
        'frontmatter_span_forbidden',
        `update_meta cannot modify protected frontmatter key "${key}"`,
        actionIndex,
      );
    }
  }
  const scalarValues: string[] = [];
  if (action.type) scalarValues.push(action.type);
  if (action.tags) scalarValues.push(...action.tags);
  if (action.linked_entities) scalarValues.push(...action.linked_entities);
  for (const val of scalarValues) {
    if (hasBlindRefTokenReference(val)) {
      return fail(
        'token_reference_forbidden',
        'Metadata must not reference lock tokens',
        actionIndex,
      );
    }
    if (containsLockOrRestrictedMarker(val)) {
      return fail(
        'injected_lock_or_restricted_marker',
        'Metadata must not contain lock or restricted markers',
        actionIndex,
      );
    }
  }
  return null;
}

export function validateAndApplySurgicalSettingMdActions(
  currentDocument: string,
  actions: readonly SettingMdAction[],
  options: {
    readonly docId: string;
    readonly mode?: SurgicalGuardMode;
    readonly wholeDocLocked?: boolean;
    readonly existingHandle?: BlindRefVaultHandle;
  },
): SurgicalPatchApplyResult {
  if (actions.length === 0) {
    return fail('empty_ops', 'At least one setting_md action is required');
  }

  const mode: SurgicalGuardMode = options.mode ?? 'strict';
  const normalizedDoc = normalizeSettingMdContent(currentDocument) ?? '';
  const metaOps: Array<{ index: number; action: MetaAction }> = [];
  const spanOps: Array<{ index: number; action: SpanAction }> = [];

  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i]!;
    if (action.op === 'create_file') {
      return fail(
        'create_file_on_existing_doc',
        'create_file is forbidden on an existing document; use bounded span edits instead',
        i,
      );
    }
    if (action.op === 'update_meta') {
      const metaErr = validateMetaAction(action, i);
      if (metaErr) return metaErr;
      metaOps.push({ index: i, action });
    } else {
      spanOps.push({ index: i, action });
    }
  }

  if (spanOps.length > SURGICAL_PATCH_MAX_OPS_PER_DOC) {
    return fail(
      'too_many_ops',
      `Span op count ${spanOps.length} exceeds per-document cap ${SURGICAL_PATCH_MAX_OPS_PER_DOC}`,
    );
  }

  let handle: BlindRefVaultHandle;
  if (options.existingHandle) {
    if (!verifyBlindRefHandleMatchesDocument(options.existingHandle, normalizedDoc)) {
      return fail(
        'vault_handle_invalid',
        'Provided blind-reference vault handle does not match the current document',
      );
    }
    handle = options.existingHandle;
  } else {
    handle = sealSettingMdLockedSections(normalizedDoc, {
      docId: options.docId,
      wholeDocLocked: options.wholeDocLocked,
    });
  }

  if (spanOps.length > 0 && handle.writableCharCount === 0) {
    return fail(
      'no_writable_content',
      'Document has no writable body content (fully locked)',
      spanOps[0]!.index,
    );
  }

  for (const entry of spanOps) {
    const guardErr = validateSpanStaticGuards(entry.action, entry.index, mode);
    if (guardErr) return guardErr;
  }

  const locatedOps: LocatedSpanOp[] = [];
  for (const entry of spanOps) {
    const anchor: SelectionAnchor = {
      quote: entry.action.anchor.quote,
      prefix: entry.action.anchor.prefix ?? '',
      suffix: entry.action.anchor.suffix ?? '',
      rangeHint: { from: 0, to: 0 },
    };
    const located = locateSelection(handle.maskedDocument, anchor);
    if (located.status === 'not-found') {
      return fail(
        'anchor_not_found',
        `Span anchor "${entry.action.anchor.quote.slice(0, 32)}" not found in writable snapshot`,
        entry.index,
      );
    }
    if (located.status === 'ambiguous') {
      return fail(
        'anchor_ambiguous',
        `Span anchor "${entry.action.anchor.quote.slice(0, 32)}" matched multiple locations`,
        entry.index,
      );
    }
    if (located.from < handle.frontmatterEnd) {
      return fail(
        'frontmatter_span_forbidden',
        'Span edits must not target YAML frontmatter; use update_meta for allowed metadata keys',
        entry.index,
      );
    }
    for (const tok of handle.maskedTokenSpans) {
      if (located.from < tok.to && located.to > tok.from) {
        return fail(
          'locked_section_violation',
          'Span anchor intersects a locked blind-reference token',
          entry.index,
        );
      }
    }
    locatedOps.push({
      actionIndex: entry.index,
      action: entry.action,
      from: located.from,
      to: located.to,
    });
  }

  const sortedAsc = [...locatedOps].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < sortedAsc.length; i += 1) {
    const prev = sortedAsc[i - 1]!;
    const curr = sortedAsc[i]!;
    if (curr.from < prev.to) {
      return fail(
        'overlapping_patch_ranges',
        `Patch #${curr.actionIndex} overlaps with patch #${prev.actionIndex}`,
        curr.actionIndex,
      );
    }
  }

  let replacedOrRemovedChars = 0;
  let insertedChars = 0;
  for (const item of locatedOps) {
    if (item.action.op === 'replace_span') {
      replacedOrRemovedChars += item.to - item.from;
      insertedChars += item.action.replacement.length;
    } else if (item.action.op === 'remove_span') {
      replacedOrRemovedChars += item.to - item.from;
    } else {
      insertedChars += item.action.insertion.replace(/\r\n/g, '\n').length;
    }
  }

  const ratioEligible = handle.writableCharCount >= SURGICAL_PATCH_MIN_WRITABLE_CHARS_FOR_RATIO;
  const coverageRatio = ratioEligible ? replacedOrRemovedChars / handle.writableCharCount : 0;
  if (mode === 'strict' && ratioEligible) {
    if (coverageRatio > SURGICAL_PATCH_MAX_COVERAGE_RATIO) {
      return fail(
        'coverage_ratio_exceeded',
        `Replaced/removed coverage ${(coverageRatio * 100).toFixed(1)}% exceeds ${SURGICAL_PATCH_MAX_COVERAGE_RATIO * 100}%`,
      );
    }
    const maxBatchInsertion = Math.max(
      SURGICAL_PATCH_MAX_INSERTION_CHARS,
      Math.floor(handle.writableCharCount * SURGICAL_PATCH_MAX_COVERAGE_RATIO),
    );
    if (insertedChars > maxBatchInsertion) {
      return fail(
        'coverage_ratio_exceeded',
        `Inserted chars ${insertedChars} exceeds batch coverage cap ${maxBatchInsertion}`,
      );
    }
  }

  let patchedMasked = handle.maskedDocument;
  for (let i = sortedAsc.length - 1; i >= 0; i -= 1) {
    const item = sortedAsc[i]!;
    if (item.action.op === 'replace_span') {
      patchedMasked =
        patchedMasked.slice(0, item.from) + item.action.replacement + patchedMasked.slice(item.to);
    } else if (item.action.op === 'insert_after') {
      const normalizedInsertion = item.action.insertion.replace(/\r\n/g, '\n');
      patchedMasked =
        patchedMasked.slice(0, item.to) + normalizedInsertion + patchedMasked.slice(item.to);
    } else {
      patchedMasked = patchedMasked.slice(0, item.from) + patchedMasked.slice(item.to);
    }
  }

  const restored = restoreBlindRefTokens(handle, patchedMasked);
  if (!restored.ok) {
    return fail(restored.code, restored.reason);
  }

  let finalDoc = restored.restoredDocument;
  for (const entry of metaOps) {
    finalDoc = updateFrontmatter(finalDoc, entry.action);
  }

  return {
    ok: true,
    content: finalDoc,
    appliedCount: actions.length,
    stats: {
      opCount: actions.length,
      writableCharCount: handle.writableCharCount,
      replacedOrRemovedChars,
      insertedChars,
      coverageRatio,
      verifiedLockedTokens: restored.verifiedTokenCount,
    },
  };
}
