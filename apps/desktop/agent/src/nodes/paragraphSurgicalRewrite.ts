/**
 * `[P#]` Precision Surgical Paragraph Rewriter (`paragraphSurgicalRewrite.ts`)
 *
 * Enables targeted paragraph-level polishing (e.g. fixing flagged paragraphs from
 * the 0-LLM 6-dimension AI-slop detector or author selections) without regenerating
 * the entire chapter. Untouched paragraphs remain byte-identical, and optional
 * `protectedQuotes` are enforced with automatic rollback.
 */

import { splitNumberedParagraphs, type AiSlopParagraphSpan } from '../lint/aiSlopSixDimDetector';
import { detectUnprimedEmotionFlood } from '../prose/negativeMicroProbe';
import {
  evaluateSurgicalPolishConservation,
  type SurgicalPolishConservationReport,
  type SurgicalPolishGuardConfig,
} from '../prose/surgicalPolishGuard';
import { normalizeCreativeJsonEnvelope } from './safeJsonRepair';

export interface SurgicalRewriteTarget {
  paragraphId: string;
  instruction: string;
  protectedQuotes?: readonly string[];
  /** Optional defect kinds driving targeted EP20/EP22 craft rewrite guidance. */
  defectKinds?: readonly string[];
}

export interface SurgicalRewritePlan {
  chapterId: string;
  paragraphs: AiSlopParagraphSpan[];
  targetIds: string[];
  targets: SurgicalRewriteTarget[];
  maxTotalOutputChars: number;
  /** True when EP20 4-layout & `以垫为主` surgical rewrite guidance was injected. */
  ep20GuidanceInjected?: boolean;
  /** Optional deterministic conservation guard enforced before accepting patches. */
  polishConservationGuard?: SurgicalPolishGuardConfig;
}

const EP20_TRIGGER_DEFECT_KINDS = new Set([
  'unprimed_emotion_flood',
  'purple_prose',
  'abstract_emotion_telling',
  'ai_cliche',
]);

const EP20_INSTRUCTION_TRIGGER_RE =
  /unprimed|以垫为主|情感饱和|情绪堆砌|形容词|修饰|紫散文|套话|陈词滥调|堆砌|词藻|字面布局/i;

export const EP20_SURGICAL_REWRITE_GUIDANCE = [
  '【EP20 字面布局与「以垫为主」外科改稿指引】',
  '1) 以垫为主（先垫底再释放）：写美先垫平庸/粗糙，写爱先垫冷淡/克制，写痛先垫寻常细节——严禁无反差铺垫直接倾泻高强情绪词或华丽形容词。',
  '2) 四类字面布局择一重构（不止做机械删词）：',
  '   - 多多益善：同向精准意象短簇蓄势（慎防堆腻）；',
  '   - 万里挑一：同义词簇只保留最钉死情境的 1 词 1 句；',
  '   - 对立平分：正反意象/温度等量对冲（以冷衬热、以静衬痛）；',
  '   - 数三：三拍递进或二同第三转折落拍。',
  '3) 保留作者原本词汇品味与口语质感，绝不替作者强换浮夸紫散文或生僻辞藻。',
].join('\n');

/**
 * Build concise EP20 4-lexical-layout & `以垫为主` surgical rewrite guidance when triggered
 * by `unprimedEmotionFlood` or adjective/cliché clutter.
 */
export function buildEp20SurgicalRewriteGuidance(input: {
  targets: readonly SurgicalRewriteTarget[];
  targetTexts: readonly string[];
}): string | null {
  const defectTriggered = input.targets.some((t) =>
    (t.defectKinds ?? []).some((k) => EP20_TRIGGER_DEFECT_KINDS.has(k)),
  );
  const instructionTriggered = input.targets.some((t) =>
    EP20_INSTRUCTION_TRIGGER_RE.test(t.instruction),
  );
  const floodTriggered =
    !defectTriggered && !instructionTriggered
      ? detectUnprimedEmotionFlood(input.targetTexts.join('\n')).detected
      : false;
  if (!defectTriggered && !instructionTriggered && !floodTriggered) return null;
  return EP20_SURGICAL_REWRITE_GUIDANCE;
}

export interface SurgicalRewriteMessage {
  role: 'system' | 'user';
  content: string;
}

export interface SurgicalRewritePatchDiff {
  paragraphId: string;
  before: string;
  after: string;
}

export interface SurgicalRewriteApplyResult {
  ok: boolean;
  outputText: string;
  rolledBack: boolean;
  appliedParagraphIds: string[];
  diffs: SurgicalRewritePatchDiff[];
  error?: string;
  conservationReport?: SurgicalPolishConservationReport;
}

/**
 * Render chapter text annotated with `[P1]`, `[P2]`, ... tags for surgical targeting.
 */
export function annotateParagraphsForSurgicalRewrite(chapterText: string): {
  paragraphs: AiSlopParagraphSpan[];
  annotatedText: string;
} {
  const paragraphs = splitNumberedParagraphs(chapterText);
  const annotatedText = paragraphs.map((p) => `[${p.paragraphId}] ${p.text}`).join('\n');
  return { paragraphs, annotatedText };
}

/**
 * Build a surgical rewrite plan & prompt for a subset of `[P#]` paragraphs,
 * supplying immediate neighbor paragraphs (`P#-1`, `P#+1`) as read-only context.
 */
export function buildSurgicalRewriteRequest(input: {
  chapterId: string;
  chapterText: string;
  targets: readonly SurgicalRewriteTarget[];
  styleGuidance?: string;
  polishConservationGuard?: SurgicalPolishGuardConfig;
}): { plan: SurgicalRewritePlan; messages: SurgicalRewriteMessage[] } {
  const paragraphs = splitNumberedParagraphs(input.chapterText);
  const byId = new Map(paragraphs.map((p) => [p.paragraphId, p]));

  if (input.targets.length === 0) {
    throw new Error('局部段落改写至少需要指定一个 [P#] 目标段落。');
  }

  const targetIds: string[] = [];
  const normalizedTargets: SurgicalRewriteTarget[] = [];
  const seen = new Set<string>();

  for (const t of input.targets) {
    const id = t.paragraphId.trim().toUpperCase();
    if (!byId.has(id)) {
      throw new Error(`目标段落 "${t.paragraphId}" 不存在于当前正文。`);
    }
    if (seen.has(id)) {
      throw new Error(`目标段落 "${id}" 重复指定。`);
    }
    seen.add(id);
    targetIds.push(id);
    normalizedTargets.push({
      paragraphId: id,
      instruction: t.instruction.trim() || '精修表达，去除机械套话并保持原有事实与节奏。',
      ...(t.protectedQuotes?.length ? { protectedQuotes: [...t.protectedQuotes] } : {}),
      ...(t.defectKinds?.length ? { defectKinds: [...t.defectKinds] } : {}),
    });
  }

  // Build compact context windows around targets (read-only neighbors + editable targets)
  const includeIndices = new Set<number>();
  for (const id of targetIds) {
    const span = byId.get(id)!;
    includeIndices.add(span.paragraphIndex - 1);
    includeIndices.add(span.paragraphIndex);
    includeIndices.add(span.paragraphIndex + 1);
  }

  const contextLines = paragraphs
    .filter((p) => includeIndices.has(p.paragraphIndex))
    .map((p) => {
      const tag = seen.has(p.paragraphId)
        ? `${p.paragraphId}|EDITABLE`
        : `${p.paragraphId}|READONLY`;
      return `[${tag}] ${p.text}`;
    })
    .join('\n');

  const targetTextTotal = targetIds.reduce((sum, id) => sum + (byId.get(id)?.text.length ?? 0), 0);
  const maxTotalOutputChars = Math.max(400, Math.ceil(targetTextTotal * 1.6));

  const targetTexts = targetIds.map((id) => byId.get(id)?.text ?? '');
  const ep20Guidance = buildEp20SurgicalRewriteGuidance({
    targets: normalizedTargets,
    targetTexts,
  });

  const plan: SurgicalRewritePlan = {
    chapterId: input.chapterId,
    paragraphs,
    targetIds,
    targets: normalizedTargets,
    maxTotalOutputChars,
    ...(ep20Guidance ? { ep20GuidanceInjected: true } : {}),
    ...(input.polishConservationGuard
      ? { polishConservationGuard: input.polishConservationGuard }
      : {}),
  };

  const system = [
    '你是 Closure `[P#]` 精准局部段落改写器。',
    '只改写标注为 EDITABLE 的目标段落，严禁改动 READONLY 上下文段落，严禁编造新事件、新人物或修改已有事实/称谓/否定关系。',
    '若目标段落指定了 protectedQuotes（受保护台词/原句），必须一字不差地保留且只出现一次。',
    '严格输出单个 JSON 对象：{"rewrites":[{"paragraphId":"P3","text":"改写后的该段正文（不含[P3]标签）"}]}。',
  ].join('\n');

  const user = [
    ...(input.styleGuidance?.trim()
      ? [`【文风与去 AI 味参考】\n${input.styleGuidance.trim()}`]
      : []),
    ...(ep20Guidance ? [ep20Guidance] : []),
    `【改写任务列表】\n${JSON.stringify(normalizedTargets)}`,
    `【局部上下文窗（仅改 EDITABLE 段）】\n${contextLines}`,
  ].join('\n\n');

  return {
    plan,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
}

/**
 * Deterministically splice `[P#]` rewrites back into `originalText`.
 * Enforces:
 * - Only authorized `targetIds` may be modified
 * - No duplicate paragraph IDs
 * - No residual `[P#]` tag prefix leaking into prose
 * - Protected quotes inside target paragraphs remain intact (else full rollback)
 * - Untouched paragraphs stay byte-identical
 */
export function applySurgicalParagraphRewrites(input: {
  plan: SurgicalRewritePlan;
  originalText: string;
  raw: string;
}): SurgicalRewriteApplyResult {
  const rollback = (
    error: string,
    conservationReport?: SurgicalPolishConservationReport,
  ): SurgicalRewriteApplyResult => ({
    ok: false,
    outputText: input.originalText,
    rolledBack: true,
    appliedParagraphIds: [],
    diffs: [],
    error,
    ...(conservationReport ? { conservationReport } : {}),
  });

  const envelope = normalizeCreativeJsonEnvelope<Record<string, unknown>>(input.raw, {
    root: 'object',
    maxChars: 240_000,
    allowedRootFields: ['rewrites'],
    requiredRootFields: ['rewrites'],
  });
  if (!envelope.ok || !envelope.value) {
    return rollback(envelope.issues[0]?.message ?? '局部改写输出不是合法 JSON。');
  }

  const rawRewrites = envelope.value.rewrites;
  if (!Array.isArray(rawRewrites) || rawRewrites.length === 0) {
    return rollback('局部改写输出缺少非空 rewrites 数组。');
  }

  const hadCrlf = input.originalText.includes('\r\n');
  const normalizedOriginal = hadCrlf
    ? input.originalText.replace(/\r\n/g, '\n')
    : input.originalText;

  const spanById = new Map(input.plan.paragraphs.map((p) => [p.paragraphId, p]));
  const targetById = new Map(input.plan.targets.map((t) => [t.paragraphId, t]));
  const seen = new Set<string>();
  let totalChars = 0;

  const edits: Array<{ span: AiSlopParagraphSpan; replacement: string }> = [];

  for (const item of rawRewrites) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return rollback('rewrites 条目必须为对象。');
    }
    const row = item as Record<string, unknown>;
    const pid = typeof row.paragraphId === 'string' ? row.paragraphId.trim().toUpperCase() : '';
    const text = typeof row.text === 'string' ? row.text.trim() : '';

    if (!pid || !targetById.has(pid)) {
      return rollback(`试图越权改写未授权段落 "${pid || '<empty>'}"，已回退。`);
    }
    if (seen.has(pid)) {
      return rollback(`段落 "${pid}" 在 rewrites 中重复出现，已回退。`);
    }
    if (!text) {
      return rollback(`段落 "${pid}" 改写结果为空，已回退。`);
    }

    const span = spanById.get(pid);
    if (!span || normalizedOriginal.slice(span.start, span.end) !== span.text) {
      return rollback(`原稿已变化，段落 "${pid}" 偏移失配，已回退。`);
    }

    // Strip accidental `[P3]` echo prefix if the model copied it
    const cleaned = text
      .replace(/\r\n/g, '\n')
      .replace(new RegExp(`^\\[${pid}(?:\\|EDITABLE)?\\]\\s*`), '')
      .trim();
    if (!cleaned) {
      return rollback(`段落 "${pid}" 剥离标签后正文为空，已回退。`);
    }

    // Verify per-paragraph protected quotes
    const targetSpec = targetById.get(pid)!;
    for (const quote of targetSpec.protectedQuotes ?? []) {
      const normalizedQuote = quote.replace(/\r\n/g, '\n');
      const first = cleaned.indexOf(normalizedQuote);
      if (first < 0) {
        return rollback(`段落 "${pid}" 改写后丢失受保护引文（${quote.slice(0, 20)}），已回退。`);
      }
      if (cleaned.indexOf(normalizedQuote, first + 1) >= 0) {
        return rollback(
          `段落 "${pid}" 改写后重复出现受保护引文（${quote.slice(0, 20)}），已回退。`,
        );
      }
    }

    seen.add(pid);
    totalChars += cleaned.length;
    edits.push({ span, replacement: cleaned });
  }

  if (totalChars > input.plan.maxTotalOutputChars) {
    return rollback(
      `局部改写总字数 ${totalChars} 超出篇幅预算 ${input.plan.maxTotalOutputChars}，已回退。`,
    );
  }

  let outputText = normalizedOriginal;
  const diffs: SurgicalRewritePatchDiff[] = [];

  for (const edit of [...edits].sort((a, b) => b.span.start - a.span.start)) {
    outputText =
      outputText.slice(0, edit.span.start) + edit.replacement + outputText.slice(edit.span.end);
  }
  const conservationGuard = input.plan.polishConservationGuard;
  let conservationReport: SurgicalPolishConservationReport | undefined;
  if (conservationGuard && conservationGuard.enabled !== false) {
    conservationReport = evaluateSurgicalPolishConservation({
      before: normalizedOriginal,
      after: outputText,
      config: conservationGuard,
    });
    if (!conservationReport.ok) {
      return rollback(
        `局部改写未通过确定性守恒校验，已全量回退：${conservationReport.violations.join(' ')}`,
        conservationReport,
      );
    }
  }

  if (hadCrlf) {
    outputText = outputText.replace(/\n/g, '\r\n');
  }

  for (const edit of [...edits].sort((a, b) => a.span.paragraphIndex - b.span.paragraphIndex)) {
    diffs.push({
      paragraphId: edit.span.paragraphId,
      before: edit.span.text,
      after: edit.replacement,
    });
  }

  return {
    ok: true,
    outputText,
    rolledBack: false,
    appliedParagraphIds: diffs.map((d) => d.paragraphId),
    diffs,
    ...(conservationReport ? { conservationReport } : {}),
  };
}
