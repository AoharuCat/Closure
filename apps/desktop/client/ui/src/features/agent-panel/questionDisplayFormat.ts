const EPISODE_UUID_PATTERN =
  '(?:ep[-_])?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const RAW_EPISODE_UUID_RE = new RegExp(`^${EPISODE_UUID_PATTERN}$`, 'i');
const PAREN_EPISODE_UUID_RE = new RegExp(
  `[ \\t]*[（(]\\s*${EPISODE_UUID_PATTERN}\\s*[）)](?:[ \\t]+(?=[。，；：、.,]))?`,
  'gi',
);
const BARE_EPISODE_UUID_RE = new RegExp(`\\b${EPISODE_UUID_PATTERN}\\b`, 'gi');
const BARE_EPISODE_UUID_DELETE_RE = new RegExp(
  `[ \\t]*\\b${EPISODE_UUID_PATTERN}\\b(?:[ \\t]+(?=[。，；：、.,]))?`,
  'gi',
);

const SNAKE_SLUG_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/i;
const MULTI_KEBAB_SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){2,}$/;
const NATURAL_HYPHEN_CONNECTOR_RE = /-(?:of|to|on|in|by|and|or|the)-/;

const LEADING_SLUG_PREFIX_RE =
  /^\s*(?:\[\s*([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*\]\s*[:：\-—–]?\s*|([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*[:：\-—–]\s+)/i;
const TRAILING_PAREN_SLUG_RE = /\s*[（([]\s*([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*[）)\]]\s*$/i;

export function isRawEpisodeUuid(raw: string): boolean {
  return RAW_EPISODE_UUID_RE.test(raw.trim());
}

/**
 * Formats host read-scope details for authors:
 * - Drops redundant parenthesized technical episode IDs like `(ep-<uuid>)` / `（ep-<uuid>）`
 *   when a readable episode title is already present, collapsing stray spaces only at the
 *   deletion site so locale punctuation spacing (e.g. `fr-FR` `Cible : ...`) stays intact.
 * - Replaces any remaining bare 36-char episode UUID (e.g. when episode title was empty)
 *   with a safe localized fallback label.
 */
export function formatReadScopeDetailForAuthor(
  detail: string,
  fallbackEpisodeLabel: string,
): string {
  const safeFallback = fallbackEpisodeLabel.trim();
  const withoutParens = detail.replace(PAREN_EPISODE_UUID_RE, '');
  const withoutBareUuid = safeFallback
    ? withoutParens.replace(BARE_EPISODE_UUID_RE, safeFallback)
    : withoutParens.replace(BARE_EPISODE_UUID_DELETE_RE, '');
  return withoutBareUuid.replace(/ {2,}/g, ' ').trim();
}

const KNOWN_FIELD_SLUG_KEYS: Readonly<Record<string, string>> = {
  creative_brief: 'workbench.targetLabels.creative_brief',
  creative_preferences: 'workbench.targetLabels.creative_preferences',
  outline: 'workbench.targetLabels.outline',
  episode_outlines: 'workbench.targetLabels.episode_outlines',
  scene_graph: 'workbench.targetLabels.scene_graph',
  asset_cards: 'workbench.targetLabels.asset_cards',
  relationship_graph: 'workbench.targetLabels.relationship_graph',
  promise_registry: 'workbench.targetLabels.promise_registry',
  world_setting: 'workbench.targetLabels.world_setting',
  world_sim: 'workbench.targetLabels.world_sim',
  world_sim_v2: 'workbench.targetLabels.world_sim',
  info_release_map: 'workbench.targetLabels.info_release_map',
  emotion_curve: 'workbench.targetLabels.emotion_curve',
  pacing_curve: 'workbench.targetLabels.pacing_curve',
  growth_curve: 'workbench.targetLabels.growth_curve',
  arc_registry: 'workbench.targetLabels.arc_registry',
  story_decisions: 'workbench.targetLabels.story_decisions',
  feedback_ledger: 'workbench.targetLabels.feedback_ledger',
  overview: 'workbench.targetLabels.overview',
  atlas: 'workbench.targetLabels.atlas',
  world_map: 'workbench.targetLabels.atlas',
};

const KNOWN_SETTING_PATH_KEYS: Readonly<Record<string, string>> = {
  'settings/writing-rules.json': 'workbench.targetPaths.writingRules',
  'settings/style.md': 'workbench.targetPaths.writingStyle',
  'settings/chapter-rule-overrides.json': 'workbench.targetPaths.chapterRuleOverrides',
  'settings/card-schema.json': 'workbench.targetPaths.cardSchema',
  'project.yaml': 'workbench.targetPaths.projectConfig',
};

function resolveLocalizedKey(
  t: ((key: string) => string) | undefined,
  key: string | undefined,
): string | null {
  if (!t || !key) return null;
  const translated = t(key);
  return translated && translated !== key ? translated : null;
}

export function formatWorkbenchTargetIdForAuthor(
  id: string,
  fallbackLabel: string,
  t?: (key: string) => string,
): string {
  const trimmed = id.trim();
  if (!trimmed) return fallbackLabel.trim() || id;
  if (isRawEpisodeUuid(trimmed)) return fallbackLabel.trim() || trimmed;

  const normalizedPath = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const pathHit = resolveLocalizedKey(t, KNOWN_SETTING_PATH_KEYS[normalizedPath]);
  if (pathHit) return pathHit;

  const strippedPrefix = trimmed.replace(/^(?:field|setting|file|target):/i, '').trim();
  const lowerSlug = strippedPrefix.toLowerCase();
  const slugHit = resolveLocalizedKey(t, KNOWN_FIELD_SLUG_KEYS[lowerSlug]);
  if (slugHit) return slugHit;

  const prefixedPath = strippedPrefix.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const prefixedPathHit = resolveLocalizedKey(t, KNOWN_SETTING_PATH_KEYS[prefixedPath]);
  if (prefixedPathHit) return prefixedPathHit;

  if (isRawEpisodeUuid(strippedPrefix)) return fallbackLabel.trim() || strippedPrefix;
  return trimmed;
}

/**
 * Detects bare machine/enum slugs such as `adopt_existing_brief`, `co_create_brief`,
 * or `adopt-existing-brief` so UI sub-copy/chips never expose internal identifiers while
 * preserving real human axis tags (e.g. `阻碍·人为谋略`, `Plot Twist`, `Co-op`,
 * `Enemies-to-Lovers`, `Slice-of-Life`, `step-by-step`).
 */
export function isTechnicalSlug(raw: string | undefined | null): boolean {
  if (!raw) return false;
  const unwrapped = raw
    .trim()
    .replace(/^[`[\]()（）]+/, '')
    .replace(/[`[\]()（）]+$/, '')
    .trim();
  if (!unwrapped) return false;
  if (SNAKE_SLUG_RE.test(unwrapped)) return true;
  return MULTI_KEBAB_SLUG_RE.test(unwrapped) && !NATURAL_HYPHEN_CONNECTOR_RE.test(unwrapped);
}

export function sanitizeCandidateAxisTag(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || isTechnicalSlug(trimmed)) return undefined;
  return trimmed;
}

function stripBoundaryTechnicalSlugs(text: string): string {
  let next = text;
  const withoutLeading = next.replace(LEADING_SLUG_PREFIX_RE, '').trim();
  if (withoutLeading.length > 0) next = withoutLeading;
  const withoutTrailing = next.replace(TRAILING_PAREN_SLUG_RE, '').trim();
  if (withoutTrailing.length > 0) next = withoutTrailing;
  return next;
}

const PAREN_INTERNAL_EPISODE_ID_RE =
  /[ \t]*[（(]\s*ep[-_](?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*[）)](?:[ \t]+(?=[。，；：、.,]))?/gi;

export function stripParentheticalInternalEpisodeIds(raw = ''): string {
  return raw.replace(PAREN_INTERNAL_EPISODE_ID_RE, '').replace(/(?<=\S)[ \t]{2,}(?=\S)/g, ' ');
}

export function cleanCandidateHeadlineForAuthor(raw = ''): string {
  const cleaned = stripParentheticalInternalEpisodeIds(
    raw
      .replace(/\\n+/g, ' ')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1'),
  ).trim();
  return stripBoundaryTechnicalSlugs(cleaned);
}

export function sanitizeCandidateDetailForAuthor(
  raw?: string,
  options?: { isReadContext?: boolean; fallbackEpisodeLabel?: string },
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || isTechnicalSlug(trimmed)) return undefined;
  let next = stripBoundaryTechnicalSlugs(trimmed);
  if (options?.isReadContext) {
    next = formatReadScopeDetailForAuthor(next, options.fallbackEpisodeLabel ?? '');
  }
  return next.length > 0 ? next : undefined;
}

const PAREN_SCENE_ID_RE = /[ \t]*[（(]\s*sc-\d+(?:-\d+)*\s*[）)]/gi;
const BARE_SCENE_ID_RE = /\bsc-\d+-\d+(?:-\d+)*\b/gi;
const INTERNAL_ROOTS =
  '(?:brief|chapterBrief|scene_graph|creative_brief|world_setting|outline|episode_outlines|asset_cards|relationship_graph|promise_registry|story_decisions|feedback_ledger|chapter_summary|info_release_map|emotion_curve|pacing_curve|growth_curve|arc_registry|plotPoints|characterProgressions)';
const INLINE_INTERNAL_JSON_PATH_RE = new RegExp(
  `[ \\t]*(?:[（(]\\s*${INTERNAL_ROOTS}(?:\\.[a-z0-9_]+|\\[\\d+\\])+\\s*[）)]|${INTERNAL_ROOTS}(?:\\.[a-z0-9_]+|\\[\\d+\\])+)`,
  'gi',
);
const INLINE_SETTINGS_FILE_RE =
  /[ \t]*(?:[（(]\s*(?:settings|chapters|maps|\.closure)\/[a-z0-9_./-]+\s*[）)]|(?:settings|chapters|maps|\.closure)\/[a-z0-9_./-]+)/gi;

const AUTHOR_OVERRIDE_MARKER_RE = /【作者已放行冲突】\s*/g;
const INTERNAL_TOOL_NAMES =
  '(?:recall_story|read_chapters|inspect_world|inspect_plot|inspect_atlas|search_craft)';
const TOOL_CALL_ARGS = '\\s*\\((?:[^()]|\\([^()]*\\))*\\)';
const PAREN_TOOL_CALL_RE = new RegExp(
  `[ \\t]*[（(]\\s*(?:(?:请|先|需)?(?:调用|使用|通过)\\s*)?\`?${INTERNAL_TOOL_NAMES}(?:${TOOL_CALL_ARGS})?\`?\\s*[）)]`,
  'gi',
);
const INLINE_TOOL_CALL_RE = new RegExp(
  `(?:(?:请|先|需)?(?:调用|使用|通过)\\s*)?\`?${INTERNAL_TOOL_NAMES}${TOOL_CALL_ARGS}\`?`,
  'gi',
);
const BARE_TOOL_NAME_RE = new RegExp(`\\b${INTERNAL_TOOL_NAMES}\\b`, 'gi');
const ESCALATE_ENTITY_ID_RE = /\b(rule|item|faction|prom|edge|arc)-([a-z0-9][a-z0-9_-]*)\b/gi;
const ESCALATE_ENTITY_LABELS: Readonly<Record<string, string>> = {
  rule: '相关规则设定',
  item: '相关道具',
  faction: '相关阵营',
  prom: '相关伏笔',
  edge: '相关人物关系',
  arc: '相关主线弧光',
};

type AuthorTextRule = readonly [RegExp, string | ((...args: string[]) => string)];

function fmtIndexed(prefix: string, rawIdx: string, unit: string): string {
  const idx = Number(rawIdx);
  return Number.isFinite(idx) ? `第${idx + 1}${unit}${prefix}` : prefix;
}

function fmtRange(prefix: string, rawA: string, sep: string, rawB: string, unit: string): string {
  const a = Number(rawA) + 1;
  const b = Number(rawB) + 1;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return prefix;
  const joined = /与|和|&/.test(sep) ? `第${a}、${b}` : `第${a}至${b}`;
  return `${joined}${unit}${prefix}`;
}

const CLASSIFICATION_LABELS: Readonly<Record<string, string>> = {
  aligned: '符合规划',
  organic_elevation: '有机升华',
  execution_drift: '执行偏移',
  mixed: '混合问题',
};
const ACTION_LABELS: Readonly<Record<string, string>> = {
  accept_and_sync_plan: '接受并同步规划',
  accept: '接受',
  revise_draft: '修订草稿',
  escalate_author: '交作者决断',
};
const SEVERITY_TAG_LABELS: Readonly<Record<string, string>> = {
  high: '高优',
  medium: '中优',
  low: '低优',
};
const ESCALATE_PRE_STRIP_RULES: ReadonlyArray<AuthorTextRule> = [
  [
    /loop cap\s+\(?(\d+)\)?\s+reached;\s*escalating to user/gi,
    '自审修订已达上限（第$1轮），交由作者决断',
  ],
  [
    /\bclassification=(aligned|organic_elevation|execution_drift|mixed)\b/gi,
    (_, v: string) => `判定=${CLASSIFICATION_LABELS[v.toLowerCase()] ?? v}`,
  ],
  [
    /\baction=(accept_and_sync_plan|accept|revise_draft|escalate_author)\b/gi,
    (_, v: string) => `建议=${ACTION_LABELS[v.toLowerCase()] ?? v}`,
  ],
  [/\bProseCraft\.trait_checklist(?:_recitation)?\b/gi, '设定卡复读'],
  [/\bProseCraft\.ink_allocation_inverted\b/gi, '笔墨倒挂'],
  [/\bSceneCraft\.contrived_trait_trigger\b/gi, '生硬触发设定'],
  [/\bSceneCraft\.character_bone\b/gi, '人物骨相'],
  [/\bProseCraft\.cadence\b/gi, '叙事节奏'],
  [/\b(?:ChapterBrief|chapterBrief)\.ending\b/gi, '本章收束要求'],
  [/\b(?:ChapterBrief|chapterBrief)\.goal\b/gi, '本章目标'],
  [/\b(?:ChapterBrief|chapterBrief)\.opening\b/gi, '开篇切入'],
  [/\b(?:ChapterBrief|chapterBrief)\.nextHook\b/gi, '章末钩子'],
  [/\bmustHide\s*\/\s*doNotWrite\b/gi, '暂不揭露/禁写约束'],
  [/\b(?:ChapterBrief|chapterBrief)\.doNotWrite\b/gi, '本章禁写约束'],
  [/\b(?:ChapterBrief|chapterBrief)\.mustHide\b/gi, '本章暂不揭露项'],
  [/\bhigh\s*(\d+)\s*\/\s*medium\s*(\d+)\s*\/\s*low\s*(\d+)\b/gi, '高优 $1 / 中优 $2 / 低优 $3'],
  [
    /\[(high|medium|low)\]/gi,
    (_, lvl: string) => `[${SEVERITY_TAG_LABELS[lvl.toLowerCase()] ?? lvl}]`,
  ],
  [/\bsc-(\d+)-(\d+)\b/gi, '第$1章第$2场'],
  [/\[P([1-9]\d{0,3})\]/gi, '第$1段'],
];

const ESCALATE_FIELD_REPLACEMENTS: ReadonlyArray<AuthorTextRule> = [
  [
    /\b(?:chapterBrief\.)?manipulationDirectives\[(\d+)\]\s*(与|和|&|\/|\.\.|至|-)\s*\[?(\d+)\]?(?:\.[a-z0-9_]+)*/gi,
    (_, a, sep, b) => fmtRange('人物手法提示', a!, sep!, b!, '条'),
  ],
  [
    /\b(?:chapterBrief\.)?manipulationDirectives\[(\d+)\](?:\.[a-z0-9_]+)*/gi,
    (_, idx) => fmtIndexed('人物手法提示', idx!, '条'),
  ],
  [/\b(?:chapterBrief\.)?(?:manipulationDirectives|manipulation_directives)\b/gi, '人物手法提示'],
  [/\b(?:chapterBrief\.)?(?:plotPoints|plot_points)\b/gi, '本章情节点'],
  [/\b(?:chapterBrief\.)?(?:assetRefs|asset_refs)\b/gi, '关联设定'],
  [/\b(?:chapterBrief\.)?(?:location_refs|locationRefs)\b/gi, '关联地点'],
  [/\b(?:chapterBrief\.)?(?:timeHorizon|time_horizon)\b/gi, '时间范围'],
  [/\b(?:chapterBrief\.)?(?:emotionTarget|emotion_target)(?:\.[a-z0-9_]+)*\b/gi, '本章情绪目标'],
  [/\b(?:chapterBrief\.)?(?:promiseTasks|promise_tasks)\b/gi, '伏笔推进项'],
  [/\b(?:chapterBrief\.)?(?:openDecisions|open_decisions)\b/gi, '待定情节项'],
  [/\b(?:scene_graph|sceneGraph)\b/gi, '场次结构'],
  [/\b(?:chapterBrief\.)?(?:mustHide|must_hide)\b/gi, '本章暂不揭露项'],
  [/\b(?:chapterBrief\.)?(?:readerKnows|reader_knows)\b/gi, '读者已知信息'],
  [/\b(?:chapterBrief\.)?(?:hintOnly|hint_only)\b/gi, '本章仅作暗示项'],
  [/\b(?:chapterBrief\.)?(?:characterBlinds|character_blinds)\b/gi, '角色盲区'],
  [/\b(?:chapterBrief\.)?(?:doNotWrite|do_not_write)\b/gi, '本章禁写约束'],
  [/\b(?:source_hint|sourceHint)\b/gi, '核查线索'],
];

/**
 * Strips raw scene IDs (e.g. `（sc-8-2）`, `sc-8-2`), internal tool calls, marker prefixes,
 * entity ID slugs, and inline internal JSON/file grounding paths from author-facing notes.
 */
export function sanitizeEscalateTextForAuthor(raw: string): string {
  let next = raw.replace(AUTHOR_OVERRIDE_MARKER_RE, '').replace(PAREN_SCENE_ID_RE, '');
  for (const [pattern, replacement] of ESCALATE_PRE_STRIP_RULES) {
    next =
      typeof replacement === 'string'
        ? next.replace(pattern, replacement)
        : next.replace(pattern, replacement);
  }
  next = next
    .replace(BARE_SCENE_ID_RE, '')
    // Translate bare indexed plotPoints[N] before INLINE_INTERNAL_JSON_PATH_RE strips dotted paths.
    .replace(/\b(?:chapterBrief\.)?plotPoints\[(\d+)\](?![.[])/gi, (_, idx: string) =>
      fmtIndexed('情节点', idx, '个'),
    )
    .replace(INLINE_INTERNAL_JSON_PATH_RE, '')
    .replace(INLINE_SETTINGS_FILE_RE, '')
    .replace(PAREN_TOOL_CALL_RE, '')
    .replace(INLINE_TOOL_CALL_RE, '')
    .replace(BARE_TOOL_NAME_RE, '相关资料核查');
  for (const [pattern, replacement] of ESCALATE_FIELD_REPLACEMENTS) {
    next =
      typeof replacement === 'string'
        ? next.replace(pattern, replacement)
        : next.replace(pattern, replacement);
  }
  next = next.replace(ESCALATE_ENTITY_ID_RE, (_full, pfx: string) => {
    const key = pfx.toLowerCase();
    return Object.hasOwn(ESCALATE_ENTITY_LABELS, key) ? ESCALATE_ENTITY_LABELS[key]! : '相关设定';
  });
  return next
    .replace(/`([\u4e00-\u9fff0-9、，；：\s]+)`/g, '$1')
    .replace(/``/g, '')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/([（(])[ \t·；;，,]+/g, '$1')
    .replace(/[ \t·；;，,]+([）)])/g, '$1')
    .replace(/\s*[·；;]\s*(?=[·；;]|$)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/(?:^[ \t·；;，,]+|[ \t·；;，,]+$)/g, '')
    .trim();
}
