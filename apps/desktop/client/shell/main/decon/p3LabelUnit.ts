import {
  deconChapterLabelsSchema,
  type DeconChapterLabels,
  type DeconCost,
  type DeconDictionaryEntry,
  type DeconJob,
  type DeconProgressEvent,
  type DeconSpan,
} from '@closure/shared-contracts';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';
import type { DeconGenerateText } from '@closure/creative-domains/decon/deconLlmCore';
import { toDeconAttemptFailure, type DeconUnitAttemptResult } from './deconPassUnitRunner';
import { applyDeconCostUpdate, runDeconLlmCall, type DeconCostUpdatePayload } from './deconRun';
import { buildDeconAnchor, isQuoteInSpan, type DeconP1bSegment } from './p1Extract';
import type { DeconLabelsSegmentOutput, DeconRawLabelItem } from './p3Label';

export interface LabelDeconP3aChapterInput {
  jobId: string;
  job: DeconJob;
  chapterIndex: number;
  chapterLabel: string;
  unit: string;
  segments: readonly DeconP1bSegment[];
  dictionaryEntries: readonly DeconDictionaryEntry[] | null;
  derived: string;
  blocks: readonly MaterialParagraphBlock[];
  generate: DeconGenerateText;
  getCost: () => DeconCost;
  onCostUpdate: (update: DeconCostUpdatePayload) => void;
  notify?: (event: DeconProgressEvent) => void;
  nowIso: () => string;
  corrective?: boolean;
  systemPrompt: string;
  maxTokens: number;
  maxItemsPerChapter: number;
  buildUserPrompt: (args: {
    dictionaryEntries: readonly DeconDictionaryEntry[] | null;
    derived: string;
    blocks: readonly MaterialParagraphBlock[];
    segment: DeconP1bSegment;
  }) => string;
  parseSegmentResponse: (
    raw: string,
  ) => { output: DeconLabelsSegmentOutput; droppedMalformed: number; itemCount: number } | null;
  mergeSegments: (parts: readonly DeconLabelsSegmentOutput[]) => DeconLabelsSegmentOutput;
}

export interface LabelDeconP3aChapterOutput {
  labels: DeconChapterLabels;
  droppedNoAnchor: number;
  droppedMalformed: number;
}

/** Label, parse, merge, and anchor-verify a single chapter for P3a. */
export async function labelDeconP3aChapter(
  input: LabelDeconP3aChapterInput,
): Promise<DeconUnitAttemptResult<LabelDeconP3aChapterOutput>> {
  const { jobId, job, chapterIndex, chapterLabel, unit, segments, derived, blocks, generate } =
    input;
  const parts: DeconLabelsSegmentOutput[] = [];
  let droppedMalformed = 0;
  let localCost = input.getCost();

  for (const segment of segments) {
    const baseUser = input.buildUserPrompt({
      dictionaryEntries: input.dictionaryEntries,
      derived,
      blocks,
      segment,
    });
    const user = input.corrective
      ? `${baseUser}\n\n注意：上一次输出不是合法 JSON 对象，请严格输出纯 JSON 对象。`
      : baseUser;
    const call = await runDeconLlmCall({
      jobId,
      pass: 'p3a',
      unit,
      slot: 'extraction',
      system: input.systemPrompt,
      user,
      maxTokens: input.maxTokens,
      budget: job.budget,
      cost: localCost,
      deferCostWrite: true,
      job,
      generate,
      notify: input.notify,
      nowIso: input.nowIso,
      label: `p3a ${chapterLabel}打标`,
    });
    localCost = applyDeconCostUpdate(localCost, 'p3a', call);
    input.onCostUpdate(call);

    if (!call.ok) {
      if (call.kind === 'length') {
        return { ok: false, error: new Error(call.note), kindHint: 'budget-capped' };
      }
      return toDeconAttemptFailure(call);
    }

    const parsed = input.parseSegmentResponse(call.text);
    if (parsed === null) {
      return {
        ok: false,
        error: new Error(`${chapterLabel}打标输出不可解析为 JSON 对象`),
        kindHint: 'parse',
      };
    }
    droppedMalformed += parsed.droppedMalformed;
    if (parsed.itemCount > input.maxItemsPerChapter) {
      return {
        ok: false,
        error: new Error(
          `${chapterLabel}打标条目数 ${parsed.itemCount} 超过上限 ${input.maxItemsPerChapter}`,
        ),
        kindHint: 'parse',
      };
    }
    parts.push(parsed.output);
  }

  const merged = input.mergeSegments(parts);
  const mergedItemCount =
    merged.hooks.length +
    merged.transitions.length +
    merged.emotionalBeats.length +
    merged.highlightSpans.length +
    merged.expositionSpans.length;
  if (mergedItemCount > input.maxItemsPerChapter) {
    return {
      ok: false,
      error: new Error(
        `${chapterLabel}打标条目合并后共 ${mergedItemCount} 条超过上限 ${input.maxItemsPerChapter}`,
      ),
      kindHint: 'parse',
    };
  }

  let droppedNoAnchor = 0;
  const verifiedHooks: DeconChapterLabels['hooks'] = [];
  const verifiedTransitions: DeconChapterLabels['transitions'] = [];
  const verifiedBeats: DeconChapterLabels['emotionalBeats'] = [];
  const verifiedHighlights: DeconSpan[] = [];
  const verifiedExposition: DeconSpan[] = [];
  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const segment = segments[segIdx]!;
    const part = parts[segIdx]!;
    const verify = (item: DeconRawLabelItem): DeconSpan | null => {
      const span = buildDeconAnchor(item.paraRange, segment, blocks, chapterIndex);
      if (
        span === null ||
        !isQuoteInSpan(item.quote, derived.slice(span.charStart, span.charEnd))
      ) {
        droppedNoAnchor += 1;
        return null;
      }
      return span;
    };
    for (const e of part.hooks) {
      const span = verify(e);
      if (span !== null) verifiedHooks.push({ type: e.type, span });
    }
    for (const e of part.transitions) {
      const span = verify(e);
      if (span !== null) verifiedTransitions.push({ type: e.type, span });
    }
    for (const e of part.emotionalBeats) {
      const span = verify(e);
      if (span !== null) verifiedBeats.push({ beat: e.beat, span });
    }
    for (const e of part.highlightSpans) {
      const span = verify(e);
      if (span !== null) verifiedHighlights.push(span);
    }
    for (const e of part.expositionSpans) {
      const span = verify(e);
      if (span !== null) verifiedExposition.push(span);
    }
  }

  const candidate: DeconChapterLabels = {
    hooks: verifiedHooks,
    transitions: verifiedTransitions,
    emotionalBeats: verifiedBeats,
    plotPhase: merged.plotPhase,
    highlightSpans: verifiedHighlights,
    expositionSpans: verifiedExposition,
    arcBoundary: merged.arcBoundary,
  };
  if (!deconChapterLabelsSchema.safeParse(candidate).success) {
    return {
      ok: false,
      error: new Error(`${chapterLabel}合并标签未过契约校验`),
      kindHint: 'parse',
    };
  }
  return { ok: true, value: { labels: candidate, droppedNoAnchor, droppedMalformed } };
}
