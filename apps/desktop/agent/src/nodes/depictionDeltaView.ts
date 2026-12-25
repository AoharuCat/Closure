import {
  DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
  DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS,
  DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS,
  DEPICTION_FOLDABLE_CHARACTER_SLOTS,
  type AssetCard,
  type AuthorObsessionItem,
  type DepictionFoldableCharacterSlot,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import {
  getDepictionExposurePort,
  type DepictionExposureEntry,
  type DepictionExposurePort,
  type DepictionExposureState,
} from './depictionExposurePort';

export const GRAVITY_INVARIANT_COLD_CONSTRAINT =
  '以下特征读者已熟知，视为背景重力默认存在；仅在物理遮挡/磨损/主动使用或特写偏爱时自然带出，严禁说明书逐条复读或拿常态衣着制造廉价失误。';

const EXCERPT_PROMPT_MAX_CHARS = 100;
const SLOT_LABELS: Readonly<Record<DepictionFoldableCharacterSlot, string>> = {
  visualSignature: '标志外貌',
  attireAndDemeanor: '衣着气质',
  habitualGesture: '习惯动作',
  ironicProp: '反差随身物',
  idleActions: '待机微动作',
};

export interface FoldableSlotContent {
  slot: DepictionFoldableCharacterSlot | 'prop_appearance';
  label: string;
  text: string;
}
export type DepictionFoldReason =
  | 'folded_fresh'
  | 'unestablished'
  | 'backfill_pending'
  | 'exempt_outline_named'
  | 'exempt_author_obsession'
  | 'exempt_state_changed'
  | 'exempt_flashback'
  | 'exempt_fading';
export interface DepictionDeltaEntityDecision {
  entityId: string;
  entityName: string;
  entityType: AssetCard['type'];
  state: DepictionExposureState | 'backfill_pending';
  folded: boolean;
  reason: DepictionFoldReason;
  narrativeDistance?: number;
  lastChapterId?: string;
  lastExcerpt?: string;
  matchedObsessionTitle?: string;
  slots: FoldableSlotContent[];
  voiceAnchor?: string;
}
export interface IndulgenceCadenceHint {
  obsessionId: string;
  title: string;
  recentHitCount: number;
  note: string;
}
export interface DepictionDeltaViewInput {
  projectDir: string;
  chapterId: string;
  onStageEntities: readonly AssetCard[];
  ratingScope: RatingScopeTag;
  povKind: 'author' | 'reader' | 'character';
  /** Strictly 1-based (`1..N`) inclusive maximum visible chapter ordinal. */
  horizonMaxOrdinal?: number;
  /** Strictly 1-based (`1..N`) ordinal of `chapterId` for distance & indulgence window calculation. */
  currentChapterOrdinal?: number;
  outlineText?: string;
  outlineNamedEntityIds?: readonly string[];
  changedStateEntityIds?: readonly string[];
  isFlashback?: boolean;
  obsessions?: readonly AuthorObsessionItem[];
  cooldownChapters?: number;
  fadingRegularChapters?: number;
  fadingMinorChapters?: number;
  port?: DepictionExposurePort | null;
}
export interface DepictionDeltaViewResult {
  active: boolean;
  backfillIncomplete: boolean;
  backfillProgress: { done: number; total: number };
  entities: DepictionDeltaEntityDecision[];
  indulgenceHints: IndulgenceCadenceHint[];
  markdown: string;
}

const clipExcerpt = (
  raw: string | undefined,
  max = EXCERPT_PROMPT_MAX_CHARS,
): string | undefined => {
  const s = raw?.replace(/\s+/g, ' ').trim();
  return !s ? undefined : s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
};
const renderText = (v: unknown): string => {
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) {
    return v
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim())
      .join('、');
  }
  if (v && typeof v === 'object') {
    return Object.values(v as Record<string, unknown>)
      .map(renderText)
      .filter(Boolean)
      .join('；');
  }
  return '';
};

/** Extracts ONLY the 5 foldable character appearance slots or prop `appearance`; never touches summary/abilities/secrets/localRules. */
export function extractFoldableDepictionSlots(card: AssetCard): FoldableSlotContent[] {
  const out: FoldableSlotContent[] = [];
  if (card.type === 'character') {
    const app = (card as { appearance?: Record<string, unknown> }).appearance;
    if (!app || typeof app !== 'object') return out;
    for (const slot of DEPICTION_FOLDABLE_CHARACTER_SLOTS) {
      const text = renderText(app[slot]);
      if (text) out.push({ slot, label: SLOT_LABELS[slot], text });
    }
  } else if (card.type === 'prop') {
    const app = (card as { appearance?: unknown }).appearance;
    const text =
      typeof app === 'string'
        ? app.trim()
        : app && typeof app === 'object'
          ? Object.values(app as Record<string, unknown>)
              .map(renderText)
              .filter(Boolean)
              .join('；')
          : '';
    if (text) out.push({ slot: 'prop_appearance', label: '外观细节', text });
  }
  return out;
}

function matchesAuthorConfirmedObsession(
  card: AssetCard,
  slots: readonly FoldableSlotContent[],
  obsessions: readonly AuthorObsessionItem[],
  ratingScope: RatingScopeTag,
): AuthorObsessionItem | undefined {
  const hay = `${card.name} ${slots.map((s) => s.text).join(' ')}`.toLowerCase();
  return obsessions.find((item) => {
    if (item.confidence !== 'author_confirmed') return false;
    if (item.ratingScope === 'adult_only' && ratingScope !== 'adult_only') return false;
    if (item.targetEntityIds?.includes(card.id)) return true;
    return Boolean(
      item.anchorKeywords?.some((kw) => kw.trim() && hay.includes(kw.trim().toLowerCase())),
    );
  });
}

function isMentionedInOutline(
  card: AssetCard,
  namedSet: ReadonlySet<string>,
  outlineText: string,
): boolean {
  if (namedSet.has(card.id)) return true;
  if (!outlineText) return false;
  if (card.name.trim() && outlineText.includes(card.name.trim())) return true;
  const basicsAliases = (card as { basics?: { aliases?: unknown } }).basics?.aliases;
  const legacyAliases = (card as { aliases?: unknown }).aliases;
  const aliases = Array.isArray(basicsAliases)
    ? basicsAliases
    : Array.isArray(legacyAliases)
      ? legacyAliases
      : [];
  return aliases.some((a) => typeof a === 'string' && a.trim() && outlineText.includes(a.trim()));
}

/**
 * Evaluates hits strictly within the recent 3-chapter window `[refOrd - 3 .. refOrd - 1]`
 * using 1-based (`1..N`) chapter ordinals. Never fabricates `refOrd` when `currentChapterOrdinal`
 * is missing or not a positive integer.
 */
export function computeRecentIndulgenceMetrics(
  rawHits: readonly number[] | undefined,
  currentChapterOrdinal?: number,
): { hitCount: number; maxStreak: number } {
  if (
    typeof currentChapterOrdinal !== 'number' ||
    !Number.isInteger(currentChapterOrdinal) ||
    currentChapterOrdinal < 1
  ) {
    return { hitCount: 0, maxStreak: 0 };
  }
  if (!Array.isArray(rawHits) || rawHits.length === 0) return { hitCount: 0, maxStreak: 0 };
  const valid = [
    ...new Set(rawHits.filter((n) => typeof n === 'number' && Number.isInteger(n) && n >= 1)),
  ].sort((a, b) => a - b);
  if (valid.length === 0) return { hitCount: 0, maxStreak: 0 };
  const recent = valid.filter((ord) => {
    const dist = currentChapterOrdinal - ord;
    return dist >= 1 && dist <= 3;
  });
  if (recent.length === 0) return { hitCount: 0, maxStreak: 0 };
  let streak = 1;
  let maxStreak = 1;
  for (let i = 1; i < recent.length; i += 1) {
    streak = recent[i]! - recent[i - 1]! <= 1 ? streak + 1 : 1;
    maxStreak = Math.max(maxStreak, streak);
  }
  return { hitCount: recent.length, maxStreak };
}

function buildIndulgenceHints(
  recentHits: Record<string, number[]>,
  obsessions: readonly AuthorObsessionItem[],
  ratingScope: RatingScopeTag,
  currentChapterOrdinal?: number,
): IndulgenceCadenceHint[] {
  const hints: IndulgenceCadenceHint[] = [];
  for (const item of obsessions) {
    if (item.cadence !== 'opportunistic_treat') continue;
    if (item.ratingScope === 'adult_only' && ratingScope !== 'adult_only') continue;
    const rawOrdinals = recentHits[item.id] ?? recentHits[`indulgence:${item.id}`] ?? [];
    const { hitCount } = computeRecentIndulgenceMetrics(rawOrdinals, currentChapterOrdinal);
    if (hitCount >= 2) {
      hints.push({
        obsessionId: item.id,
        title: item.title,
        recentHitCount: hitCount,
        note: `「${item.title}」近 ${hitCount} 章连续出现，近期浓度偏高，此处顺滑带过更显珍贵（非硬禁）。`,
      });
    }
  }
  return hints;
}

export function formatDepictionDeltaViewBlock(result: DepictionDeltaViewResult): string {
  if (!result.active && result.indulgenceHints.length === 0) return '';
  const folded = result.entities.filter((e) => e.folded);
  const unfolded = result.entities.filter((e) => !e.folded);
  const lines: string[] = ['【动态描绘新鲜度视图（仅作用于 5 项易复读外观槽与道具外观）】'];
  if (result.backfillIncomplete) {
    lines.push(
      `- 旧章回填进行中（${result.backfillProgress.done}/${result.backfillProgress.total}）：未回填实体保守处理，勿假定“首次立象”并大段说明书式重介绍。`,
    );
  }
  if (folded.length > 0) {
    lines.push(`- 重力隐喻冷约束：${GRAVITY_INVARIANT_COLD_CONSTRAINT}`);
    for (const e of folded) {
      const coord = [
        e.lastChapterId ? `最近描写=${e.lastChapterId}` : '',
        typeof e.narrativeDistance === 'number' ? `距今=${e.narrativeDistance}章` : '',
        e.lastExcerpt ? `原句=「${e.lastExcerpt}」` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const voice = e.voiceAnchor ? ` ｜ 声线锚=${e.voiceAnchor}` : '';
      lines.push(`  * [已折叠·${e.entityName}] ${coord || '冷却窗内'}${voice}`);
    }
  }
  for (const e of unfolded) {
    const text = e.slots.map((s) => `${s.label}=${s.text}`).join('；');
    if (e.reason === 'exempt_author_obsession') {
      const prev = e.lastExcerpt
        ? `（前文原句：「${e.lastExcerpt}」，请换新光影/新角度/新心境递进回味，禁闭眼复读）`
        : '（请以新光影/新角度/新心境写出递进）';
      lines.push(
        `  * [偏爱豁免·${e.entityName}${e.matchedObsessionTitle ? `/${e.matchedObsessionTitle}` : ''}] ${text}${prev}`,
      );
    } else if (e.reason === 'backfill_pending') {
      lines.push(`  * [待回填保守·${e.entityName}] 仅在动作/观察必需时轻笔带过：${text}`);
    } else if (e.reason === 'exempt_state_changed' || e.reason === 'exempt_flashback') {
      lines.push(
        `  * [${e.reason === 'exempt_flashback' ? '回忆豁免' : '状态变化豁免'}·${e.entityName}] ${text}`,
      );
    } else if (e.reason === 'exempt_fading') {
      lines.push(`  * [久未唤起轻笔重锚·${e.entityName}] ${text}`);
    } else if (e.reason === 'exempt_outline_named') {
      lines.push(`  * [大纲点名展开·${e.entityName}] ${text}`);
    } else {
      lines.push(`  * [首次立象·${e.entityName}] ${text}`);
    }
  }
  for (const h of result.indulgenceHints) lines.push(`- 偏爱浓度提醒：${h.note}`);
  return lines.join('\n');
}

/** Computes pre-write Delta-Only View via `DepictionExposurePort`, enforcing the 4 never-fold exemptions. */
export async function compileDepictionDeltaView(
  input: DepictionDeltaViewInput,
): Promise<DepictionDeltaViewResult> {
  const port = input.port !== undefined ? input.port : getDepictionExposurePort();
  const candidates = input.onStageEntities
    .map((card) => ({ card, slots: extractFoldableDepictionSlots(card) }))
    .filter((item) => item.slots.length > 0);
  const obsessions = input.obsessions ?? [];
  if (!port || candidates.length === 0) {
    return {
      active: false,
      backfillIncomplete: false,
      backfillProgress: { done: 0, total: 0 },
      entities: [],
      indulgenceHints: [],
      markdown: '',
    };
  }
  const query = await port.queryChapterExposureContext({
    projectDir: input.projectDir,
    chapterId: input.chapterId,
    onStageEntityIds: candidates.map((c) => c.card.id),
    ratingScope: input.ratingScope,
    povKind: input.povKind,
    ...(input.horizonMaxOrdinal !== undefined
      ? { horizonMaxOrdinal: input.horizonMaxOrdinal }
      : {}),
    ...(input.currentChapterOrdinal !== undefined
      ? { targetChapterOrdinal: input.currentChapterOrdinal }
      : {}),
  });
  const backfillIncomplete = query.backfillProgress.done < query.backfillProgress.total;
  const byEntity = new Map<string, DepictionExposureEntry[]>();
  for (const entry of query.entries) {
    const bucket = byEntity.get(entry.entityId) ?? [];
    bucket.push(entry);
    byEntity.set(entry.entityId, bucket);
  }
  const cooldown = input.cooldownChapters ?? DEFAULT_DEPICTION_COOLDOWN_CHAPTERS;
  const fadingRegular = input.fadingRegularChapters ?? DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS;
  const fadingMinor = input.fadingMinorChapters ?? DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS;
  const namedSet = new Set(input.outlineNamedEntityIds ?? []);
  const changedSet = new Set(input.changedStateEntityIds ?? []);
  const outlineText = input.outlineText ?? '';

  const entities: DepictionDeltaEntityDecision[] = candidates.map(({ card, slots }) => {
    const latest = [...(byEntity.get(card.id) ?? [])].sort(
      (a, b) => a.narrativeDistance - b.narrativeDistance,
    )[0];
    const tier =
      card.type === 'character' ? (card as { characterTier?: string }).characterTier : undefined;
    const fadingThreshold = tier === 'B' || tier === 'C' ? fadingMinor : fadingRegular;
    const state: DepictionExposureState | 'backfill_pending' =
      !latest || latest.state === 'unestablished'
        ? backfillIncomplete
          ? 'backfill_pending'
          : 'unestablished'
        : latest.state === 'fading' || latest.narrativeDistance >= fadingThreshold
          ? 'fading'
          : 'fresh';
    const lastExcerpt = clipExcerpt(latest?.lastExcerpt);
    const voiceRaw =
      card.type === 'character'
        ? (card as { voice?: { speechStyle?: unknown } }).voice?.speechStyle
        : undefined;
    const voiceAnchor =
      typeof voiceRaw === 'string' && voiceRaw.trim()
        ? clipExcerpt(voiceRaw.trim(), 60)
        : undefined;
    const obs = matchesAuthorConfirmedObsession(card, slots, obsessions, input.ratingScope);

    let folded = false;
    let reason: DepictionFoldReason = 'unestablished';
    if (input.isFlashback === true) reason = 'exempt_flashback';
    else if (changedSet.has(card.id)) reason = 'exempt_state_changed';
    else if (obs) reason = 'exempt_author_obsession';
    else if (isMentionedInOutline(card, namedSet, outlineText)) reason = 'exempt_outline_named';
    else if (state === 'fading') reason = 'exempt_fading';
    else if (state === 'backfill_pending') reason = 'backfill_pending';
    else if (state === 'fresh') {
      folded = true;
      reason = 'folded_fresh';
    }

    return {
      entityId: card.id,
      entityName: card.name,
      entityType: card.type,
      state,
      folded,
      reason,
      ...(latest && Number.isFinite(latest.narrativeDistance)
        ? { narrativeDistance: latest.narrativeDistance }
        : {}),
      ...(latest?.lastChapterId ? { lastChapterId: latest.lastChapterId } : {}),
      ...(lastExcerpt ? { lastExcerpt } : {}),
      ...(obs ? { matchedObsessionTitle: obs.title } : {}),
      slots,
      ...(voiceAnchor ? { voiceAnchor } : {}),
    };
  });
  const refOrdinal =
    typeof query.referenceOrdinal === 'number' &&
    Number.isInteger(query.referenceOrdinal) &&
    query.referenceOrdinal >= 1
      ? query.referenceOrdinal
      : typeof input.currentChapterOrdinal === 'number' &&
          Number.isInteger(input.currentChapterOrdinal) &&
          input.currentChapterOrdinal >= 1
        ? input.currentChapterOrdinal
        : input.horizonMaxOrdinal;
  const partial: DepictionDeltaViewResult = {
    active: entities.length > 0,
    backfillIncomplete,
    backfillProgress: query.backfillProgress,
    entities,
    indulgenceHints: buildIndulgenceHints(
      query.indulgenceRecentHits,
      obsessions,
      input.ratingScope,
      refOrdinal,
    ),
    markdown: '',
  };
  return { ...partial, markdown: formatDepictionDeltaViewBlock(partial) };
}
