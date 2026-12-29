import type {
  ContradictionCategory,
  ResearchBrief,
  ResearchBriefDeviation,
  VerificationVerdict,
} from '@closure/shared-contracts';

export const AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY = 'author_plan_override' as const;

export interface AuthorPlanOverrideAck {
  readonly planOverrideAcknowledged: true;
  readonly episodeId: string;
  readonly priorRunId?: string;
  readonly source: 'plan-escalation' | 'research-suspension';
  readonly acknowledgedAt: string;
  readonly acknowledgedConflictSummary: readonly string[];
  readonly acknowledgedIssues?: readonly string[];
  readonly acknowledgedTargets?: readonly string[];
  readonly approvedDeviations?: readonly ResearchBriefDeviation[];
}

export interface EscalateBeltOptions {
  readonly planOverrideAcknowledged?: boolean;
  readonly source?: 'plan-escalation' | 'research-suspension';
  readonly episodeId?: string;
  readonly acknowledgedConflictSummary?: readonly string[];
  readonly acknowledgedIssues?: readonly string[];
  readonly acknowledgedTargets?: readonly string[];
  readonly approvedDeviations?: readonly ResearchBriefDeviation[];
}

const STRUCTURAL_DEVIATION_CONFLICT_RE =
  /(?:推翻|颠覆|违背|违反|打破硬契约|作者锁|硬冲突|事实冲突|设定冲突|吃书|时间线|改写(?:主线|核心|目标|结局|走向|关系|设定)|改变(?:主线|核心|目标|结局|走向|关系)|反转(?:结局|走向|立场)|变更(?:目标|路线|地点|场景|人物|主角|身份|结局)|路线变更|替换结局|角色替换|替换(?:角色|人物|主角|出场|对手)|换人|换成(?:另|他|她|别)|改为由|顶替|改死|死亡|阵亡|杀死|击杀|毙命|自杀|复活|退场|下线|删除|删去|跳过|取消|更换地点|改换地点|改在|改为在|转至|转移到|移至|搬到|改去|改为(?:主角|被捕|失败|逃跑|火拼|暴露|背叛|强攻)|被捕|逮捕|抓捕|俘虏|擒获|落网|失败|败北|失手|逃跑|逃亡|逃离|撤退|溃逃|火拼|枪战|交火|厮杀|血战|强攻|暗杀|绑架|谋杀|投降|暴露(?:身份|行踪|位置|秘密)?|身份暴露|提前揭露|揭露(?:真相|身份|秘密|幕后)?|泄密|泄露(?:秘密|身份|计划|情报)?|背叛|反目|倒戈|叛变|投敌|阵营(?:反转|倒戈|背叛|改变|切换)|黑化|反水|\b(?:betray(?:s|ed|ing|al)?|capture(?:s|d|ing)?|arrest(?:s|ed|ing)?|replace(?:s|d|ing|ment)?|kill(?:s|ed|ing)?|die(?:s|d)?|death|dead|reveal(?:s|ed|ing)?|rewrite(?:s|ing)?|rewritten|swap(?:s|ped|ping)?|relocate(?:s|d|ing|ion)?|abort(?:s|ed|ing)?|cancel(?:s|ed|led|ing|ling)?|delete(?:s|d|ing)?|skip(?:s|ped|ping)?|flee(?:s|ing)?|fled|escape(?:s|d|ing)?|expose(?:s|d|ing)?|fail(?:s|ed|ing|ure)?|gunfight|shootout|defect(?:s|ed|ing|ion)?|contradict(?:s|ed|ing|ion)?|override(?:s|ing)?|overridden)\b)/i;

const BENIGN_COUNCIL_OR_ELEVATION_RE =
  /(?:议会|会诊|导演决议|战前决议|directorPrewriteResolution|任务卡细化|任务卡要求|任务卡补充|有机升格|organic_elevation|不破硬契约)/i;

const BENIGN_DETAIL_ELABORATION_RE =
  /(?:局部(?:细节|描写|扩写|细化|微调|补充)|细节(?:扩写|细化|补充|增补|丰富|打磨)|描写(?:扩写|细化|补充|增补|丰富)|感官(?:细节|描写)|氛围(?:铺垫|描写|烘托)|微距|过渡(?:细化|衔接|润滑)|动作(?:细节|微调)|对话(?:细化|丰满)|心理(?:细节|潜台词|微调)|不改(?:变)?(?:主线|核心|走向|结局)|保留原(?:走向|结局|大纲)|遵循原大纲)/i;

export function isNonBlockingContradictionCategory(
  category: ContradictionCategory | undefined,
): category is Exclude<ContradictionCategory, 'fact_error'> {
  return (
    category === 'dramatic_tension' ||
    category === 'subjective_cognition' ||
    category === 'poetic_ambiguity'
  );
}

export function isBlockingContradictionIssue(issue: ResearchBrief['issues'][number]): boolean {
  if (issue.severity !== 'contradiction') return false;
  return issue.contradictionCategory === undefined || issue.contradictionCategory === 'fact_error';
}

/**
 * Returns true when a declared deviation is strictly a benign local detail elaboration
 * (e.g. council-approved refinement, organic elevation, sensory/dialogue enrichment)
 * with zero structural plot/character/location/outcome/timeline/canon override signals.
 */
export function isBenignDetailElaborationDeviation(deviation: ResearchBriefDeviation): boolean {
  const combined = `${deviation.plan_says} ${deviation.brief_says} ${deviation.reason}`;
  if (STRUCTURAL_DEVIATION_CONFLICT_RE.test(combined)) return false;
  return (
    BENIGN_COUNCIL_OR_ELEVATION_RE.test(combined) ||
    BENIGN_DETAIL_ELABORATION_RE.test(`${deviation.brief_says} ${deviation.reason}`)
  );
}

/** Filters out approved and benign local-elaboration deviations, leaving only structural deviations that must pause. */
export function findUnapprovedBlockingDeviations(
  deviations: readonly ResearchBriefDeviation[],
  approvedDeviations?: readonly ResearchBriefDeviation[],
): ResearchBriefDeviation[] {
  return deviations.filter((d) => {
    if (isBenignDetailElaborationDeviation(d)) return false;
    if (!approvedDeviations || approvedDeviations.length === 0) return true;
    return !approvedDeviations.some(
      (a) => a.scene_ref === d.scene_ref && a.plan_says === d.plan_says,
    );
  });
}

/**
 * Returns true ONLY when the verifier passed cleanly with zero archive issues,
 * zero contradictions, and every declared deviation is strictly a benign local
 * detail elaboration. Never swallows verifier escalation via `approvedDeviations`.
 */
export function isBenignDeviationOnlyEscalation(
  brief: ResearchBrief,
  verdict: VerificationVerdict | undefined,
): boolean {
  if (!verdict) return false;
  if (verdict.pass !== true) return false;
  if ((verdict.archive_issues?.length ?? 0) > 0) return false;
  if (verdict.contradictionCategory === 'fact_error') return false;
  if (verdict.checklist.contradictions_zero !== true) return false;
  if (brief.issues.some(isBlockingContradictionIssue)) return false;
  if (brief.deviations.length === 0) return false;
  return brief.deviations.every(isBenignDetailElaborationDeviation);
}

/** Format non-blocking contradiction guardrails injected into writer prompts (empty string when none). */
export function formatContradictionGuardrails(
  brief: ResearchBrief,
  verdict?: VerificationVerdict,
): string {
  const byCategory: Record<Exclude<ContradictionCategory, 'fact_error'>, string[]> = {
    dramatic_tension: [],
    subjective_cognition: [],
    poetic_ambiguity: [],
  };
  for (const issue of brief.issues) {
    if (isNonBlockingContradictionCategory(issue.contradictionCategory)) {
      byCategory[issue.contradictionCategory].push(issue.desc);
    }
  }
  const activeCategories = new Set<Exclude<ContradictionCategory, 'fact_error'>>();
  for (const key of ['dramatic_tension', 'subjective_cognition', 'poetic_ambiguity'] as const) {
    if (byCategory[key].length > 0) activeCategories.add(key);
  }
  if (verdict && isNonBlockingContradictionCategory(verdict.contradictionCategory)) {
    activeCategories.add(verdict.contradictionCategory);
  }
  if (activeCategories.size === 0) return '';

  const lines: string[] = [
    '【矛盾四分法·创作护栏指令】以下冲突经核实并非事实吃书，写作时必须严格执行对应护栏：',
  ];
  if (activeCategories.has('dramatic_tension')) {
    const detail =
      byCategory.dramatic_tension.length > 0
        ? `（涉及：${byCategory.dramatic_tension.join('；')}）`
        : '';
    lines.push(
      `- [🔥戏剧张力源·保护并放大]${detail}：此冲突是本章结构性戏剧张力源，严禁抹平冲突或强行打圆场，必须在人物行动、交锋与抉择中保护并放大这一张力！`,
    );
  }
  if (activeCategories.has('subjective_cognition')) {
    const detail =
      byCategory.subjective_cognition.length > 0
        ? `（涉及：${byCategory.subjective_cognition.join('；')}）`
        : '';
    lines.push(
      `- [🎭主观认知差·保持视点隔离]${detail}：此差异源于角色主观认知受限、偏见或言不由衷，严格保持当前视点人物的信息隔离，严禁全知串戏或当作吃书修平。`,
    );
  }
  if (activeCategories.has('poetic_ambiguity')) {
    const detail =
      byCategory.poetic_ambiguity.length > 0
        ? `（涉及：${byCategory.poetic_ambiguity.join('；')}）`
        : '';
    lines.push(
      `- [🌙诗意留白·勿强行填死]${detail}：此处属于刻意保留的叙事悬念与诗意留白，保持多义与克制，勿强行编造设定填死留白。`,
    );
  }
  return lines.join('\n');
}

const RAW_ENTITY_OR_SCENE_ID_RE =
  /\b(?:(?:char|org|loc|item|faction|card)-[a-z0-9][a-z0-9_-]*|(?:sc|s)-\d+-\d+|ep-\d+|ch[_-]?\d+|scene[-_]?\d+)\b/gi;
const ZH_COORDINATE_LABEL_RE =
  /(?:场次\s*)?第\s*\d+\s*[章集回](?:\s*第\s*\d+\s*场)?|第\s*\d+\s*场|场次(?=\s|$)/g;
const GENERIC_ID_PREFIX_RE = /\b(?:char|org|loc|item|faction|card|ep|sc|scene)\b/gi;
const GENERIC_ID_PREFIX_SET = new Set([
  'char',
  'org',
  'loc',
  'item',
  'faction',
  'card',
  'ep',
  'sc',
  'scene',
]);

function stripIdentifierAndCoordinateLabels(text: string): string {
  return text
    .replace(RAW_ENTITY_OR_SCENE_ID_RE, ' ')
    .replace(ZH_COORDINATE_LABEL_RE, ' ')
    .replace(GENERIC_ID_PREFIX_RE, ' ');
}

function extractOverlapTokens(text: string): string[] {
  const cleaned = stripIdentifierAndCoordinateLabels(text)
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return [];
  const tokens = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (part.length < 2) continue;
    if (/^[\u4e00-\u9fff]+$/.test(part)) {
      if (part.length <= 3) {
        tokens.add(part);
      } else {
        for (let i = 0; i <= part.length - 3; i += 1) {
          tokens.add(part.slice(i, i + 3));
        }
      }
    } else if (part.length >= 3) {
      const lower = part.toLowerCase();
      if (!GENERIC_ID_PREFIX_SET.has(lower)) tokens.add(lower);
    }
  }
  return Array.from(tokens);
}

function textsShareMeaningfulOverlap(a: string, b: string, strictFactError = false): boolean {
  const strippedA = stripIdentifierAndCoordinateLabels(a);
  const strippedB = stripIdentifierAndCoordinateLabels(b);
  const normA = strippedA.replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, '').toLowerCase();
  const normB = strippedB.replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, '').toLowerCase();
  if (!normA || !normB) return false;
  if (
    Math.min(normA.length, normB.length) >= 6 &&
    (normA.includes(normB) || normB.includes(normA))
  ) {
    return true;
  }
  const bLower = strippedB.toLowerCase();
  const tokens = extractOverlapTokens(strippedA);
  if (tokens.length === 0) return false;
  const occupied: Array<[number, number]> = [];
  let hits = 0;
  for (const token of tokens) {
    let idx = bLower.indexOf(token);
    while (idx !== -1) {
      const end = idx + token.length;
      if (!occupied.some(([s, e]) => idx < e && end > s)) {
        occupied.push([idx, end]);
        hits += 1;
        break;
      }
      idx = bLower.indexOf(token, idx + 1);
    }
    if (!strictFactError && token.length >= 4 && hits >= 1) return true;
    if (hits >= 2) return true;
  }
  return false;
}

const PLAN_WORDING_OR_OVERRIDE_CONFLICT_RE =
  /(?:规划卡|任务卡|分场规划|旧表述|原规划|旧文案|旧口径|措辞|表述冲突|作者放行|放行决议|规避方案|已放行|规划冲突|沿用当前规划)/;

/** Extracts normalized scene/entity target keys (e.g. `sc-8-2`, `char-beata`) for override matching. */
export function extractOverrideTargetKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const m of text.matchAll(/\b(?:sc|s)-(\d+)-(\d+)\b/gi)) {
    keys.add(`sc-${Number(m[1])}-${Number(m[2])}`);
  }
  for (const m of text.matchAll(/第\s*(\d+)\s*章\s*第\s*(\d+)\s*场/g)) {
    keys.add(`sc-${Number(m[1])}-${Number(m[2])}`);
  }
  for (const m of text.matchAll(/\b(?:char|org|loc|item|faction)-[a-z0-9][a-z0-9_-]*\b/gi)) {
    keys.add(m[0].toLowerCase());
  }
  return Array.from(keys);
}

function isBlockingIssueCoveredByOverride(
  issue: ResearchBrief['issues'][number],
  options: EscalateBeltOptions,
  deviations: readonly ResearchBriefDeviation[],
): boolean {
  const acknowledgedTexts = [
    ...(options.acknowledgedConflictSummary ?? []),
    ...(options.acknowledgedIssues ?? []),
  ].filter((s) => typeof s === 'string' && s.trim().length > 0);
  const acknowledgedTargetSet = new Set<string>();
  for (const t of options.acknowledgedTargets ?? []) {
    if (typeof t === 'string' && t.trim().length > 0) {
      acknowledgedTargetSet.add(t.trim().toLowerCase());
    }
  }
  for (const text of acknowledgedTexts) {
    for (const key of extractOverrideTargetKeys(text)) acknowledgedTargetSet.add(key);
  }
  for (const d of options.approvedDeviations ?? []) {
    for (const key of extractOverrideTargetKeys(`${d.scene_ref} ${d.plan_says} ${d.brief_says}`)) {
      acknowledgedTargetSet.add(key);
    }
  }

  if (acknowledgedTexts.length === 0 && acknowledgedTargetSet.size === 0) return false;
  const isFactError = issue.contradictionCategory === 'fact_error';
  const matchedSummary = acknowledgedTexts.some(
    (line) =>
      textsShareMeaningfulOverlap(issue.desc, line, isFactError) ||
      textsShareMeaningfulOverlap(line, issue.desc, isFactError),
  );
  if (matchedSummary) return true;

  if (options.source === 'research-suspension' && acknowledgedTargetSet.size > 0) {
    const issueTargets = extractOverrideTargetKeys(issue.desc);
    const sharesAcknowledgedTarget = issueTargets.some((k) => acknowledgedTargetSet.has(k));
    if (sharesAcknowledgedTarget) {
      if (!isFactError) {
        return true;
      }
      if (PLAN_WORDING_OR_OVERRIDE_CONFLICT_RE.test(issue.desc)) {
        return true;
      }
    }
  }

  // Explicit fact_error can never be bypassed via writer-declared deviations.
  if (isFactError) {
    return false;
  }

  const validDeviations = deviations.filter(
    (d) => d.brief_says.trim().length > 0 && d.reason.trim().length > 0,
  );
  return validDeviations.some((d) => {
    const devText = `${d.scene_ref} ${d.plan_says} ${d.brief_says} ${d.reason}`;
    return (
      textsShareMeaningfulOverlap(issue.desc, devText) ||
      textsShareMeaningfulOverlap(devText, issue.desc)
    );
  });
}

/**
 * Fail-closed gate for honoring an explicit author override of a pre-draft planning conflict.
 * Returns true ONLY when the verifier independently passed with zero contradictions and no
 * escalate/fact_error signal, and every blocking issue is covered by the author override
 * acknowledgement (non-blocking `archive_issues` maintenance notes do not veto an explicit
 * author override when `pass === true && contradictions_zero === true && !escalate`).
 */
export function canHonorAuthorPlanOverride(
  brief: ResearchBrief,
  outcome: { kind: string; verdict?: VerificationVerdict },
  options?: EscalateBeltOptions,
): boolean {
  if (options?.planOverrideAcknowledged !== true) return false;
  if (outcome.kind !== 'pass') return false;
  const verdict = outcome.verdict;
  if (!verdict) return false;
  if (verdict.pass !== true) return false;
  if (verdict.checklist?.contradictions_zero !== true) return false;
  if (verdict.escalate === true) return false;
  if (verdict.contradictionCategory === 'fact_error') return false;

  const blockingIssues = brief.issues.filter(isBlockingContradictionIssue);
  for (const issue of blockingIssues) {
    if (!isBlockingIssueCoveredByOverride(issue, options, brief.deviations)) {
      return false;
    }
  }
  return true;
}

/** Reads and validates the structured `author_plan_override` artifact if present. */
export function readAuthorPlanOverrideAck(
  artifacts: Readonly<Record<string, unknown>> | undefined,
  expectedEpisodeId?: string,
): AuthorPlanOverrideAck | undefined {
  if (!artifacts || typeof artifacts !== 'object') return undefined;
  const raw = artifacts[AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.planOverrideAcknowledged !== true) return undefined;
  const episodeId = typeof obj.episodeId === 'string' ? obj.episodeId.trim() : '';
  if (!episodeId) return undefined;
  if (expectedEpisodeId !== undefined) {
    const normalizedExpected = expectedEpisodeId.trim();
    if (!normalizedExpected || episodeId !== normalizedExpected) return undefined;
  }
  const priorRunId =
    typeof obj.priorRunId === 'string' && obj.priorRunId.trim().length > 0
      ? obj.priorRunId.trim()
      : undefined;
  const source = obj.source === 'research-suspension' ? 'research-suspension' : 'plan-escalation';
  const acknowledgedAt =
    typeof obj.acknowledgedAt === 'string' && obj.acknowledgedAt.trim() ? obj.acknowledgedAt : '';
  const acknowledgedConflictSummary = Array.isArray(obj.acknowledgedConflictSummary)
    ? obj.acknowledgedConflictSummary.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : [];
  const acknowledgedIssues = Array.isArray(obj.acknowledgedIssues)
    ? obj.acknowledgedIssues.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : undefined;
  const acknowledgedTargets = Array.isArray(obj.acknowledgedTargets)
    ? obj.acknowledgedTargets.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : undefined;
  const approvedDeviations = Array.isArray(obj.approvedDeviations)
    ? obj.approvedDeviations.filter(
        (item): item is ResearchBriefDeviation =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).scene_ref === 'string' &&
          typeof (item as Record<string, unknown>).plan_says === 'string' &&
          typeof (item as Record<string, unknown>).brief_says === 'string' &&
          typeof (item as Record<string, unknown>).reason === 'string',
      )
    : undefined;
  return {
    planOverrideAcknowledged: true,
    episodeId,
    ...(priorRunId ? { priorRunId } : {}),
    source,
    acknowledgedAt,
    acknowledgedConflictSummary,
    ...(acknowledgedIssues && acknowledgedIssues.length > 0 ? { acknowledgedIssues } : {}),
    ...(acknowledgedTargets && acknowledgedTargets.length > 0 ? { acknowledgedTargets } : {}),
    ...(approvedDeviations && approvedDeviations.length > 0 ? { approvedDeviations } : {}),
  };
}

/** Formats a clear Chinese notice for Phase 1 self-check when the author explicitly overrode a plan conflict. */
export function formatAuthorPlanOverridePhase1Notice(ack: AuthorPlanOverrideAck): string {
  const isResearchOverride = ack.source === 'research-suspension';
  const lines = [
    isResearchOverride
      ? '【作者已明确放行本次写前核查冲突 · 禁止重复挂起】作者已审阅上轮写前核查报告并选择「认可规避方案，直接按当前规划开写」：'
      : '【作者已明确放行当前规划冲突】作者已知晓写前冲突并决定直接按当前规划开写：',
  ];
  const displayItems =
    ack.acknowledgedConflictSummary.length > 0
      ? ack.acknowledgedConflictSummary
      : (ack.acknowledgedIssues ?? []);
  for (const item of displayItems.slice(0, 6)) {
    lines.push(`- 已放行项：${item}`);
  }
  if (ack.approvedDeviations && ack.approvedDeviations.length > 0) {
    for (const d of ack.approvedDeviations.slice(0, 4)) {
      lines.push(
        `- 已认可规避方案（${d.scene_ref}）：原规划「${d.plan_says}」→ 按「${d.brief_says}」处理（${d.reason}）`,
      );
    }
  }
  if (isResearchOverride) {
    lines.push(
      '执行铁律：① 请直接将上述已放行的规避/处理方案落实到 execution_plan 中并推进至第二步正文起草；严禁将上述已放行的规划卡旧表述或措辞冲突再次写入 issues(severity="contradiction")，也严禁以「与作者放行决议冲突」为由再次触发中止！② 与本章硬主线无关的历史设定卡维护备注不阻断开写。③ 仅当核查出放行范围之外的全新硬事实错误（如已死角色复活、物理时间线硬悖论）时，才如实标出。',
    );
  } else {
    lines.push(
      '请如实核查档案事实并在 execution_plan / deviations 中写明稳妥的规避与落笔方案；不要因上述已放行冲突再次要求中止开写。若发现放行范围之外的真实档案事实错误（fact_error），仍必须如实标出。',
    );
  }
  return lines.join('\n');
}
