import { createHash } from 'node:crypto';
import {
  estimateTextTokens,
  type EntryHit,
  type ReadEvidenceHandle,
} from '@closure/shared-contracts';
import type { NarrativeEntryProof, NarrativeReadScope } from './narrativeReadQualification';
import { readChapterSourceChecked } from './chapterChunkIndexer';
import { ASSET_CARD_REPRESENTATION_KIND } from '@closure/storage-engine/db/assetCardRepresentation';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
export interface EvidenceWindow {
  text: string;
  start: number;
  end: number;
  match: 'phrase' | 'term' | 'semantic-chunk';
}

function evidenceHandle(
  hit: EntryHit,
  proof: NarrativeEntryProof,
  scope: NarrativeReadScope,
  start: number,
  end: number,
  text: string,
): ReadEvidenceHandle | undefined {
  const ref = proof.sourceRef;
  return hit.sourceKind === 'chapter' && hit.chapterId && ref?.revision && text
    ? {
        version: 1,
        projectId: scope.projectId,
        workId: scope.context.workId,
        sourceKind: 'chapter',
        sourceId: hit.chapterId,
        entryId: hit.entryId,
        sourceRevision: ref.revision,
        contextSha256: scope.context.contextSha256,
        presentationOrderSha256: scope.context.presentationOrder.witnessSha256,
        charStart: start,
        charEnd: end,
        spanSha256: sha(text),
      }
    : undefined;
}

const expansionInstruction = (handle: ReadEvidenceHandle | undefined) =>
  handle ? `\n展开参数: ${JSON.stringify({ mode: 'expand', evidenceHandle: handle })}` : '';

/** Preserve phrase-first semantics, then try literal query terms. */
export function findEvidenceMatch(text: string, query: string) {
  const phrase = query.replace(/["*:]/g, ' ').replace(/\s+/g, ' ').trim();
  const find = (value: string) =>
    new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu').exec(text);
  const phraseMatch = phrase ? find(phrase) : null;
  if (phraseMatch) return { found: phraseMatch, kind: 'phrase' as const };
  const terms = [...new Set(phrase.split(/[\s，。！？、,.!?;；:：]+/u))]
    .filter(Boolean)
    .slice(0, 32);
  for (const term of terms.sort((a, b) => b.length - a.length)) {
    const found = find(term);
    if (found) return { found, kind: 'term' as const };
  }
  return undefined;
}

function boundedSpan(
  text: string,
  lower: number,
  upper: number,
  focusStart: number,
  focusEnd: number,
  cap: number,
) {
  const size = Math.max(0, Math.floor(cap));
  let start = Math.max(
    lower,
    Math.min(
      Math.max(lower, upper - size),
      focusStart - Math.floor(Math.max(0, size - (focusEnd - focusStart)) / 2),
    ),
  );
  let end = Math.min(upper, start + size);
  const splitsPair = (offset: number) =>
    offset > 0 &&
    offset < text.length &&
    /[\uDC00-\uDFFF]/u.test(text[offset]) &&
    /[\uD800-\uDBFF]/u.test(text[offset - 1]);
  if (splitsPair(start)) start++;
  if (splitsPair(end)) end--;
  return { start, end: Math.max(start, end) };
}

export function locateEvidenceWindow(
  text: string,
  query: string,
  maxChars: number,
): EvidenceWindow {
  const located = findEvidenceMatch(text, query);
  // A semantic candidate is located by its source chunk, not by an invented literal match.
  const focusStart = located?.found.index ?? Math.floor(text.length / 2);
  const span = boundedSpan(
    text,
    0,
    text.length,
    focusStart,
    located ? focusStart + located.found[0].length : focusStart,
    maxChars,
  );
  return {
    ...span,
    text: text.slice(span.start, span.end),
    match: located?.kind ?? 'semantic-chunk',
  };
}

function parentSpan(text: string, start: number, end: number) {
  const previousBreak = text.lastIndexOf('\n\n', Math.max(0, start - 1));
  const nextBreak = text.indexOf('\n\n', end);
  return {
    start: previousBreak < 0 ? 0 : previousBreak + 2,
    end: nextBreak < 0 ? text.length : nextBreak,
  };
}

export function assembleEvidence(
  hits: readonly EntryHit[],
  query: string,
  scope: NarrativeReadScope,
  budget: { total_tokens: number; output_reserve: number },
  footer: string,
  maxWindowChars = 1000,
) {
  const available = budget.total_tokens - budget.output_reserve;
  if (estimateTextTokens(footer) > available)
    throw new Error('evidence-budget-insufficient-for-scope');
  scope.assertSourcesCurrent?.();
  const blocks: string[] = [];
  const entries: Array<{
    entryId: string;
    window: EvidenceWindow;
    handle?: ReadEvidenceHandle;
    parentContext: 'complete' | 'truncated' | 'unavailable';
    sourceRepresentation?: NarrativeEntryProof['sourceRepresentation'];
    fullEntry?: { tool: 'get_entry'; params: { entry_id: string } };
    stage: 'prepared-preview';
    semanticVerification: 'unverified';
    domain: string;
  }> = [];
  const selected: EntryHit[] = [];
  const seenEntries = new Set<string>();
  const covered = new Map<string, Array<{ start: number; end: number }>>();
  const omissions: Array<{ entryId: string; reason: string }> = [];
  let output = footer;
  for (const hit of hits) {
    const proof = scope.proofs.get(hit.entryId);
    if (!proof) {
      omissions.push({ entryId: hit.entryId, reason: 'narrative-unqualified' });
      continue;
    }
    if (seenEntries.has(hit.entryId)) {
      omissions.push({ entryId: hit.entryId, reason: 'duplicate-span' });
      continue;
    }
    let located = findEvidenceMatch(hit.bodyText, query);
    const chapter = hit.sourceKind === 'chapter';
    const card = proof.sourceRepresentation?.kind === ASSET_CARD_REPRESENTATION_KIND;
    const reference = chapter ? undefined : scope.referenceBody?.(hit.entryId);
    const redacted = chapter ? undefined : scope.redactedEntryBody?.(hit.entryId);
    let text = hit.bodyText;
    let base = 0;
    let bounds = { start: 0, end: text.length };
    if (chapter) {
      const ref = proof.sourceRef;
      if (
        !hit.chapterId ||
        hit.projectId !== scope.projectId ||
        !scope.chapters.has(hit.chapterId) ||
        (scope.context.pov.kind === 'character' && !proof.acceptedDisclosure) ||
        proof.byteStatus !== 'verified-current' ||
        ref?.work.namespace !== 'project' ||
        ref.work.registryId !== scope.projectId ||
        ref.work.workId !== scope.context.workId ||
        ref.domain !== 'chapter-file' ||
        ref.sourceId !== hit.chapterId ||
        !ref.revision ||
        hit.charStart !== proof.charStart ||
        hit.charEnd !== proof.charEnd ||
        hit.charStart === undefined ||
        hit.charEnd === undefined
      ) {
        omissions.push({ entryId: hit.entryId, reason: 'source-anchor-unavailable' });
        continue;
      }
      let revision: string | undefined;
      const read = readChapterSourceChecked(
        scope.host.projectDir,
        hit.chapterId,
        (bytes) => {
          revision = createHash('sha256').update(bytes).digest('hex');
        },
        scope.host.abort,
      );
      if (read.kind !== 'text') throw new Error(`evidence-source-${read.kind}`);
      if (revision !== ref.revision)
        throw new Error(`read-source-changed:chapter-file:${hit.chapterId}`);
      const source = read.text;
      if (source.slice(hit.charStart, hit.charEnd) !== hit.bodyText) {
        omissions.push({ entryId: hit.entryId, reason: 'source-anchor-unavailable' });
        continue;
      }
      text = source;
      base = hit.charStart;
    } else if (reference !== undefined) {
      if (
        proof.byteStatus !== 'verified-current' ||
        proof.charStart === undefined ||
        proof.charEnd === undefined ||
        reference.slice(proof.charStart, proof.charEnd) !== hit.bodyText
      ) {
        omissions.push({ entryId: hit.entryId, reason: 'source-anchor-unavailable' });
        continue;
      }
      if (redacted !== undefined) {
        text = redacted;
        base = 0;
        bounds = { start: 0, end: redacted.length };
        located = findEvidenceMatch(redacted, query);
      } else {
        text = reference;
        base = proof.charStart;
      }
    } else if (
      !located &&
      !(
        proof.byteStatus === 'verified-current' &&
        proof.sourceRef &&
        proof.charStart === 0 &&
        proof.charEnd === hit.bodyText.length
      )
    ) {
      omissions.push({ entryId: hit.entryId, reason: 'semantic-anchor-unavailable' });
      continue;
    }
    const focusStart =
      base +
      (located?.found.index ??
        Math.floor((redacted !== undefined ? text.length : hit.bodyText.length) / 2));
    const focusEnd = focusStart + (located?.found[0].length ?? 0);
    if (chapter || (reference !== undefined && redacted === undefined))
      bounds = parentSpan(text, focusStart, focusEnd);
    if (card) {
      // The canonical array has no paragraph breaks. A card preview must never
      // expand into another card just because both share that source field.
      const cardMin = redacted !== undefined ? 0 : proof.charStart!;
      const cardMax = redacted !== undefined ? text.length : proof.charEnd!;
      bounds.start = Math.max(bounds.start, cardMin);
      bounds.end = Math.min(bounds.end, cardMax);
    }
    if (proof.acceptedDisclosure) {
      // Parent paragraph boundaries confer no disclosure outside the accepted excerpt.
      bounds.start = Math.max(bounds.start, proof.charStart!);
      bounds.end = Math.min(bounds.end, proof.charEnd!);
    }
    const key = JSON.stringify([
      scope.projectId,
      scope.context.workId,
      proof.sourceRef?.sourceId ?? hit.chapterId ?? hit.entryId,
      proof.sourceRef?.revision ?? proof.sourceInput?.settingFile.sha256,
    ]);
    // Trim against already delivered source intervals. A covered focus needs no second quote.
    for (const prior of covered.get(key) ?? []) {
      if (prior.end <= focusStart) bounds.start = Math.max(bounds.start, prior.end);
      else if (prior.start >= focusEnd && prior.start > focusStart)
        bounds.end = Math.min(bounds.end, prior.start);
      else {
        bounds.end = bounds.start;
        break;
      }
    }
    if (bounds.end <= bounds.start) {
      omissions.push({ entryId: hit.entryId, reason: 'duplicate-span' });
      continue;
    }
    const domain =
      proof.domain ??
      (proof.label === 'plan-mode'
        ? 'author-plan-reference'
        : proof.label === 'eligible-target-pre-edit'
          ? 'target-pre-edit-reference'
          : 'published-prose');
    const candidate = (cap: number) => {
      const span = boundedSpan(text, bounds.start, bounds.end, focusStart, focusEnd, cap);
      const window: EvidenceWindow = {
        text: text.slice(span.start, span.end),
        start: span.start - base,
        end: span.end - base,
        match: located?.kind ?? 'semantic-chunk',
      };
      // Keep the expansion locator inside its qualified candidate, even when the displayed parent crosses it.
      const anchorStart = Math.max(span.start, base);
      const anchorEnd = Math.min(span.end, base + hit.bodyText.length);
      const handle = evidenceHandle(
        hit,
        proof,
        scope,
        anchorStart,
        anchorEnd,
        text.slice(anchorStart, anchorEnd),
      );
      const parent = card
        ? { start: proof.charStart!, end: proof.charEnd! }
        : chapter || reference !== undefined
          ? parentSpan(text, focusStart, focusEnd)
          : undefined;
      const parentContext = !parent
        ? ('unavailable' as const)
        : span.start === parent.start && span.end === parent.end
          ? ('complete' as const)
          : ('truncated' as const);
      const sourceNote = `${card ? '；asset_cards规范JSON，UTF-16坐标，非YAML偏移；全文通过get_entry或卡片导航读取' : ''}${proof.sourceReason ? `；${proof.sourceReason}` : ''}${proof.materialExtraction ? `；提取:${proof.materialExtraction.state}${proof.materialExtraction.reason ? `·${proof.materialExtraction.reason}` : ''}` : ''}`;
      const block = `## ${hit.name}\n${window.text}\n_来源: ${domain}；${proof.byteStatus}；预览，尚未语义核实${window.match === 'semantic-chunk' ? '；语义候选未定位字面匹配' : ''}；父段:${parentContext}${sourceNote}_${expansionInstruction(handle)}`;
      return {
        span,
        window,
        handle,
        parentContext,
        block,
        next: [...blocks, block, footer].join('\n\n'),
      };
    };
    // Count the actual rendered windows, handles and footer together with the existing estimator.
    // The tool consumer additionally budgets the complete serialized response and its duplicated metadata.
    let lower = 1,
      upper = Math.min(Math.max(0, Math.floor(maxWindowChars)), bounds.end - bounds.start);
    let chosen: ReturnType<typeof candidate> | undefined;
    while (lower <= upper) {
      const cap = Math.floor((lower + upper) / 2);
      const trial = candidate(cap);
      // An empty Unicode-safe window needs a larger cap, not a smaller one.
      if (!trial.window.text) lower = cap + 1;
      else if (estimateTextTokens(trial.next) <= available) {
        chosen = trial;
        lower = cap + 1;
      } else upper = cap - 1;
    }
    if (!chosen) {
      omissions.push({ entryId: hit.entryId, reason: 'total-token-budget' });
      continue;
    }
    const { span, window, handle, parentContext, block, next } = chosen;
    entries.push({
      entryId: hit.entryId,
      window,
      ...(handle ? { handle } : {}),
      parentContext,
      ...(card
        ? {
            sourceRepresentation: proof.sourceRepresentation,
            fullEntry: { tool: 'get_entry' as const, params: { entry_id: hit.entryId } },
          }
        : {}),
      stage: 'prepared-preview',
      semanticVerification: 'unverified',
      domain,
    });
    seenEntries.add(hit.entryId);
    covered.set(key, [...(covered.get(key) ?? []), span]);
    selected.push({
      ...hit,
      bodyText: window.text,
      ...(chapter || reference !== undefined ? { charStart: span.start, charEnd: span.end } : {}),
    });
    blocks.push(block);
    output = next;
  }
  scope.assertSourcesCurrent?.();
  return {
    output,
    hits: selected,
    entries,
    omissions,
    budget: {
      ...budget,
      estimatedInputTokens: estimateTextTokens(output),
      estimate: 'characters/3.5',
      outputReserved: budget.output_reserve,
    },
    modelDelivery: 'not-observed' as const,
  };
}

type EvidenceExpansion = {
  output: string;
  handle: ReadEvidenceHandle;
  expandedSpan: { start: number; end: number };
  truncated: boolean;
  stage: 'expanded';
  semanticVerification: 'unverified';
  modelDelivery: 'not-observed';
};

/** Reuses the existing source reader and native scope. Stored offsets never slice a new revision. */
export async function expandEvidence(
  handle: ReadEvidenceHandle,
  scope: NarrativeReadScope,
  budget: { total_tokens: number; output_reserve: number },
  accepts: (expanded: EvidenceExpansion) => boolean = (expanded) =>
    estimateTextTokens(JSON.stringify(expanded)) <= budget.total_tokens - budget.output_reserve,
) {
  if (
    handle.projectId !== scope.projectId ||
    handle.workId !== scope.context.workId ||
    handle.contextSha256 !== scope.context.contextSha256 ||
    handle.presentationOrderSha256 !== scope.context.presentationOrder.witnessSha256
  )
    throw new Error('evidence-scope-changed');
  const proof = scope.proofs.get(handle.entryId);
  if (
    !proof ||
    proof.sourceRef?.sourceId !== handle.sourceId ||
    proof.sourceRef?.revision !== handle.sourceRevision
  )
    throw new Error('evidence-source-changed');
  if (
    proof.charStart === undefined ||
    proof.charEnd === undefined ||
    handle.charStart < proof.charStart ||
    handle.charEnd > proof.charEnd
  )
    throw new Error('evidence-anchor-outside-entry');
  if (scope.context.pov.kind === 'character' && !proof.acceptedDisclosure)
    throw new Error('character-disclosure-span-unverified');
  await scope.revalidate();
  const read = readChapterSourceChecked(
    scope.host.projectDir,
    handle.sourceId,
    undefined,
    scope.host.abort,
  );
  if (read.kind !== 'text') throw new Error(`evidence-source-${read.kind}`);
  if (
    handle.charEnd > read.text.length ||
    sha(read.text.slice(handle.charStart, handle.charEnd)) !== handle.spanSha256
  )
    throw new Error('evidence-anchor-changed');
  const previousBreak = read.text.lastIndexOf('\n\n', Math.max(0, handle.charStart - 1));
  const originalParentStart = previousBreak < 0 ? 0 : previousBreak + 2;
  const parentStart = Math.max(originalParentStart, proof.acceptedDisclosure ? proof.charStart : 0);
  const nextBreak = read.text.indexOf('\n\n', handle.charEnd);
  const originalParentEnd = nextBreak < 0 ? read.text.length : nextBreak;
  const parentEnd = Math.min(
    originalParentEnd,
    proof.acceptedDisclosure ? proof.charEnd : read.text.length,
  );
  const spanLength = handle.charEnd - handle.charStart;
  const maxChars = Math.max(
    0,
    Math.floor((budget.total_tokens - budget.output_reserve - 64) * 3.5),
  );
  const splitsPair = (offset: number) =>
    offset > 0 &&
    offset < read.text.length &&
    /[\uDC00-\uDFFF]/u.test(read.text[offset]) &&
    /[\uD800-\uDBFF]/u.test(read.text[offset - 1]);
  if (splitsPair(handle.charStart) || splitsPair(handle.charEnd))
    throw new Error('evidence-anchor-unicode-boundary');
  const sizes = [
    ...new Set([
      maxChars,
      ...[2048, 1024, 512, 256, 128, 64, 32].filter((size) => size < maxChars),
      spanLength,
    ]),
  ];
  for (const size of sizes) {
    if (size < spanLength || size > maxChars) continue;
    let start = Math.max(parentStart, handle.charStart - Math.floor((size - spanLength) / 3));
    let end = Math.min(parentEnd, start + size);
    if (splitsPair(start)) start++;
    if (splitsPair(end)) end--;
    if (start > handle.charStart || end < handle.charEnd) continue;
    const expanded: EvidenceExpansion = {
      output: `${read.text.slice(start, end)}\n\n_已展开当前合格来源；尚未语义核实。_`,
      handle,
      expandedSpan: { start, end },
      truncated: start > originalParentStart || end < originalParentEnd,
      stage: 'expanded',
      semanticVerification: 'unverified',
      modelDelivery: 'not-observed',
    };
    if (!accepts(expanded)) continue;
    await scope.revalidate();
    scope.assertSourcesCurrent();
    return expanded;
  }
  throw new Error('evidence-expansion-budget-insufficient');
}
