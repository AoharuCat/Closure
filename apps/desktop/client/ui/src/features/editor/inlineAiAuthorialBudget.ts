/** Browser-safe, zero-Zod authorial taste & pulse budget helper (<= 350 chars, !allowAdult & POV guard). */
import type { AuthorPulse, AuthorTasteProfile, RatingScopeTag } from '@closure/shared-contracts';

export const INLINE_AI_AUTHORIAL_MAX_CHARS = 350;
export const AUTHORIAL_BLOCK_HEADER = '【作者趣味与雷区】';

export interface InlineAiAuthorialContextInput {
  authorTasteProfile?: Partial<AuthorTasteProfile> | null;
  legacyTaboos?: readonly string[] | null;
  authorPulse?: AuthorPulse | null;
  authorImpulseNote?: string | null;
  allowAdult?: boolean;
  povKind?: 'author' | 'reader' | 'character';
  maxChars?: number;
}
const PULSE_LABELS: Readonly<Record<AuthorPulse, string>> = {
  skip: '省墨过门（时空衔接清楚即可）',
  craft: '职业素养主干（紧凑干净推进）',
  fond: '主干嵌偏爱缝隙（自然气口微距留味）',
  obsessed: '核心偏爱发狠写（新感官/情绪递进，禁水词）',
};
const clipText = (raw: string, maxChars: number): string => {
  const t = raw.trim();
  if (t.length <= maxChars) return t;
  return maxChars <= 1
    ? t.slice(0, Math.max(0, maxChars))
    : `${t.slice(0, maxChars - 1).trimEnd()}…`;
};
const isScopeVisible = (scope: RatingScopeTag | undefined, allowAdult: boolean): boolean =>
  allowAdult || scope !== 'adult_only';

export function formatInlineAiAuthorialBudgetBlock(input: InlineAiAuthorialContextInput): string {
  const allowAdult = input.allowAdult === true;
  const povKind = input.povKind ?? 'author';
  // Fail-closed: non-'author' POV strips author taste planning & pulse directives.
  if (povKind !== 'author') return '';

  const cap = Math.max(
    0,
    Math.min(INLINE_AI_AUTHORIAL_MAX_CHARS, input.maxChars ?? INLINE_AI_AUTHORIAL_MAX_CHARS),
  );
  if (cap < 24) return '';

  const lines: string[] = [];
  const profile = input.authorTasteProfile;

  if (input.authorPulse) {
    const label = PULSE_LABELS[input.authorPulse] ?? input.authorPulse;
    const note = input.authorImpulseNote?.trim();
    lines.push(note ? `本章笔墨：${label}｜${clipText(note, 56)}` : `本章笔墨：${label}`);
  }

  if (profile) {
    if (profile.writingOrientation) {
      lines.push(`取向：${profile.writingOrientation}`);
    }
    const safeObs = (profile.obsessions ?? [])
      .filter((item) => item && isScopeVisible(item.ratingScope, allowAdult))
      .map((item) => item.title?.trim())
      .filter((t): t is string => Boolean(t))
      .slice(0, 4);
    if (safeObs.length > 0) {
      lines.push(`偏爱：${safeObs.join('、')}`);
    }
  }

  const tabooLabels: string[] = [];
  const seen = new Set<string>();
  const pushTaboo = (raw: string | undefined): void => {
    const cleaned = raw?.trim();
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tabooLabels.push(clipText(cleaned, 32));
  };

  for (const t of profile?.structuredTaboos ?? []) {
    if (!t || !isScopeVisible(t.ratingScope, allowAdult)) continue;
    pushTaboo(t.title || t.description);
  }
  for (const legacy of input.legacyTaboos ?? []) {
    pushTaboo(legacy);
  }
  if (tabooLabels.length > 0) {
    lines.push(`雷区（叙事背书禁写）：${tabooLabels.slice(0, 4).join('；')}`);
  }

  if (lines.length === 0) return '';
  return clipText([AUTHORIAL_BLOCK_HEADER, ...lines].join('\n'), cap);
}

/** Resolve live inline-AI authorial slice strictly from an untyped store snapshot without Zod. */
export function resolveInlineAiAuthorialFromStoreState(
  creativeFields: Record<string, unknown> | null | undefined,
  chapterId: string | undefined,
  options: { allowAdult: boolean; povKind?: 'author' | 'reader' | 'character' },
): InlineAiAuthorialContextInput {
  const brief =
    creativeFields?.creative_brief && typeof creativeFields.creative_brief === 'object'
      ? (creativeFields.creative_brief as Record<string, unknown>)
      : null;
  const taste =
    brief?.author_taste_profile && typeof brief.author_taste_profile === 'object'
      ? (brief.author_taste_profile as Partial<AuthorTasteProfile>)
      : null;
  const legacyTaboos = Array.isArray(brief?.taboos)
    ? brief.taboos.filter((t): t is string => typeof t === 'string')
    : null;

  let authorPulse: AuthorPulse | undefined;
  let authorImpulseNote: string | undefined;
  const emotionCurve = creativeFields?.emotion_curve as
    | { points?: Array<Record<string, unknown>> }
    | undefined;
  if (chapterId && Array.isArray(emotionCurve?.points)) {
    const matched = emotionCurve.points.find(
      (pt) => pt && (pt.refId === chapterId || pt.chapterId === chapterId),
    );
    if (matched) {
      if (
        matched.authorPulse === 'skip' ||
        matched.authorPulse === 'craft' ||
        matched.authorPulse === 'fond' ||
        matched.authorPulse === 'obsessed'
      ) {
        authorPulse = matched.authorPulse;
      }
      if (typeof matched.authorImpulseNote === 'string' && matched.authorImpulseNote.trim()) {
        authorImpulseNote = matched.authorImpulseNote.trim();
      }
    }
  }

  return {
    authorTasteProfile: taste,
    legacyTaboos,
    ...(authorPulse ? { authorPulse } : {}),
    ...(authorImpulseNote ? { authorImpulseNote } : {}),
    allowAdult: options.allowAdult,
    povKind: options.povKind ?? 'author',
  };
}

export function resolveLiveAuthorialBlockForInlineAi(
  creativeFields: Record<string, unknown> | null | undefined,
  chapterId: string | undefined,
  allowAdult: boolean,
): string {
  return formatInlineAiAuthorialBudgetBlock(
    resolveInlineAiAuthorialFromStoreState(creativeFields, chapterId, { allowAdult }),
  );
}

export function mergeAuthorialBudgetIntoSystemParts(
  parts: string[],
  input: InlineAiAuthorialContextInput,
  totalMaxChars: number,
): void {
  const used = parts.reduce((acc, p) => acc + p.length + 2, 0);
  const block = formatInlineAiAuthorialBudgetBlock({
    ...input,
    maxChars: Math.max(0, totalMaxChars - used),
  });
  if (block && !parts.some((p) => p.includes(AUTHORIAL_BLOCK_HEADER))) parts.push(block);
}

export function appendUniqueFeedbackSegments(
  systemParts: string[],
  craftBlock: string | undefined,
  feedbackBlock: string | undefined,
): void {
  if (!feedbackBlock) return;
  let hasAuthorial =
    Boolean(craftBlock?.includes(AUTHORIAL_BLOCK_HEADER)) ||
    systemParts.some((p) => p.includes(AUTHORIAL_BLOCK_HEADER));
  for (const seg of feedbackBlock.split('\n\n')) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    if (trimmed.includes(AUTHORIAL_BLOCK_HEADER)) {
      if (hasAuthorial) continue;
      hasAuthorial = true;
    }
    if (!craftBlock?.includes(trimmed) && !systemParts.some((p) => p.includes(trimmed))) {
      systemParts.push(trimmed);
    }
  }
}
