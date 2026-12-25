import {
  STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO,
  STEPPED_WINDOW_DEFAULT_K,
  encodeColumnarKvSnapshot,
  selectSteppedFoldPrefix,
  shouldEnableStablePrefixCache,
  type ColumnarKvRow,
  type ColumnarKvSnapshotResult,
} from '@closure/desktop-agent';
import {
  DEFAULT_STABLE_PREFIX_MIN_CHARS,
  sliceUtf8Tail,
  type GenerationMessage,
} from '@closure/shared-contracts';
import * as pg from './deepInquiry/deepInquiryPromptGuard';
import * as sb from './deepInquiry/sisterPromptBudget';

export * from './deepInquiry/sisterPromptBudget';

export const DEFAULT_BRANCH_SOFT_TOKEN_THRESHOLD = 48_000;
export const DEFAULT_BRANCH_TOOL_FOLD_BYTES = pg.DI_BRANCH_TOOL_FOLD_BYTES;
export const DEFAULT_BRANCH_HISTORY_FOLD_BYTES = pg.DI_BRANCH_HISTORY_FOLD_BYTES;
const BRANCH_FOLD_MIN_CHARS = 1_200;
const BRANCH_FOLD_HEAD_BYTES = 960;
const BRANCH_FOLD_TAIL_BYTES = 480;
const BRANCH_FOLD_MARKER = '[branch-stepped-fold:';
const BRANCH_HISTORY_FOLD_MARKER = '[branch-history-fold:';
const uLen = sb.utf8ByteLength;
const clampUtf8 = pg.clampUtf8;

export function shouldAttachInquiryCacheControl(systemPrompt: string): boolean {
  return shouldEnableStablePrefixCache(systemPrompt, DEFAULT_STABLE_PREFIX_MIN_CHARS);
}

export interface SisterColumnarPromptInput {
  readonly rootQuestion: string;
  readonly cardId: string;
  readonly sisterId: string;
  readonly sisterPersona: string;
  readonly question: string;
  readonly rulesSummary?: string;
  readonly novelContextMarkdown?: string;
  readonly openContradictionsMarkdown?: string;
  readonly unifiedBundleLabel?: string;
  readonly unifiedBundleMarkdown?: string;
  readonly pageEvidenceSnippets?: readonly string[];
  readonly webEvidenceText?: string;
  readonly round: number;
  readonly maxEvidenceRounds: number;
  readonly isFinalRound: boolean;
  readonly toolTraceCount: number;
  readonly steerSection?: string;
  readonly roundTranscriptParts?: readonly string[];
  readonly maxUserPromptBytes?: number;
}

/**
 * Encodes DeepInquiry Sister multi-round prompts into a byte-stable cold prefix
 * and a dynamic tail while strictly honoring `maxUserPromptBytes` (default 120 KB).
 */
export function buildSisterColumnarTurnPrompt(
  input: SisterColumnarPromptInput,
): ColumnarKvSnapshotResult {
  const maxPromptBytes = Math.max(
    4_096,
    input.maxUserPromptBytes ?? sb.SISTER_USER_PROMPT_MAX_BYTES,
  );
  const tailReserve = Math.min(
    sb.SISTER_DYNAMIC_TAIL_RESERVE_BYTES,
    Math.floor(maxPromptBytes * 0.2),
  );
  const coreStableSections: string[] = [
    `## 根问题\n${input.rootQuestion}`,
    `## 本卡专属追问\n${input.question}`,
    ...(input.rulesSummary &&
    !(input.novelContextMarkdown ?? '').includes('【项目文风与尺度创作规则')
      ? [input.rulesSummary]
      : []),
    ...(input.novelContextMarkdown
      ? [`## 小说现有上下文与认知门禁\n${input.novelContextMarkdown}`]
      : []),
    ...(input.openContradictionsMarkdown?.trim()
      ? [`## 开放矛盾\n${input.openContradictionsMarkdown.trim()}`]
      : []),
  ];

  const rows: ColumnarKvRow[] = [
    {
      id: input.cardId,
      stable: { sisterId: input.sisterId, sisterPersona: input.sisterPersona },
      dynamic: {
        round: input.round,
        remainingRounds: Math.max(0, input.maxEvidenceRounds - input.round),
        toolTraceCount: input.toolTraceCount,
      },
    },
  ];
  const catalogTitle = 'Sister Investigation Stable Catalog';
  const dynamicTitle = 'Sister Round Telemetry (Index-Aligned)';
  const dynamicScalars = {
    round: input.round,
    maxEvidenceRounds: input.maxEvidenceRounds,
    isFinalRound: input.isFinalRound,
  };

  const stablePrefixCeiling = Math.max(2_048, maxPromptBytes - tailReserve);
  const measureCore = (sections: readonly string[]): number =>
    uLen(
      encodeColumnarKvSnapshot({ catalogTitle, dynamicTitle, stableSections: [...sections], rows })
        .stablePrefix,
    );
  let coreStableBytes = measureCore(coreStableSections);
  if (coreStableBytes > stablePrefixCeiling) {
    const target = Math.max(
      0,
      stablePrefixCeiling - measureCore([]) - coreStableSections.length * 4,
    );
    const headCount = Math.min(2, coreStableSections.length);
    let usedHead = 0;
    for (let i = 0; i < headCount; i += 1) {
      coreStableSections[i] = clampUtf8(coreStableSections[i]!, Math.floor(target * 0.25));
      usedHead += uLen(coreStableSections[i]!);
    }
    const tailPool = Math.max(0, target - usedHead);
    const tailSizes = coreStableSections.slice(headCount).map(uLen);
    const tailSum = Math.max(
      1,
      tailSizes.reduce((a, b) => a + b, 0),
    );
    for (let i = headCount; i < coreStableSections.length; i += 1) {
      const sz = tailSizes[i - headCount]!;
      coreStableSections[i] = clampUtf8(
        coreStableSections[i]!,
        tailSum > tailPool ? Math.floor((tailPool * sz) / tailSum) : sz,
      );
    }
    coreStableBytes = measureCore(coreStableSections);
  }

  const scale = maxPromptBytes / sb.SISTER_USER_PROMPT_MAX_BYTES;
  const headers = [
    `## 统一只读检索补充视野${input.unifiedBundleLabel ? `（${input.unifiedBundleLabel}）` : ''}\n`,
    '## 本地材料双页标摘录\n',
    '## 外部多源考据线索\n',
  ] as const;
  const buildVars = (caps: readonly [number, number, number]): [string, string, string] => [
    input.unifiedBundleMarkdown?.trim()
      ? sb.budgetUnifiedBundleMarkdown(input.unifiedBundleMarkdown, caps[0])
      : '',
    input.pageEvidenceSnippets?.length
      ? sb.budgetPageEvidenceSnippets(input.pageEvidenceSnippets, caps[1])
      : '',
    input.webEvidenceText?.trim() ? sb.budgetWebEvidenceText(input.webEvidenceText, caps[2]) : '',
  ];
  let vars = buildVars([
    Math.floor(sb.SISTER_UNIFIED_BUNDLE_MAX_BYTES * scale),
    Math.floor(sb.SISTER_PAGE_EVIDENCE_MAX_BYTES * scale),
    Math.floor(sb.SISTER_WEB_EVIDENCE_MAX_BYTES * scale),
  ]);
  const desired = vars.map((b) => (b ? uLen(b) : 0)) as [number, number, number];
  const hdrSum = vars.reduce((s, b, i) => s + (b ? 2 + uLen(headers[i]!) : 0), 0);
  const availVar = Math.max(0, stablePrefixCeiling - coreStableBytes - hdrSum);
  if (desired[0] + desired[1] + desired[2] > availVar) {
    const [u, p, w] = sb.allocateVariableSectionBudgets(desired, availVar);
    vars = [
      desired[0] > u ? buildVars([u, 0, 0])[0] : vars[0],
      desired[1] > p ? buildVars([0, p, 0])[1] : vars[1],
      desired[2] > w ? buildVars([0, 0, w])[2] : vars[2],
    ];
  }
  const stableSections = [
    ...coreStableSections,
    ...vars.map((b, i) => (b ? `${headers[i]}${b}` : '')).filter(Boolean),
  ];
  const rawSteer = input.steerSection?.trim();
  const steerTrimmed = rawSteer
    ? clampUtf8(rawSteer, Math.max(512, Math.floor(tailReserve * 0.65)))
    : undefined;
  const transcriptHeading = `## 前序只读取证轮次实证记录（当前第 ${input.round}/${input.maxEvidenceRounds} 轮）`;
  const transcriptDirective = input.isFinalRound
    ? '【末轮收束强制令】已达本卡有界只读取证轮次上限，本轮禁止再发出 `<sister_tool_call>`；请严格基于以上已取得的真实证据输出最终 Markdown 定稿与末尾 JSON。'
    : '请根据新增实证决定：若已足够请直接输出最终 Markdown 定稿；若仍有精确缺口可继续发出 `<sister_tool_call>`（勿重复已调参数）。';

  const dynamicSections: string[] = steerTrimmed ? [steerTrimmed] : [];
  if (input.roundTranscriptParts?.length) {
    const baseFullBytes = uLen(
      encodeColumnarKvSnapshot({
        catalogTitle,
        dynamicTitle,
        stableSections,
        rows,
        dynamicScalars,
        dynamicSections: [...dynamicSections, transcriptHeading, transcriptDirective],
      }).fullText,
    );
    const budgeted = sb.budgetRoundTranscriptParts(
      input.roundTranscriptParts,
      Math.max(0, maxPromptBytes - baseFullBytes - 2),
    );
    dynamicSections.push(transcriptHeading, ...(budgeted ? [budgeted] : []), transcriptDirective);
  }
  const encoded = encodeColumnarKvSnapshot({
    catalogTitle,
    dynamicTitle,
    stableSections,
    rows,
    dynamicScalars,
    dynamicSections,
  });
  if (uLen(encoded.fullText) <= maxPromptBytes) return encoded;
  const clampedTail = clampUtf8(
    encoded.dynamicTail,
    Math.max(0, maxPromptBytes - uLen(encoded.stablePrefix) - 2),
  );
  const fullText = clampUtf8(
    clampedTail ? `${encoded.stablePrefix}\n\n${clampedTail}` : encoded.stablePrefix,
    maxPromptBytes,
  );
  return { ...encoded, dynamicTail: clampedTail, fullText };
}

/** Budgets Sister late-steer revision prompt (`baseUserPrompt + finalBody + steers`) while strictly protecting `steerLines`. */
export function buildBudgetedSisterLateSteerPrompt(input: {
  readonly baseUserPrompt: string;
  readonly finalBody: string;
  readonly steerLines: readonly string[];
  readonly systemBytes?: number;
  readonly maxBytes?: number;
}): string {
  const maxUser = Math.max(
    0,
    (input.maxBytes ?? pg.DI_SISTER_FOLLOWUP_MAX_BYTES) - (input.systemBytes ?? 0),
  );
  if (maxUser <= 0) return '';
  const steerBlock = `## 作者刚刚追发的实时修正指令\n${input.steerLines.join('\n')}\n\n请将上述实时指令无损融入修订定稿：`;
  const raw = `${input.baseUserPrompt}\n\n## 初稿\n${input.finalBody}\n\n${steerBlock}`;
  if (uLen(raw) <= maxUser) return raw;
  const safeSteer = clampUtf8(
    steerBlock,
    Math.min(16_000, maxUser, Math.max(512, Math.floor(maxUser * 0.5))),
  );
  const pool = Math.max(0, maxUser - uLen(safeSteer) - uLen('\n\n## 初稿\n') - 4);
  if (pool < 64) return safeSteer;
  const [bCap, dCap] = sb.allocateVariableSectionBudgets(
    [uLen(input.baseUserPrompt), uLen(input.finalBody), 0],
    pool,
  );
  return [
    bCap ? clampUtf8(input.baseUserPrompt, bCap) : '',
    dCap ? `## 初稿\n${clampUtf8(input.finalBody, dCap)}` : '',
    safeSteer,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Budgets R40 sidecar consultation prompt (`cardContext + priorConsults + retrieval`) with structured Q/A records. */
export function buildBudgetedR40ConsultPrompt(input: {
  readonly rootQuestion: string;
  readonly rulesSummary?: string;
  readonly retrievalLabel?: string;
  readonly retrievalMarkdown?: string;
  readonly cardShaPrefix: string;
  readonly cardContext: string;
  readonly priorConsults: ReadonlyArray<{
    readonly question: string;
    readonly answerMarkdown: string;
  }>;
  readonly question: string;
  readonly systemBytes?: number;
  readonly maxBytes?: number;
}): string {
  const maxBytes = input.maxBytes ?? pg.DI_SISTER_FOLLOWUP_MAX_BYTES;
  const scale = Math.max(1, maxBytes / pg.DI_SISTER_FOLLOWUP_MAX_BYTES);
  const priorItems = input.priorConsults.map((p) => `Q: ${p.question}\nA: ${p.answerMarkdown}`);
  return pg.assembleThreeSlotBudgetedPrompt({
    prefixSections: [
      `## 原推演根问题\n${clampUtf8(input.rootQuestion, 6_000)}`,
      input.rulesSummary ? clampUtf8(input.rulesSummary, 10_000) : '',
    ],
    suffixSections: [`## 作者本次追问\n${clampUtf8(input.question, 8_000)}`],
    slots: [
      {
        header: `## 关联只读检索与认知门禁视野（${input.retrievalLabel ?? ''}）\n`,
        raw: input.retrievalMarkdown ?? '',
        cap: Math.floor(26_000 * scale),
        mode: 'unified',
      },
      {
        header: `## 已封存卡片全文（SHA-256: ${input.cardShaPrefix}）\n`,
        raw: input.cardContext,
        cap: Math.floor(64_000 * scale),
        mode: 'card',
      },
      {
        header: '## 历史追问上下文\n',
        raw: priorItems.join('\n\n'),
        items: priorItems,
        cap: Math.floor(36_000 * scale),
        mode: 'newest-blocks',
      },
    ],
    systemBytes: input.systemBytes,
    maxBytes,
  });
}

function measureMsg(msg: GenerationMessage): { bytes: number; tokens: number } {
  const c =
    typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content.map((p) => (p.type === 'text' ? p.text : JSON.stringify(p))).join('\n')
        : '';
  let extraBytes = 0;
  let extraChars = 0;
  if (msg.role === 'assistant') {
    if (msg.reasoning_content) {
      extraBytes += uLen(msg.reasoning_content);
      extraChars += msg.reasoning_content.length;
    }
    for (const tc of msg.toolCalls ?? []) {
      extraBytes += uLen(tc.name) + uLen(tc.arguments);
      extraChars += tc.name.length + tc.arguments.length;
    }
  }
  return { bytes: uLen(c) + extraBytes + 24, tokens: Math.ceil((c.length + extraChars) / 3) + 8 };
}

function foldBranchText(
  content: string,
  marker: string,
  notice: string,
  headBytes: number,
  tailBytes: number,
): string | undefined {
  if (content.includes(marker)) return undefined;
  const head = sb.sliceUtf8Safe(content, headBytes).trimEnd();
  const tail = sliceUtf8Tail(content, tailBytes).trimStart();
  const folded = `${head}\n\n${marker} ${notice}]\n\n${tail}`;
  return uLen(folded) < uLen(content) ? folded : undefined;
}

export interface BranchSteppedFoldOptions {
  readonly softTokenThreshold?: number;
  readonly softToolFoldBytes?: number;
  readonly hardHistoryFoldBytes?: number;
  readonly stepSize?: number;
  readonly hysteresisRatio?: number;
  readonly preserveTailMessages?: number;
  readonly minFoldChars?: number;
}

export interface BranchSteppedFoldResult {
  readonly foldedCount: number;
  readonly estimatedTokens: number;
  readonly targetTokens: number;
  readonly foldEndExclusive: number;
  readonly totalBytes: number;
}

/** In-place K-stepped UTF-8 watermark folding (140 KB tools / 260 KB assistant & findings) for Shadow Branch. */
export function foldBranchMessagesSteppedInPlace(
  messages: GenerationMessage[],
  opts?: BranchSteppedFoldOptions,
): BranchSteppedFoldResult {
  const hasTokenCap = opts?.softTokenThreshold !== undefined;
  const maxTokens = Math.max(
    512,
    Math.floor(opts?.softTokenThreshold ?? DEFAULT_BRANCH_SOFT_TOKEN_THRESHOLD),
  );
  const toolFoldBytes = Math.max(
    4_096,
    Math.floor(opts?.softToolFoldBytes ?? DEFAULT_BRANCH_TOOL_FOLD_BYTES),
  );
  const historyFoldBytes = Math.max(
    toolFoldBytes + 8_192,
    Math.floor(opts?.hardHistoryFoldBytes ?? DEFAULT_BRANCH_HISTORY_FOLD_BYTES),
  );
  const minFoldChars = Math.max(256, Math.floor(opts?.minFoldChars ?? BRANCH_FOLD_MIN_CHARS));
  const preserveTail = Math.max(2, Math.floor(opts?.preserveTailMessages ?? 4));
  const hysteresis = opts?.hysteresisRatio ?? STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO;

  let totalTokens = 0;
  let totalBytes = 0;
  for (const msg of messages) {
    const m = measureMsg(msg);
    totalTokens += m.tokens;
    totalBytes += m.bytes;
  }
  if (totalBytes <= toolFoldBytes && !(hasTokenCap && totalTokens > maxTokens)) {
    return {
      foldedCount: 0,
      estimatedTokens: totalTokens,
      targetTokens: Math.floor(maxTokens * hysteresis),
      foldEndExclusive: 0,
      totalBytes,
    };
  }

  let foldedCount = 0;
  let lastFoldEnd = 0;
  let lastTargetTokens = Math.floor(maxTokens * hysteresis);
  const applyContent = (idx: number, content: string) => {
    const msg = messages[idx];
    if (!msg) return;
    const before = measureMsg(msg);
    const next = { ...msg, content };
    const after = measureMsg(next);
    messages[idx] = next;
    totalTokens = Math.max(0, totalTokens - Math.max(0, before.tokens - after.tokens));
    totalBytes = Math.max(0, totalBytes - Math.max(0, before.bytes - after.bytes));
    foldedCount += 1;
  };
  const runToolFoldPass = (useBytes: boolean) => {
    const prepared = new Map<number, string>();
    const candidates: Array<{ index: number; reducibleTokens: number }> = [];
    for (let i = 2; i < messages.length; i += 1) {
      const msg = messages[i]!;
      if (msg.role !== 'tool' || ('reasoningSignature' in msg && Boolean(msg.reasoningSignature)))
        continue;
      const raw = msg.content ?? '';
      if (raw.length < minFoldChars) continue;
      const folded = foldBranchText(
        raw,
        BRANCH_FOLD_MARKER,
        `原 ${raw.length} 字符/${uLen(raw)} B 已按 K=${STEPPED_WINDOW_DEFAULT_K} 阶梯折叠以稳定前缀缓存，首尾锚点已保留`,
        BRANCH_FOLD_HEAD_BYTES,
        BRANCH_FOLD_TAIL_BYTES,
      );
      if (!folded) continue;
      const before = measureMsg(msg);
      const after = measureMsg({ ...msg, content: folded });
      const saved = useBytes ? before.bytes - after.bytes : before.tokens - after.tokens;
      if (saved > 0) {
        prepared.set(i, folded);
        candidates.push({ index: i, reducibleTokens: saved });
      }
    }
    const plan = selectSteppedFoldPrefix({
      totalItems: messages.length,
      currentTokens: useBytes ? totalBytes : totalTokens,
      maxTokens: useBytes ? toolFoldBytes : maxTokens,
      candidates,
      stepSize: opts?.stepSize ?? STEPPED_WINDOW_DEFAULT_K,
      hysteresisRatio: hysteresis,
      preserveTailItems: preserveTail,
    });
    if (!useBytes) lastTargetTokens = plan.targetTokens;
    lastFoldEnd = Math.max(lastFoldEnd, plan.foldEndExclusive);
    for (const idx of plan.selectedIndices) {
      const folded = prepared.get(idx);
      if (folded) applyContent(idx, folded);
    }
  };
  if (hasTokenCap && totalTokens > maxTokens) runToolFoldPass(false);
  if (totalBytes > toolFoldBytes) runToolFoldPass(true);
  if (totalBytes > historyFoldBytes) {
    const targetBytes = Math.floor(historyFoldBytes * hysteresis);
    const applyFold = (idx: number, label: string, headBytes = 640) => {
      const msg = messages[idx];
      if (
        !msg ||
        typeof msg.content !== 'string' ||
        (msg.role === 'assistant' && msg.reasoningSignature) ||
        uLen(msg.content) <= headBytes + 320
      )
        return;
      const folded = foldBranchText(
        msg.content,
        BRANCH_HISTORY_FOLD_MARKER,
        `${label} 原 ${uLen(msg.content)} B 已压缩为摘要以防长循环破窗`,
        headBytes,
        240,
      );
      if (folded) applyContent(idx, folded);
    };
    for (
      let i = Math.max(2, messages.length - preserveTail) - 1;
      i >= 2 && totalBytes > targetBytes;
      i -= 1
    ) {
      const r = messages[i]?.role;
      if (r === 'tool') applyFold(i, '早期工具输出', 480);
      else if (r === 'assistant') applyFold(i, '早期助手推演');
      else if (r === 'user') applyFold(i, '早期用户指令');
    }
    if (totalBytes > historyFoldBytes && messages[1]?.role === 'user')
      applyFold(1, '首轮推演背景 findings', 4_000);
  }
  return {
    foldedCount,
    estimatedTokens: totalTokens,
    targetTokens: lastTargetTokens,
    foldEndExclusive: lastFoldEnd,
    totalBytes,
  };
}
