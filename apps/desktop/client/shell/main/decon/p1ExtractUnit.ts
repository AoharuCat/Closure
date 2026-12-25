import {
  deconFactsSchema,
  type DeconCost,
  type DeconDictionaryEntry,
  type DeconFacts,
  type DeconJob,
  type DeconProgressEvent,
  type DeconSpan,
} from '@closure/shared-contracts';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';
import {
  DECON_ACP_CHUNK_MAX_UTF8_BYTES,
  isDeconSlotAntigravityAcp,
  shouldTriggerDeconAdaptiveSplit,
} from '@closure/creative-domains/decon/deconAcpBudget';
import {
  buildDeconStaticPrefixPrompt,
  estimateDeconMessagesTokens,
  runAdaptiveDeconRequests,
  verifyDeconExampleQuotes,
  type DeconGenerateText,
} from '@closure/creative-domains/decon/deconLlmCore';
import { applyDeconCostUpdate, runDeconLlmCall, type DeconCostUpdatePayload } from './deconRun';
import { toDeconAttemptFailure, type DeconUnitAttemptResult } from './deconPassUnitRunner';
import type { DeconFactsSegmentOutput, DeconP1bSegment } from './p1Extract';

export interface ExtractDeconP1bChapterInput {
  jobId: string;
  job: DeconJob;
  chapterIndex: number;
  chapterLabel: string;
  unit: string;
  segments: readonly DeconP1bSegment[];
  dictionaryEntries: readonly DeconDictionaryEntry[];
  prevSynopses: readonly string[];
  derived: string;
  blocks: readonly MaterialParagraphBlock[];
  generate: DeconGenerateText;
  getCost: () => DeconCost;
  onCostUpdate: (update: DeconCostUpdatePayload) => void;
  notify?: (event: DeconProgressEvent) => void;
  nowIso: () => string;
  acpByteBudget?: boolean;
  corrective?: boolean;
  systemPrompt: string;
  maxTokens: number;
  maxItemsPerSegment: number;
  buildUserPrompt: (args: {
    dictionaryEntries: readonly DeconDictionaryEntry[];
    prevSynopses: readonly string[];
    derived: string;
    blocks: readonly MaterialParagraphBlock[];
    segment: DeconP1bSegment;
  }) => string;
  parseSegmentResponse: (
    raw: string,
  ) => { output: DeconFactsSegmentOutput; droppedMalformed: number; itemCount: number } | null;
  capSynopsis: (parts: readonly string[]) => { synopsis: string; droppedSentences: number };
  buildAnchor: (
    paraRange: { start: number; end: number },
    segment: DeconP1bSegment,
    blocks: readonly MaterialParagraphBlock[],
    chapterIndex: number,
  ) => DeconSpan | null;
  isQuoteInSpan: (quote: string, spanText: string) => boolean;
}

export interface ExtractDeconP1bChapterOutput {
  facts: DeconFacts;
  droppedNoAnchor: number;
  droppedMalformed: number;
  synopsisSentencesDropped: number;
}

function verifySpanAndQuote(
  quote: string,
  paraRange: { start: number; end: number },
  segment: DeconP1bSegment,
  blocks: readonly MaterialParagraphBlock[],
  derived: string,
  chapterIndex: number,
  buildAnchor: ExtractDeconP1bChapterInput['buildAnchor'],
  checkQuote: ExtractDeconP1bChapterInput['isQuoteInSpan'],
): DeconSpan | null {
  const span = buildAnchor(paraRange, segment, blocks, chapterIndex);
  if (span === null) return null;
  const spanText = derived.slice(span.charStart, span.charEnd);
  if (!checkQuote(quote, spanText)) return null;
  return verifyDeconExampleQuotes([quote], spanText, 1).verifiedQuotes.length > 0 ? span : null;
}

/** Extract, adaptively bisect on length/context error, parse, and verify one chapter's facts. */
export async function extractDeconP1bChapter(
  input: ExtractDeconP1bChapterInput,
): Promise<DeconUnitAttemptResult<ExtractDeconP1bChapterOutput>> {
  const {
    jobId,
    job,
    chapterIndex,
    chapterLabel,
    unit,
    segments,
    derived,
    blocks,
    generate,
    nowIso,
  } = input;

  const mergedSynopsis: string[] = [];
  const mergedEntities: DeconFacts['entities'] = [];
  const mergedEvents: DeconFacts['events'] = [];
  const mergedEdges: DeconFacts['relationshipEdges'] = [];
  const mergedForeshadow: DeconFacts['foreshadowPlanted'] = [];
  const mergedInfoGap: DeconFacts['infoGap'] = [];
  let droppedNoAnchor = 0;
  let droppedMalformed = 0;
  let localCost = input.getCost();

  const applyCallCost = (update: DeconCostUpdatePayload) => {
    localCost = applyDeconCostUpdate(localCost, 'p1b', update);
    input.onCostUpdate(update);
  };

  for (const segment of segments) {
    const baseUser = input.buildUserPrompt({
      dictionaryEntries: input.dictionaryEntries,
      prevSynopses: input.prevSynopses,
      derived,
      blocks,
      segment,
    });
    const user = input.corrective
      ? `${baseUser}\n\n注意：上一次输出不是合法 JSON 对象，请严格输出纯 JSON 对象。`
      : baseUser;

    const call = await runDeconLlmCall({
      jobId,
      pass: 'p1b',
      unit,
      slot: 'extraction',
      jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' },
      system: input.systemPrompt,
      user,
      maxTokens: input.maxTokens,
      budget: job.budget,
      cost: localCost,
      deferCostWrite: true,
      job,
      generate,
      notify: input.notify,
      nowIso,
      label: `p1b ${chapterLabel}提取`,
    });

    let segmentTexts: string[];
    if (!call.ok) {
      applyCallCost(call);
      if (call.kind === 'budget-capped' || call.kind === 'content-filter') {
        return toDeconAttemptFailure(call);
      }
      if (shouldTriggerDeconAdaptiveSplit(call)) {
        let cappedNote: string | null = null;
        try {
          const segLines: string[] = [];
          for (let bi = segment.blockStart; bi < segment.blockEnd; bi++) {
            segLines.push(`【P${bi}】${derived.slice(blocks[bi]!.start, blocks[bi]!.end)}`);
          }
          const segNumberedText = segLines.join('\n');
          const acpMode = isDeconSlotAntigravityAcp('extraction', input.acpByteBudget);
          const baseTokens = estimateDeconMessagesTokens([{ content: input.systemPrompt }]);
          const splitAnswers = await runAdaptiveDeconRequests({
            source: segNumberedText,
            inputLimit:
              baseTokens +
              128 +
              Math.max(
                128,
                Math.floor(estimateDeconMessagesTokens([{ content: segNumberedText }]) * 0.6),
              ),
            maxRequestUtf8Bytes: acpMode ? DECON_ACP_CHUNK_MAX_UTF8_BYTES : null,
            maxSplitDepth: 4,
            maxTotalCalls: 12,
            buildMessages: (sel) => {
              const prefixTag = sel.part.startsWith('【P')
                ? ''
                : (segNumberedText.slice(0, sel.start).match(/【P\d+】(?![\s\S]*【P\d+】)/)?.[0] ??
                  '');
              return buildDeconStaticPrefixPrompt({
                subRole: 'fact-extractor',
                extraRubric: input.systemPrompt,
                selection: prefixTag ? { ...sel, part: `${prefixTag}${sel.part}` } : sel,
              }).messages;
            },
            invoke: async (msgs) => {
              const sub = await runDeconLlmCall({
                jobId,
                pass: 'p1b',
                unit,
                slot: 'extraction',
                jsonCompletionAllowance: { version: 1, source: 'decon-p1b-facts' },
                system: msgs[0]?.content ?? input.systemPrompt,
                user: msgs[1]?.content ?? user,
                maxTokens: input.maxTokens,
                budget: job.budget,
                cost: localCost,
                deferCostWrite: true,
                job,
                generate,
                notify: input.notify,
                nowIso,
                label: `p1b ${chapterLabel}自适应二分`,
              });
              if (!sub.ok) {
                applyCallCost(sub);
                if (sub.kind === 'length') return { raw: '', finishReason: 'length' };
                if (sub.kind === 'budget-capped') cappedNote = sub.note;
                throw sub.cause !== undefined ? sub.cause : new Error(sub.note);
              }
              applyCallCost(sub);
              return { raw: sub.text, finishReason: 'stop' };
            },
          });
          segmentTexts = splitAnswers.map((a) => a.raw);
        } catch (err) {
          if (cappedNote !== null) {
            return { ok: false, error: new Error(cappedNote), kindHint: 'budget-capped' };
          }
          return {
            ok: false,
            error: err instanceof Error ? err : new Error(`${call.note}——已挂起`),
          };
        }
      } else {
        return toDeconAttemptFailure(call);
      }
    } else {
      applyCallCost(call);
      segmentTexts = [call.text];
    }

    for (const text of segmentTexts) {
      const parsed = input.parseSegmentResponse(text);
      if (parsed === null) {
        return {
          ok: false,
          error: new Error(`${chapterLabel}提取输出不可解析为 JSON 对象——整体拒收`),
          kindHint: 'parse',
        };
      }
      droppedMalformed += parsed.droppedMalformed;
      if (parsed.itemCount > input.maxItemsPerSegment) {
        return {
          ok: false,
          error: new Error(
            `${chapterLabel}提取条目数 ${parsed.itemCount} 超过上限 ${input.maxItemsPerSegment}`,
          ),
          kindHint: 'parse',
        };
      }
      mergedSynopsis.push(parsed.output.synopsis);
      const checkAnchor = (quote: string, paraRange: { start: number; end: number }) =>
        verifySpanAndQuote(
          quote,
          paraRange,
          segment,
          blocks,
          derived,
          chapterIndex,
          input.buildAnchor,
          input.isQuoteInSpan,
        );
      for (const e of parsed.output.entities) {
        const span = checkAnchor(e.quote, e.paraRange);
        if (span === null) droppedNoAnchor += 1;
        else mergedEntities.push({ name: e.name, type: e.type, span });
      }
      for (const e of parsed.output.events) {
        const span = checkAnchor(e.quote, e.paraRange);
        if (span === null) droppedNoAnchor += 1;
        else
          mergedEvents.push({ what: e.what, ...(e.kernel === true ? { kernel: true } : {}), span });
      }
      for (const e of parsed.output.relationshipEdges) {
        const span = checkAnchor(e.quote, e.paraRange);
        if (span === null) droppedNoAnchor += 1;
        else mergedEdges.push({ from: e.from, to: e.to, kind: e.kind, span });
      }
      for (const e of parsed.output.foreshadowPlanted) {
        const span = checkAnchor(e.quote, e.paraRange);
        if (span === null) droppedNoAnchor += 1;
        else mergedForeshadow.push({ hint: e.hint, span });
      }
      for (const e of parsed.output.infoGap) {
        const span = checkAnchor(e.quote, e.paraRange);
        if (span === null) droppedNoAnchor += 1;
        else mergedInfoGap.push({ type: e.type, span });
      }
    }
  }

  const synopsisCapped = input.capSynopsis(mergedSynopsis);
  const validated = deconFactsSchema.safeParse({
    synopsis: synopsisCapped.synopsis,
    entities: mergedEntities,
    events: mergedEvents,
    relationshipEdges: mergedEdges,
    foreshadowPlanted: mergedForeshadow,
    infoGap: mergedInfoGap,
  });
  if (!validated.success) {
    return {
      ok: false,
      error: new Error(`${chapterLabel}合并 facts 未过契约校验`),
      kindHint: 'parse',
    };
  }
  return {
    ok: true,
    value: {
      facts: validated.data,
      droppedNoAnchor,
      droppedMalformed,
      synopsisSentencesDropped: synopsisCapped.droppedSentences,
    },
  };
}
