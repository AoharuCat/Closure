import {
  deconFindingsSchema,
  type DeconCost,
  type DeconFindings,
  type DeconJob,
  type DeconProgressEvent,
} from '@closure/shared-contracts';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';
import {
  isDeconSlotAntigravityAcp,
  runDeconP4AdaptiveBisect,
  shouldTriggerDeconAdaptiveSplit,
} from '@closure/creative-domains/decon/deconAcpBudget';
import {
  buildDeconStaticPrefixPrompt,
  type DeconGenerateText,
  type DeconNamedEntityRef,
} from '@closure/creative-domains/decon/deconLlmCore';
import { toDeconAttemptFailure, type DeconUnitAttemptResult } from './deconPassUnitRunner';
import { applyDeconCostUpdate, runDeconLlmCall, type DeconCostUpdatePayload } from './deconRun';
import type { DeconP4AnchorWindow, DeconP4FindingsResponse } from './p4Craft';

export interface RunP4CraftUnitInput {
  jobId: string;
  job: DeconJob;
  pass: string;
  unit: string;
  systemPrompt: string;
  prompts: readonly string[];
  promptWindows: ReadonlyArray<readonly DeconP4AnchorWindow[]>;
  blocks: readonly MaterialParagraphBlock[];
  derived: string;
  anonymizeEntities: readonly DeconNamedEntityRef[];
  generate: DeconGenerateText;
  getCost: () => DeconCost;
  onCostUpdate: (update: DeconCostUpdatePayload) => void;
  notify?: (event: DeconProgressEvent) => void;
  nowIso: () => string;
  acpByteBudget?: boolean;
  corrective?: boolean;
  maxTokens: number;
  maxFindingsPerUnit: number;
  parseFindings: (
    raw: string,
  ) => { output: DeconP4FindingsResponse; droppedMalformed: number; itemCount: number } | null;
  verifyFindings: (
    response: DeconP4FindingsResponse,
    windows: readonly DeconP4AnchorWindow[],
    blocks: readonly MaterialParagraphBlock[],
    derived: string,
    anonymizeEntities?: readonly DeconNamedEntityRef[],
  ) => {
    findings: DeconFindings['findings'];
    droppedFindings: number;
    droppedEvidence: number;
  };
}

export interface RunP4CraftUnitOutput {
  findings: DeconFindings;
  droppedNoAnchorFindings: number;
  droppedEvidence: number;
  droppedMalformed: number;
}

/** Execute one P4 craft unit (single or grouped prompts), bisect on length, verify anchors. */
export async function runP4CraftUnit(
  input: RunP4CraftUnitInput,
): Promise<DeconUnitAttemptResult<RunP4CraftUnitOutput>> {
  const { jobId, job, pass, unit, systemPrompt, prompts, promptWindows, generate, nowIso } = input;
  const partEntries: Array<{
    output: DeconP4FindingsResponse;
    windows: readonly DeconP4AnchorWindow[];
  }> = [];
  let droppedMalformed = 0;
  let localCost = input.getCost();
  const applyCallCost = (update: DeconCostUpdatePayload) => {
    localCost = applyDeconCostUpdate(localCost, pass, update);
    input.onCostUpdate(update);
  };

  for (let gi = 0; gi < prompts.length; gi += 1) {
    const baseUser = prompts[gi]!;
    const user = input.corrective
      ? `${baseUser}\n\n注意：上一次输出不是合法 JSON 对象，请严格输出纯 JSON 对象。`
      : baseUser;
    const prefixPrompt = buildDeconStaticPrefixPrompt({
      subRole: 'craft-analyst',
      extraRubric: systemPrompt,
      selection: {
        start: 0,
        end: user.length,
        sourceLength: user.length,
        part: user,
        depth: 0,
      },
    });
    const call = await runDeconLlmCall({
      jobId,
      pass,
      unit,
      slot: 'review-judge',
      system: prefixPrompt.staticPrefix,
      user,
      maxTokens: input.maxTokens,
      budget: job.budget,
      cost: localCost,
      deferCostWrite: true,
      job,
      generate,
      notify: input.notify,
      nowIso,
      label: `${pass} ${unit} 问题单`,
    });
    applyCallCost(call);

    let groupTexts: string[];
    if (!call.ok) {
      if (call.kind === 'budget-capped') {
        return toDeconAttemptFailure(call);
      }
      if (shouldTriggerDeconAdaptiveSplit(call)) {
        let subContentFilter: Extract<typeof call, { ok: false }> | null = null;
        const bisect = await runDeconP4AdaptiveBisect({
          source: user,
          systemPrompt,
          acpMode: isDeconSlotAntigravityAcp('review-judge', input.acpByteBudget),
          invokeSub: async (system, subUser) => {
            const sub = await runDeconLlmCall({
              jobId,
              pass,
              unit,
              slot: 'review-judge',
              system,
              user: subUser,
              maxTokens: input.maxTokens,
              budget: job.budget,
              cost: localCost,
              deferCostWrite: true,
              job,
              generate,
              notify: input.notify,
              nowIso,
              label: `${pass} ${unit} 自适应二分`,
            });
            applyCallCost(sub);
            if (!sub.ok && sub.kind === 'content-filter') {
              subContentFilter = sub;
              return { ok: false as const, kind: 'error' as const, note: sub.note };
            }
            return sub as
              | { ok: true; text: string }
              | { ok: false; kind: 'budget-capped' | 'empty' | 'error' | 'length'; note: string };
          },
        });
        if (!bisect.ok) {
          if (bisect.cappedNote !== null) {
            return { ok: false, error: new Error(bisect.cappedNote), kindHint: 'budget-capped' };
          }
          if (subContentFilter !== null) return toDeconAttemptFailure(subContentFilter);
          const detail = bisect.errorMessage ? `（二分回退：${bisect.errorMessage}）` : '';
          return toDeconAttemptFailure({
            ...call,
            note: `${call.note}${detail}`,
          });
        }
        groupTexts = bisect.texts;
      } else {
        return toDeconAttemptFailure(call);
      }
    } else {
      groupTexts = [call.text];
    }

    for (const text of groupTexts) {
      const parsed = input.parseFindings(text);
      if (parsed === null) {
        return {
          ok: false,
          error: new Error(`${pass} ${unit} 问题单输出不可解析为 JSON 对象`),
          kindHint: 'parse',
        };
      }
      droppedMalformed += parsed.droppedMalformed;
      if (parsed.itemCount > input.maxFindingsPerUnit) {
        return {
          ok: false,
          error: new Error(
            `${pass} ${unit} findings 条数 ${parsed.itemCount} 超过上限 ${input.maxFindingsPerUnit}`,
          ),
          kindHint: 'parse',
        };
      }
      partEntries.push({ output: parsed.output, windows: promptWindows[gi]! });
    }
  }

  const mergedCount = partEntries.reduce((sum, p) => sum + p.output.findings.length, 0);
  if (mergedCount > input.maxFindingsPerUnit) {
    return {
      ok: false,
      error: new Error(
        `${pass} ${unit} 分组 findings 合计 ${mergedCount} 条超过上限 ${input.maxFindingsPerUnit}`,
      ),
      kindHint: 'parse',
    };
  }

  const mergedFindings: DeconFindings['findings'] = [];
  const synthesisParts: string[] = [];
  let droppedFindings = 0;
  let droppedEvidence = 0;
  for (const entry of partEntries) {
    const verified = input.verifyFindings(
      entry.output,
      entry.windows,
      input.blocks,
      input.derived,
      input.anonymizeEntities,
    );
    mergedFindings.push(...verified.findings);
    droppedFindings += verified.droppedFindings;
    droppedEvidence += verified.droppedEvidence;
    if (entry.output.synthesis.length > 0) synthesisParts.push(entry.output.synthesis);
  }

  const candidate: DeconFindings = {
    findings: mergedFindings,
    synthesis: synthesisParts.join('\n\n'),
  };
  if (!deconFindingsSchema.safeParse(candidate).success) {
    return {
      ok: false,
      error: new Error(`${pass} ${unit} findings 未过契约校验`),
      kindHint: 'parse',
    };
  }
  return {
    ok: true,
    value: {
      findings: candidate,
      droppedNoAnchorFindings: droppedFindings,
      droppedEvidence,
      droppedMalformed,
    },
  };
}
