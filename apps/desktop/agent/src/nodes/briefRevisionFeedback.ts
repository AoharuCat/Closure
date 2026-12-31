export const AUTHOR_ADJUDICATION_RESOLUTIONS_KEY = 'author_adjudication_resolutions';
const RECOMPILE_HINTS_CAP = 8;

export interface RecompileHint {
  dimension: string;
  grounding: string;
  note: string;
}

export interface AuthorAdjudicationResolution {
  signature: string;
  decision: 'accept' | 'ignore';
  dimension?: string;
  grounding?: string;
  note: string;
  resolvedAt: string;
}

interface ParsedRevisionDecisionItem {
  index?: number;
  dimension?: string;
  grounding?: string;
  note: string;
  signature: string;
}

export interface ParsedPlanRevisionFeedback {
  rawFeedback: string;
  reviseItems: ParsedRevisionDecisionItem[];
  acceptedItems: ParsedRevisionDecisionItem[];
  ignoredItems: ParsedRevisionDecisionItem[];
  supplement?: string;
  hasAuthorFeedback: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const normSig = (v: string | undefined): string =>
  (v ?? '')
    .toLowerCase()
    .replace(/[\s「」『』"'`（）()【】[\],，。；;：:——\-]+/g, '')
    .trim()
    .slice(0, 120);

export function buildFindingSignature(dim?: string, grounding?: string, note?: string): string {
  return `${normSig(dim)}::${normSig(grounding)}::${normSig(note)}`;
}

function extractPlanFindings(planReview: unknown) {
  if (!isRecord(planReview) || !Array.isArray(planReview.findings)) return [];
  return planReview.findings.flatMap((item) => {
    if (!isRecord(item)) return [];
    const note = typeof item.note === 'string' ? item.note.trim() : '';
    if (!note) return [];
    return [
      {
        severity: typeof item.severity === 'string' ? item.severity.trim() : 'soft',
        dimension: typeof item.dimension === 'string' ? item.dimension.trim() : '',
        grounding: typeof item.grounding === 'string' ? item.grounding.trim() : '',
        note,
      },
    ];
  });
}

function classifyDecision(actionRaw: string): 'accept' | 'ignore' | 'revise' {
  const k = actionRaw.trim().toLowerCase();
  if (
    k.includes('保留') ||
    k.includes('接受') ||
    k === 'accept' ||
    k === 'keep_current' ||
    k === 'keep'
  ) {
    return 'accept';
  }
  if (k.includes('忽略') || k === 'ignore') return 'ignore';
  return 'revise';
}

/** Parses `revision_feedback` from `<EscalateAdjudicationCard>`, objects, or freeform text. */
export function parsePlanRevisionFeedback(
  rawFeedback: unknown,
  planReview?: unknown,
): ParsedPlanRevisionFeedback {
  const reviseItems: ParsedRevisionDecisionItem[] = [];
  const acceptedItems: ParsedRevisionDecisionItem[] = [];
  const ignoredItems: ParsedRevisionDecisionItem[] = [];
  const supplementLines: string[] = [];
  const planFindings = extractPlanFindings(planReview);
  const pushItem = (kind: 'accept' | 'ignore' | 'revise', item: ParsedRevisionDecisionItem) => {
    if (kind === 'accept') acceptedItems.push(item);
    else if (kind === 'ignore') ignoredItems.push(item);
    else reviseItems.push(item);
  };

  if (isRecord(rawFeedback)) {
    const decisions = Array.isArray(rawFeedback.decisions) ? rawFeedback.decisions : [];
    for (const d of decisions) {
      if (!isRecord(d) || typeof d.choice !== 'string') continue;
      const idx = typeof d.index === 'number' ? d.index : undefined;
      const linked = idx !== undefined && idx >= 1 ? planFindings[idx - 1] : undefined;
      const dimension =
        (typeof d.dimension === 'string' && d.dimension.trim()) || linked?.dimension;
      const grounding =
        (typeof d.grounding === 'string' && d.grounding.trim()) || linked?.grounding;
      const note = (typeof d.note === 'string' && d.note.trim()) || linked?.note || '';
      if (!note) continue;
      pushItem(classifyDecision(d.choice), {
        ...(idx !== undefined ? { index: idx } : {}),
        ...(dimension ? { dimension } : {}),
        ...(grounding ? { grounding } : {}),
        note,
        signature: buildFindingSignature(dimension, grounding, note),
      });
    }
    if (typeof rawFeedback.supplement === 'string' && rawFeedback.supplement.trim()) {
      supplementLines.push(rawFeedback.supplement.trim());
    }
  } else if (typeof rawFeedback === 'string' && rawFeedback.trim()) {
    const LINE_RE =
      /^#(\d+)\s+\[([^\]]+)\]\s*(保留当前任务卡|接受为真相|接受|保留|keep_current|accept|修订任务卡|修改任务卡|修订|revise|忽略|ignore)(?:[：:]\s*(.*))?$/i;
    const extractTrailingGrounding = (raw: string) => {
      const gm = /（对照[：:]\s*([^）]+)）\s*$/.exec(raw);
      return gm
        ? { text: raw.slice(0, gm.index).trim(), grounding: gm[1]?.trim() }
        : { text: raw.trim(), grounding: undefined };
    };
    let lastItem: ParsedRevisionDecisionItem | null = null;
    let inSupplement = false;
    for (const line of rawFeedback
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)) {
      if (/^补充说明[：:]/.test(line)) {
        lastItem = null;
        inSupplement = true;
        const rest = line.replace(/^补充说明[：:]\s*/, '').trim();
        if (rest) supplementLines.push(rest);
        continue;
      }
      const m = LINE_RE.exec(line);
      if (!m) {
        if (!inSupplement && lastItem) {
          const combined = `${lastItem.note}\n${line}`;
          const { text, grounding } = extractTrailingGrounding(combined);
          lastItem.note = text || combined;
          if (grounding) lastItem.grounding = grounding;
          lastItem.signature = buildFindingSignature(
            lastItem.dimension,
            lastItem.grounding,
            lastItem.note,
          );
        } else {
          supplementLines.push(line);
        }
        continue;
      }
      inSupplement = false;
      const index = Number(m[1]);
      const { text: body, grounding } = extractTrailingGrounding(m[4] ?? '');
      const linked = Number.isInteger(index) && index >= 1 ? planFindings[index - 1] : undefined;
      const dimension = m[2]?.trim() || linked?.dimension;
      const finalGrounding = grounding || linked?.grounding;
      const note = body || linked?.note || line;
      const item: ParsedRevisionDecisionItem = {
        ...(Number.isInteger(index) ? { index } : {}),
        ...(dimension ? { dimension } : {}),
        ...(finalGrounding ? { grounding: finalGrounding } : {}),
        note,
        signature: buildFindingSignature(dimension, finalGrounding, note),
      };
      pushItem(classifyDecision(m[3] ?? ''), item);
      lastItem = item;
    }
  }

  return {
    rawFeedback:
      typeof rawFeedback === 'string'
        ? rawFeedback.trim()
        : isRecord(rawFeedback)
          ? JSON.stringify(rawFeedback)
          : '',
    reviseItems,
    acceptedItems,
    ignoredItems,
    ...(supplementLines.length > 0 ? { supplement: supplementLines.join('\n') } : {}),
    hasAuthorFeedback:
      reviseItems.length > 0 ||
      acceptedItems.length > 0 ||
      ignoredItems.length > 0 ||
      supplementLines.length > 0,
  };
}

export function readAuthorAdjudicationResolutions(raw: unknown): AuthorAdjudicationResolution[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const signature = typeof entry.signature === 'string' ? entry.signature.trim() : '';
    const decision =
      entry.decision === 'accept' || entry.decision === 'ignore' ? entry.decision : null;
    const note = typeof entry.note === 'string' ? entry.note.trim() : '';
    if (!signature || !decision || !note) return [];
    return [
      {
        signature,
        decision,
        ...(typeof entry.dimension === 'string' && entry.dimension.trim()
          ? { dimension: entry.dimension.trim() }
          : {}),
        ...(typeof entry.grounding === 'string' && entry.grounding.trim()
          ? { grounding: entry.grounding.trim() }
          : {}),
        note,
        resolvedAt:
          typeof entry.resolvedAt === 'string' && entry.resolvedAt.trim()
            ? entry.resolvedAt
            : new Date().toISOString(),
      },
    ];
  });
}

export function mergeAuthorAdjudicationResolutions(
  existingRaw: unknown,
  parsed: ParsedPlanRevisionFeedback,
): AuthorAdjudicationResolution[] {
  const map = new Map<string, AuthorAdjudicationResolution>();
  for (const prev of readAuthorAdjudicationResolutions(existingRaw)) map.set(prev.signature, prev);
  for (const rev of parsed.reviseItems) map.delete(rev.signature);
  const now = new Date().toISOString();
  for (const [list, decision] of [
    [parsed.acceptedItems, 'accept'],
    [parsed.ignoredItems, 'ignore'],
  ] as const) {
    for (const item of list) {
      map.set(item.signature, {
        signature: item.signature,
        decision,
        ...(item.dimension ? { dimension: item.dimension } : {}),
        ...(item.grounding ? { grounding: item.grounding } : {}),
        note: item.note,
        resolvedAt: now,
      });
    }
  }
  return Array.from(map.values());
}

const RESOLUTION_BOILERPLATE_RE =
  /(?:本章规划存在硬性冲突需要核查|本章规划存在冲突|规划审核发现|任务卡存在冲突|需作者拍板|需要核查|硬性冲突|规划冲突|任务卡|本章规划|当前规划|第\s*\d+\s*[章集回](?:\s*第\s*\d+\s*场)?|第\s*\d+\s*场|\b(?:chapterBrief|plotPoints|characterProgressions|craftBlueprint|infoGapHook|mustHide|doNotWrite|turningPoint|sc-\d+-\d+|ep-\d+)\b)/gi;

function extractSubstantiveTokens(text: string): Set<string> {
  const cleaned = text
    .replace(RESOLUTION_BOILERPLATE_RE, ' ')
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, ' ')
    .trim();
  const tokens = new Set<string>();
  if (!cleaned) return tokens;
  for (const part of cleaned.split(/\s+/)) {
    if (part.length < 2) continue;
    if (/^[\u4e00-\u9fff]+$/.test(part)) {
      if (part.length <= 3) {
        tokens.add(part);
      } else {
        for (let i = 0; i <= part.length - 3; i += 1) tokens.add(part.slice(i, i + 3));
      }
    } else if (part.length >= 3) {
      tokens.add(part.toLowerCase());
    }
  }
  return tokens;
}

const SUGGESTION_TAIL_RE = /(?:[,，;；]\s*)?(?:改为|修改为|替换为|改写为|调整为|建议改为)[^。\n]*$/;

function hasStrictNoteEquivalence(a: string, b: string): boolean {
  const coreA = a.replace(SUGGESTION_TAIL_RE, '').replace(RESOLUTION_BOILERPLATE_RE, ' ');
  const coreB = b.replace(SUGGESTION_TAIL_RE, '').replace(RESOLUTION_BOILERPLATE_RE, ' ');
  const strippedA = normSig(coreA);
  const strippedB = normSig(coreB);
  if (!strippedA || !strippedB) return false;
  if (strippedA === strippedB) return true;
  const tokA = extractSubstantiveTokens(coreA);
  const tokB = extractSubstantiveTokens(coreB);
  if (tokA.size < 2 || tokB.size < 2) return false;
  let intersection = 0;
  for (const t of tokA) if (tokB.has(t)) intersection += 1;
  const minSize = Math.min(tokA.size, tokB.size);
  const maxSize = Math.max(tokA.size, tokB.size);
  return intersection >= 2 && intersection / minSize >= 0.8 && intersection / maxSize >= 0.55;
}

function matchesAuthorResolution(
  finding: { dimension?: string; grounding?: string; note?: string },
  resolutions: readonly AuthorAdjudicationResolution[],
): AuthorAdjudicationResolution | undefined {
  if (resolutions.length === 0) return undefined;
  const fDim = normSig(finding.dimension);
  const fG = normSig(finding.grounding);
  const fNote = finding.note ?? '';
  if (!fDim || !fG || !normSig(fNote)) return undefined;
  const sig = buildFindingSignature(finding.dimension, finding.grounding, finding.note);
  for (const res of resolutions) {
    const rDim = normSig(res.dimension);
    const rG = normSig(res.grounding);
    if (!rDim || !rG) continue;
    if (res.signature === sig) return res;
    if (fDim === rDim && fG === rG && hasStrictNoteEquivalence(fNote, res.note)) {
      return res;
    }
  }
  return undefined;
}

export function filterPlanReviewForRecompile(
  planReview: unknown,
  resolutions: readonly AuthorAdjudicationResolution[],
): unknown {
  if (!isRecord(planReview) || !Array.isArray(planReview.findings) || resolutions.length === 0) {
    return planReview;
  }
  return {
    ...planReview,
    findings: planReview.findings.filter(
      (f) =>
        isRecord(f) &&
        !matchesAuthorResolution(
          {
            dimension: typeof f.dimension === 'string' ? f.dimension : undefined,
            grounding: typeof f.grounding === 'string' ? f.grounding : undefined,
            note: typeof f.note === 'string' ? f.note : undefined,
          },
          resolutions,
        ),
    ),
  };
}

/** Extracts bounded hard findings from BOTH `revise` and `escalate` plan_review artifacts. */
export function collectEffectiveRecompileHints(
  planReview: unknown,
  resolutions: readonly AuthorAdjudicationResolution[] = [],
): RecompileHint[] {
  const effective = filterPlanReviewForRecompile(planReview, resolutions);
  if (!isRecord(effective)) return [];
  if (
    (effective.verdict !== 'revise' && effective.verdict !== 'escalate') ||
    !Array.isArray(effective.findings)
  ) {
    return [];
  }
  const hints: RecompileHint[] = [];
  for (const f of effective.findings) {
    if (!isRecord(f) || f.severity !== 'hard') continue;
    const dimension = typeof f.dimension === 'string' ? f.dimension.trim() : '';
    const grounding = typeof f.grounding === 'string' ? f.grounding.trim() : '';
    const note = typeof f.note === 'string' ? f.note.trim() : '';
    if (!dimension || !grounding || !note) continue;
    hints.push({ dimension, grounding, note });
    if (hints.length >= RECOMPILE_HINTS_CAP) break;
  }
  return hints;
}

export function formatAuthorResolutionsForReviewer(
  resolutions: readonly AuthorAdjudicationResolution[],
): string {
  if (resolutions.length === 0) return '';
  const lines = resolutions.map(
    (r, i) =>
      `${i + 1}. (${r.decision === 'accept' ? '作者已拍板保留' : '作者已忽略'}) ${r.dimension ? `[${r.dimension}] ` : ''}${r.note}${r.grounding ? `（对照：${r.grounding}）` : ''}`,
  );
  return [
    '[作者已明确拍板保留的规划条款（请尊重作者裁决，勿将以下已签字条款重复升级为 hard/escalate；仅当发现未覆盖的新硬性冲突时才报 hard/escalate）]',
    ...lines,
  ].join('\n');
}

export function reconcilePlanReviewWithAuthorResolutions<
  T extends {
    verdict: 'pass' | 'revise' | 'escalate';
    summary: string;
    findings: Array<{
      dimension: string;
      severity: 'hard' | 'soft';
      grounding: string;
      note: string;
    }>;
  },
>(artifact: T, resolutions: readonly AuthorAdjudicationResolution[]): T {
  if (resolutions.length === 0 || artifact.findings.length === 0) return artifact;
  let downgradedAny = false;
  const nextFindings = artifact.findings.map((finding) => {
    const matched = matchesAuthorResolution(finding, resolutions);
    if (!matched) return finding;
    if (finding.severity === 'hard') downgradedAny = true;
    const suffix =
      matched.decision === 'accept' ? '（作者已明确拍板保留此项）' : '（作者已明确忽略此项）';
    return {
      ...finding,
      severity: 'soft' as const,
      note: finding.note.includes(suffix) ? finding.note : `${finding.note}${suffix}`,
    };
  });
  if (!downgradedAny) return artifact;
  const hasUnresolvedHard = nextFindings.some((f) => f.severity === 'hard');
  const nextVerdict =
    !hasUnresolvedHard && (artifact.verdict === 'revise' || artifact.verdict === 'escalate')
      ? 'pass'
      : artifact.verdict;
  return {
    ...artifact,
    verdict: nextVerdict,
    summary:
      nextVerdict === 'pass' && artifact.verdict !== 'pass'
        ? `${artifact.summary}（所涉分歧均已有作者明确拍板保留，无新增硬性冲突，放行进入写作）`
        : artifact.summary,
    findings: nextFindings,
  };
}
