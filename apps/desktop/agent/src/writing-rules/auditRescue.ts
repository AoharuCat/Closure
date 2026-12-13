import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, dirname, join } from 'node:path';
import {
  AUDIT_RESCUE_GUARD_THRESHOLDS,
  auditRescueResultSchema,
  splitChapterFrontmatter,
  validateAuditRescueRevision,
  type AuditRescueAnchorSpan,
  type AuditRescueCandidate,
  type AuditRescueGuardReport,
  type AuditRescueRequest,
  type AuditRescueResult,
  type AuditRescueStrategy,
  type AuditRescueStrictness,
} from '@closure/shared-contracts';
import {
  loadClosureFictionCatalog,
  type LoadedClosureFictionPack,
} from '../lint/fictionRulesetLoader';

export interface AuditRescueCandidateGeneratorInput {
  anchor: AuditRescueAnchorSpan;
  strategy: AuditRescueStrategy;
  strictnessLevel: AuditRescueStrictness;
  preserveWordCount: boolean;
  surroundingBefore: string;
  surroundingAfter: string;
  platformRejectionReason?: string;
}

export interface RunAuditRescueDeps {
  /** 待急救的原章节全文；未传时尝试从 `<projectPath>/chapters/<chapterId>.md` 读取 */
  chapterText?: string;
  /** LLM 微创转译生成函数；未注入或生成未通过门禁时返回显式需手动/重试提示，绝不静默灌入静态套话模板 */
  generateCandidate?: (input: AuditRescueCandidateGeneratorInput) => Promise<string>;
  /** 原章 VIP 计费字数底线（可选，用于机械门禁校验） */
  vipWordCountFloor?: number;
  /** 是否落盘保存未删减原稿快照（默认 true） */
  saveSnapshot?: boolean;
  /** 是否允许成人轨语境（默认按语境判定，用于后端 `isBenignBreathContext` 消歧） */
  allowAdultTrack?: boolean;
}

export type RunAuditRescueResult = AuditRescueResult & {
  /** 当 LLM 不可用或未能产出通过门禁的候选时为 true，提醒作者重试或手动修改 */
  manualInterventionRequired?: boolean;
  /** 显式说明为何未自动填充候选及建议的下一步动作 */
  manualInterventionNotice?: string;
};

export interface AppliedAuditRescuePatchResult {
  patchedText: string;
  guardReport: AuditRescueGuardReport;
}

const BUILTIN_DIRECT_REDLINE_TERMS = [
  '赤身裸体',
  '赤裸',
  '一丝不挂',
  '交合',
  '抽插',
  '肉体交缠',
  '呻吟喘息',
  '呻吟',
  '喘息',
  '高潮痉挛',
  '下体灼热',
  '双腿之间',
  '下身',
  '酥胸',
  '缠绵',
  '春光',
  '靡丽',
] as const;

const BUILTIN_COOCCURRENCE_PARTS = [
  '胸口',
  '胸前',
  '腰腹',
  '小腹',
  '大腿内侧',
  '裙摆下',
  '衣襟内',
  '衬衫下摆',
  '锁骨下方',
] as const;

const BUILTIN_COOCCURRENCE_ACTIONS = [
  '揉捏',
  '探入',
  '摩挲',
  '吮吸',
  '啃咬',
  '抵住',
  '顶弄',
  '剥去',
  '褪下',
] as const;

const STRICT_JJWXC_EXTRA_TERMS = [
  '舌尖撬开',
  '唇舌交缠',
  '衣衫尽褪',
  '寸缕未着',
  '濡湿水声',
] as const;

const SENSUAL_BREATH_CUE_RE =
  /(床|被褥|锦被|衣衫|衣襟|衣领|锁骨|颈侧|脖颈|耳畔|耳垂|耳廓|嘴唇|唇瓣|唇齿|亲吻|热吻|吻住|拥入|怀里|怀中|腰间|腰肢|腰窝|小腹|下腹|腿间|大腿|肌肤|酥软|酥麻|滚烫|潮红|绯红|缠绵|娇喘|轻喘|低喘|呻吟|情欲|暧昧|贴紧|紧贴|抚摸|摩挲|吮|舔|揉捏|褪下|剥去|赤裸|春光|帷幔|帐钩)/u;

const ATHLETIC_ACTION_BREATH_CUE_RE =
  /(跑|奔|冲刺|起跑|跑道|赛场|比赛|训练|单膝|撑地|屈膝|体力|汗|气喘|微微喘息|喘息着抬起头|喘息着站|喘息未定|喘息片刻|喘息了一声|倒吸|激战|战斗|搏斗|交手|逃亡|攀爬|追逐|跃起|落地|跌坐|力竭|疲惫|精疲力尽|草坪|草地|球场|擂台|战场|招式|魔力|觉醒)/u;

/**
 * 后端下沉的「喘息」良性语境判定（WS-3）：
 * - 命中亲密/情欲语境词（`SENSUAL_BREATH_CUE_RE`）→ `false`（视为真实红线风险，需拦截）；
 * - 命中运动/战斗/疲惫语境词（`ATHLETIC_ACTION_BREATH_CUE_RE`）或全龄轨或无任何亲密语境词的孤立「喘息」→ `true`（放行，消除无语境误报）。
 */
export function isBenignBreathContext(
  sentence: string,
  options: { allowAdultTrack?: boolean } = {},
): boolean {
  if (!sentence) return false;
  if (SENSUAL_BREATH_CUE_RE.test(sentence)) return false;
  if (ATHLETIC_ACTION_BREATH_CUE_RE.test(sentence)) return true;
  if (options.allowAdultTrack === false) return true;
  return true;
}

let cachedRedlinePackPromise: Promise<LoadedClosureFictionPack | null> | null = null;

async function getLoadedRedlinePack(): Promise<LoadedClosureFictionPack | null> {
  if (!cachedRedlinePackPromise) {
    cachedRedlinePackPromise = loadClosureFictionCatalog()
      .then((cat) => cat.packs['platform-audit-redline'] ?? null)
      .catch(() => null);
  }
  return cachedRedlinePackPromise;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function codePointCount(text: string): number {
  return Array.from(text).length;
}

const SENTENCE_STOP_CHARS = new Set(['。', '！', '？', '!', '?', '\n']);

function expandToNaturalSentenceSpan(
  fullText: string,
  rawStart: number,
  rawEnd: number,
): { startOffset: number; endOffset: number } {
  let start = Math.max(0, rawStart);
  while (start > 0 && !SENTENCE_STOP_CHARS.has(fullText[start - 1]!)) {
    start -= 1;
  }
  while (start < rawStart && /\s/u.test(fullText[start]!)) {
    start += 1;
  }

  let end = Math.min(fullText.length, rawEnd);
  while (end < fullText.length && !SENTENCE_STOP_CHARS.has(fullText[end]!)) {
    end += 1;
  }
  if (end < fullText.length && fullText[end] !== '\n') {
    end += 1; // 包含句末标点
  }
  return {
    startOffset: start,
    endOffset: Math.max(start + 1, end),
  };
}

interface RawHitSpan {
  startOffset: number;
  endOffset: number;
  matchedTerms: string[];
  riskLevel: 'high_redline' | 'medium_review_risk';
  reason: string;
}

function mergeNonOverlappingAnchorSpans(
  fullText: string,
  rawHits: readonly RawHitSpan[],
): AuditRescueAnchorSpan[] {
  if (rawHits.length === 0) return [];
  const sorted = [...rawHits].sort(
    (a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset,
  );

  const merged: RawHitSpan[] = [];
  for (const hit of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && hit.startOffset <= prev.endOffset) {
      prev.endOffset = Math.max(prev.endOffset, hit.endOffset);
      prev.matchedTerms = Array.from(new Set([...prev.matchedTerms, ...hit.matchedTerms]));
      if (hit.riskLevel === 'high_redline') {
        prev.riskLevel = 'high_redline';
      }
    } else {
      merged.push({
        startOffset: hit.startOffset,
        endOffset: hit.endOffset,
        matchedTerms: [...hit.matchedTerms],
        riskLevel: hit.riskLevel,
        reason: hit.reason,
      });
    }
  }

  return merged.map((span, idx) => ({
    spanId: `anchor-${idx + 1}`,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
    originalText: fullText.slice(span.startOffset, span.endOffset),
    riskLevel: span.riskLevel,
    matchedTerms: span.matchedTerms,
    reason: span.reason,
  }));
}

/**
 * 扫描章节正文中的公开平台机审高频敏感词与 35 字窗口 `[部位词 × 动作词]` 共现锚点区间。
 * 产出的 `AuditRescueAnchorSpan[]` 严格按偏移升序且两两不重叠。
 */
export async function scanPlatformAuditRedlines(
  chapterText: string,
  options?: {
    platformHitKeywords?: readonly string[];
    manualRanges?: readonly { startOffset: number; endOffset: number }[];
    strictnessLevel?: AuditRescueStrictness;
    allowAdultTrack?: boolean;
  },
): Promise<AuditRescueAnchorSpan[]> {
  if (!chapterText) return [];

  // 若作者显式框选了 manualRanges，优先精确采用作者指定范围（并合并重叠区间）
  if (options?.manualRanges && options.manualRanges.length > 0) {
    const manualHits: RawHitSpan[] = options.manualRanges
      .map((r) => ({
        startOffset: Math.max(0, Math.min(chapterText.length - 1, r.startOffset)),
        endOffset: Math.max(1, Math.min(chapterText.length, r.endOffset)),
        matchedTerms: [...(options.platformHitKeywords ?? [])],
        riskLevel: 'high_redline' as const,
        reason: '作者手动框选待转译锚点区间',
      }))
      .filter((r) => r.endOffset > r.startOffset);
    return mergeNonOverlappingAnchorSpans(chapterText, manualHits);
  }

  const frontmatterBlock = splitChapterFrontmatter(chapterText).frontmatter;
  const bodyStartOffset = frontmatterBlock ? frontmatterBlock.length : 0;

  const rawHits: RawHitSpan[] = [];
  const pack = await getLoadedRedlinePack();

  // 1. 平台打回自定义命中词 + 内置高危词
  const explicitPlatformKeywords = new Set(
    (options?.platformHitKeywords ?? []).map((k) => k.trim()).filter(Boolean),
  );
  const directTerms = new Set<string>([
    ...BUILTIN_DIRECT_REDLINE_TERMS,
    ...explicitPlatformKeywords,
    ...(options?.strictnessLevel === 'strict_jjwxc_like' ? STRICT_JJWXC_EXTRA_TERMS : []),
  ]);

  for (const term of directTerms) {
    const re = new RegExp(escapeRegExp(term), 'gu');
    let m: RegExpExecArray | null;
    while ((m = re.exec(chapterText)) !== null) {
      if (m.index < bodyStartOffset) continue;
      const expanded = expandToNaturalSentenceSpan(chapterText, m.index, m.index + m[0].length);
      if (
        term === '喘息' &&
        !explicitPlatformKeywords.has('喘息') &&
        isBenignBreathContext(chapterText.slice(expanded.startOffset, expanded.endOffset), {
          allowAdultTrack: options?.allowAdultTrack,
        })
      ) {
        continue;
      }
      rawHits.push({
        startOffset: expanded.startOffset,
        endOffset: expanded.endOffset,
        matchedTerms: [term],
        riskLevel: 'high_redline',
        reason: '公开平台机审高频敏感词提示',
      });
    }
  }

  // 2. 加载规则包中的正则规则
  if (pack) {
    for (const regexRule of pack.regexRules) {
      for (const target of regexRule.detector.targets) {
        try {
          const flagSet = new Set(regexRule.detector.flags ?? '');
          flagSet.add('g');
          if (!flagSet.has('v')) flagSet.add('u');
          const flags = Array.from(flagSet).join('');
          const re = new RegExp(target, flags);
          let m: RegExpExecArray | null;
          while ((m = re.exec(chapterText)) !== null) {
            if (m[0].length === 0) {
              re.lastIndex += 1;
              continue;
            }
            if (m.index < bodyStartOffset) continue;
            const expanded = expandToNaturalSentenceSpan(
              chapterText,
              m.index,
              m.index + m[0].length,
            );
            if (
              m[0].trim() === '喘息' &&
              !explicitPlatformKeywords.has('喘息') &&
              isBenignBreathContext(chapterText.slice(expanded.startOffset, expanded.endOffset), {
                allowAdultTrack: options?.allowAdultTrack,
              })
            ) {
              continue;
            }
            rawHits.push({
              startOffset: expanded.startOffset,
              endOffset: expanded.endOffset,
              matchedTerms: [m[0]],
              riskLevel: regexRule.level === 'high' ? 'high_redline' : 'medium_review_risk',
              reason: regexRule.title || '公开平台机审高频敏感词提示',
            });
          }
        } catch {
          // 忽略异常自定义正则
        }
      }
    }
  }

  // 3. 35 字滑动窗口 [部位词 × 动作词] 近距共现探测
  const coRules =
    pack && pack.cooccurrenceRules.length > 0
      ? pack.cooccurrenceRules.map((r) => ({
          partTerms: r.partTerms,
          actionTerms: r.actionTerms,
          windowChars: r.windowChars || 35,
          title: r.title,
        }))
      : [
          {
            partTerms: [...BUILTIN_COOCCURRENCE_PARTS],
            actionTerms: [...BUILTIN_COOCCURRENCE_ACTIONS],
            windowChars: 35,
            title: '公开平台机审部位与动作近距共现提示',
          },
        ];

  for (const co of coRules) {
    const partTerms = co.partTerms.map((t) => t.trim()).filter(Boolean);
    const actionTerms = co.actionTerms.map((t) => t.trim()).filter(Boolean);
    if (partTerms.length === 0 || actionTerms.length === 0) continue;
    const partRe = new RegExp(partTerms.map(escapeRegExp).join('|'), 'gu');
    const actRe = new RegExp(actionTerms.map(escapeRegExp).join('|'), 'gu');
    const parts: Array<{ start: number; end: number; term: string }> = [];
    const actions: Array<{ start: number; end: number; term: string }> = [];

    let pm: RegExpExecArray | null;
    while ((pm = partRe.exec(chapterText)) !== null) {
      if (pm.index < bodyStartOffset) continue;
      parts.push({ start: pm.index, end: pm.index + pm[0].length, term: pm[0] });
    }
    let am: RegExpExecArray | null;
    while ((am = actRe.exec(chapterText)) !== null) {
      if (am.index < bodyStartOffset) continue;
      actions.push({ start: am.index, end: am.index + am[0].length, term: am[0] });
    }

    for (const p of parts) {
      for (const a of actions) {
        const spanStart = Math.min(p.start, a.start);
        const spanEnd = Math.max(p.end, a.end);
        const between = chapterText.slice(spanStart, spanEnd);
        if (between.includes('\n')) continue;
        if (codePointCount(between) <= co.windowChars) {
          const expanded = expandToNaturalSentenceSpan(chapterText, spanStart, spanEnd);
          rawHits.push({
            startOffset: expanded.startOffset,
            endOffset: expanded.endOffset,
            matchedTerms: [p.term, a.term],
            riskLevel: 'high_redline',
            reason: co.title,
          });
        }
      }
    }
  }

  return mergeNonOverlappingAnchorSpans(chapterText, rawHits);
}

function resolveComplementaryStrategy(primary: AuditRescueStrategy): AuditRescueStrategy {
  if (primary === 'imagery_metaphor') return 'safe_zone_displacement';
  if (primary === 'safe_zone_displacement') return 'imagery_metaphor';
  if (primary === 'curtain_montage') return 'imagery_metaphor';
  return 'safe_zone_displacement';
}

function sanitizeChapterArchiveDir(chapterId: string): string {
  const cleaned = chapterId
    .trim()
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/gu, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'chapter';
}

/**
 * 在应用公开章微创过审转译前，自动保存未删减原稿快照至 `.closure/snapshots/pre_audit_uncut/<chapterId>-<ts>.md`。
 */
export async function savePreAuditUncutSnapshot(params: {
  projectPath: string;
  chapterId: string;
  originalText: string;
  timestampMs?: number;
}): Promise<string> {
  const ts = params.timestampMs ?? Date.now();
  const safeStem = sanitizeChapterArchiveDir(params.chapterId);
  const relativeRef = join(
    '.closure',
    'snapshots',
    'pre_audit_uncut',
    `${safeStem}-${ts}.md`,
  ).replace(/\\/g, '/');
  const absPath = resolve(params.projectPath, relativeRef);
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, params.originalText, 'utf-8');
  return relativeRef;
}

/**
 * 从未删减原稿与锚点列表中提取原汁原味的未删减高张力片段，供作者一键转入 `12.5` 内部福利章扩写。
 */
export function extractUncutSpansForInterlude125(
  originalText: string,
  anchors: readonly AuditRescueAnchorSpan[],
): { chapterSeedTitle: string; uncutExcerpts: string[]; combinedSeedMarkdown: string } {
  const excerpts = anchors
    .map((a) => originalText.slice(a.startOffset, a.endOffset).trim())
    .filter(Boolean);
  return {
    chapterSeedTitle: '番外·未删减私密残章',
    uncutExcerpts: excerpts,
    combinedSeedMarkdown: excerpts.join('\n\n---\n\n'),
  };
}

/**
 * 将选定的候选微创替换片精确拼接回原章，并执行 `validateAuditRescueRevision` L1 机械门禁校验：
 * - 锚点外文本保证 100% 零字节改动（`outsideAnchorByteDiff === 0`）；
 * - 校验每处锚点与整体长度比严格位于 `[0.85, 1.15]` 且不跌破 `vipWordCountFloor`。
 */
export function applyAuditRescueCandidates(params: {
  originalText: string;
  anchors: readonly AuditRescueAnchorSpan[];
  selectedCandidates: readonly Pick<AuditRescueCandidate, 'spanId' | 'replacementText'>[];
  preserveWordCount?: boolean;
  vipWordCountFloor?: number;
}): AppliedAuditRescuePatchResult {
  const candidateBySpanId = new Map(
    params.selectedCandidates.map((c) => [c.spanId, c.replacementText]),
  );

  const sortedAnchors = [...params.anchors].sort((a, b) => a.startOffset - b.startOffset);
  let patched = '';
  let cursor = 0;

  const anchorPatches = sortedAnchors.map((anchor) => {
    const replacementText = candidateBySpanId.get(anchor.spanId) ?? anchor.originalText;
    patched += params.originalText.slice(cursor, anchor.startOffset) + replacementText;
    cursor = anchor.endOffset;
    return {
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      replacementText,
    };
  });
  patched += params.originalText.slice(cursor);

  const guardReport = validateAuditRescueRevision({
    beforeText: params.originalText,
    afterText: patched,
    anchors: anchorPatches,
    preserveWordCount: params.preserveWordCount ?? true,
    ...(params.vipWordCountFloor !== undefined
      ? { vipWordCountFloor: params.vipWordCountFloor }
      : {}),
  });

  return {
    patchedText: patched,
    guardReport,
  };
}

const STRATEGY_RATIONALE: Record<AuditRescueStrategy, string> = {
  imagery_metaphor:
    '意象同构转译：以光影、雨声与器物轻颤同构映射高张力氛围，清零机审敏感词并保留阅读张力。',
  safe_zone_displacement:
    '安全锚点错位：将接触焦点平移至手腕脉搏、指节、耳廓与肩颈衣领温差，保留亲密拉扯质感。',
  curtain_montage: '空镜蒙太奇留白：以灯影渐暗切向晨光微熹与事后余温细节，适配严苛审核标准。',
  violence_sensitive_soft: '锋芒雅化收束：以气势交锋与器物碎裂声替代直白血腥字眼。',
};

/**
 * 执行公开章「过审急救·保福利最小化意象转译」（`runAuditRescue`）：
 * 1. 精准定位高风险锚点区间（不重写整章安全区）；
 * 2. 自动落盘未删减原稿快照（供随时回退或转入 `12.5` 内部福利章）；
 * 3. 为每个锚点并行生成 **双策略候选**（主选策略 + 互补策略），逐个通过红线复扫与 `validateAuditRescueRevision` 机械门禁核验。
 */
function assertWithinDirectory(baseDir: string, targetPath: string): void {
  const baseResolved = resolve(baseDir);
  const targetResolved = resolve(targetPath);
  const rel = relative(baseResolved, targetResolved);
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error(`Path escapes allowed directory: ${targetPath}`);
  }
}

export async function runAuditRescue(
  request: AuditRescueRequest,
  deps?: RunAuditRescueDeps,
): Promise<RunAuditRescueResult> {
  let originalText = deps?.chapterText;
  if (originalText === undefined) {
    const chaptersDir = resolve(request.projectPath, 'chapters');
    const candidatePath = resolve(chaptersDir, `${request.chapterId}.md`);
    assertWithinDirectory(chaptersDir, candidatePath);
    originalText = await readFile(candidatePath, 'utf-8');
  }

  const anchors = await scanPlatformAuditRedlines(originalText, {
    platformHitKeywords: request.platformHitKeywords,
    manualRanges: request.manualRanges,
    strictnessLevel: request.strictnessLevel,
    allowAdultTrack: deps?.allowAdultTrack,
  });

  let preAuditUncutSnapshotSaved = false;
  let snapshotRef: string | undefined;
  if (anchors.length > 0 && deps?.saveSnapshot !== false && request.projectPath.trim()) {
    try {
      snapshotRef = await savePreAuditUncutSnapshot({
        projectPath: request.projectPath,
        chapterId: request.chapterId,
        originalText,
      });
      preAuditUncutSnapshotSaved = true;
    } catch {
      preAuditUncutSnapshotSaved = false;
    }
  }

  if (anchors.length === 0) {
    return auditRescueResultSchema.parse({
      chapterId: request.chapterId,
      anchors: [],
      candidates: [],
      preAuditUncutSnapshotSaved,
      ...(snapshotRef ? { snapshotRef } : {}),
    });
  }

  const primaryStrategy = request.preferredStrategy ?? 'imagery_metaphor';
  const secondaryStrategy =
    request.strictnessLevel === 'strict_jjwxc_like' && primaryStrategy !== 'curtain_montage'
      ? 'curtain_montage'
      : resolveComplementaryStrategy(primaryStrategy);
  const strategiesToRun: [AuditRescueStrategy, AuditRescueStrategy] = [
    primaryStrategy,
    secondaryStrategy,
  ];

  const candidates: AuditRescueCandidate[] = [];
  const [minRatio, maxRatio] = [
    AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MIN,
    AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MAX,
  ];
  let hadUnavailableOrRejectedLlmCandidate = false;

  for (let idx = 0; idx < anchors.length; idx += 1) {
    const anchor = anchors[idx]!;
    const origChars = Math.max(1, codePointCount(anchor.originalText));
    const surroundingBefore = originalText.slice(
      Math.max(0, anchor.startOffset - 160),
      anchor.startOffset,
    );
    const surroundingAfter = originalText.slice(
      anchor.endOffset,
      Math.min(originalText.length, anchor.endOffset + 160),
    );

    for (let sIdx = 0; sIdx < strategiesToRun.length; sIdx += 1) {
      const strategy = strategiesToRun[sIdx]!;
      let replacementText = '';

      if (deps?.generateCandidate) {
        try {
          const llmDraft = (
            await deps.generateCandidate({
              anchor,
              strategy,
              strictnessLevel: request.strictnessLevel,
              preserveWordCount: request.preserveWordCount,
              surroundingBefore,
              surroundingAfter,
              platformRejectionReason: request.platformRejectionReason,
            })
          ).trim();

          if (llmDraft.length > 0) {
            const draftRatio = codePointCount(llmDraft) / origChars;
            const draftRedlines = await scanPlatformAuditRedlines(llmDraft, {
              platformHitKeywords: request.platformHitKeywords,
              strictnessLevel: request.strictnessLevel,
              allowAdultTrack: deps?.allowAdultTrack,
            });
            const ratioOk =
              !request.preserveWordCount || (draftRatio >= minRatio && draftRatio <= maxRatio);
            if (ratioOk && draftRedlines.length === 0) {
              replacementText = llmDraft;
            }
          }
        } catch {
          replacementText = '';
        }
      }

      if (!replacementText) {
        // WS-3：严禁灌入硬编码离线言情套话模板；LLM 不可用或候选未通过门禁时跳过生成，
        // 并在结果中显式提示作者重试或手动改写。
        hadUnavailableOrRejectedLlmCandidate = true;
        continue;
      }

      const residualHits = await scanPlatformAuditRedlines(replacementText, {
        platformHitKeywords: request.platformHitKeywords,
        strictnessLevel: request.strictnessLevel,
        allowAdultTrack: deps?.allowAdultTrack,
      });

      // 单锚点门禁试算核验，确保生成的每个候选放回原文后 100% 满足 L1 机械护栏
      const singlePatchCheck = applyAuditRescueCandidates({
        originalText,
        anchors: [anchor],
        selectedCandidates: [{ spanId: anchor.spanId, replacementText }],
        preserveWordCount: request.preserveWordCount,
        ...(deps?.vipWordCountFloor !== undefined
          ? { vipWordCountFloor: deps.vipWordCountFloor }
          : {}),
      });
      if (!singlePatchCheck.guardReport.passed) {
        hadUnavailableOrRejectedLlmCandidate = true;
        continue;
      }

      const finalRatio = Number((codePointCount(replacementText) / origChars).toFixed(4));
      candidates.push({
        candidateId: `${anchor.spanId}:${strategy}`,
        spanId: anchor.spanId,
        strategy,
        replacementText,
        lengthRatio: finalRatio,
        redlineHitsAfter: residualHits.length,
        rationale: STRATEGY_RATIONALE[strategy],
      });
    }
  }

  const parsed = auditRescueResultSchema.parse({
    chapterId: request.chapterId,
    anchors,
    candidates,
    preAuditUncutSnapshotSaved,
    ...(snapshotRef ? { snapshotRef } : {}),
  });

  if (hadUnavailableOrRejectedLlmCandidate) {
    return {
      ...parsed,
      manualInterventionRequired: true,
      manualInterventionNotice:
        '部分或全部红线锚点未能获得通过门禁的模型改写候选（当前模型不可用或候选超出字数/红线约束），已保留原稿锚点定位与快照，请检查模型配置后重试或手动改写对应段落。',
    };
  }

  return parsed;
}
