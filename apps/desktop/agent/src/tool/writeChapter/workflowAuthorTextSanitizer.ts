const INTERNAL_TOOL_NAMES =
  '(?:recall_story|read_chapters|inspect_world|inspect_plot|inspect_atlas|search_craft)';
const TOOL_CALL_ARGS = '\\s*\\((?:[^()]|\\([^()]*\\))*\\)';

const INTERNAL_TOOL_PHRASE_RE = new RegExp(
  `(?:请|先|需)?(?:调用|使用|通过)\\s*\`?${INTERNAL_TOOL_NAMES}(?:${TOOL_CALL_ARGS})?\`?`,
  'gi',
);
const INTERNAL_TOOL_CALL_RE = new RegExp(`\`?${INTERNAL_TOOL_NAMES}${TOOL_CALL_ARGS}\`?`, 'gi');
const INTERNAL_TOOL_BARE_RE = new RegExp(`\\b${INTERNAL_TOOL_NAMES}\\b`, 'gi');

const AUTHOR_OVERRIDE_MARKER_RE = /【作者已放行冲突】\s*/g;
const SCENE_COORDINATE_RE = /\b(?:sc|s)-(\d+)-(\d+)\b/gi;
const SCENE_SLUG_RE = /\bsc-([a-z0-9][a-z0-9_-]*)\b/gi;
const EPISODE_NUMBER_RE = /\bep-(\d+)\b/gi;
const EPISODE_SLUG_RE = /\bep-([a-z0-9][a-z0-9_-]*)\b/gi;
const NAMED_ENTITY_ID_RE = /\b(char|org|loc)-([a-z0-9][a-z0-9_-]*)\b/gi;
const TECHNICAL_ENTITY_ID_RE = /\b(rule|item|faction|prom|edge|arc)-([a-z0-9][a-z0-9_-]*)\b/gi;

const NAMED_ENTITY_PREFIX_LABELS: Readonly<Record<string, string>> = {
  char: '角色',
  org: '组织',
  loc: '地点',
};

const TECHNICAL_ENTITY_PREFIX_LABELS: Readonly<Record<string, string>> = {
  rule: '相关规则设定',
  item: '相关道具',
  faction: '相关阵营',
  prom: '相关伏笔',
  edge: '相关人物关系',
  arc: '相关主线弧光',
};

type ReplacementRule = readonly [RegExp, string | ((...args: string[]) => string)];

function formatIndexedField(prefix: string, rawIdx: string, unit: string): string {
  const idx = Number(rawIdx);
  return Number.isFinite(idx) ? `第${idx + 1}${unit}${prefix}` : prefix;
}

function formatRangeField(
  prefix: string,
  rawA: string,
  sep: string,
  rawB: string,
  unit: string,
): string {
  const a = Number(rawA) + 1;
  const b = Number(rawB) + 1;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return prefix;
  const joined = /与|和|&/.test(sep) ? `第${a}、${b}` : `第${a}至${b}`;
  return `${joined}${unit}${prefix}`;
}

export const INTERNAL_FIELD_REPLACEMENTS: ReadonlyArray<ReplacementRule> = [
  [/\b(?:chapterBrief\.)?craftBlueprint\.infoGapHook\b/g, '信息差钩子'],
  [/\b(?:chapterBrief\.)?craftBlueprint(?:\.[A-Za-z0-9_]+)*\b/g, '技法蓝图'],
  [/\b(?:chapterBrief\.)?namingProfile\.deprecatedNames\b/g, '已废弃旧名'],
  [/\b(?:chapterBrief\.)?namingProfile(?:\.[A-Za-z0-9_]+)*\b/g, '命名设定'],
  [/\b(?:chapterBrief\.)?characterProgressions\b/g, '角色成长推进'],
  [/\bcharacter_progressions\b/g, '角色成长推进'],
  [
    /\b(?:chapterBrief\.)?plotPoints\[(\d+)\](?:\.[A-Za-z0-9_]+)*/g,
    (_, idx) => formatIndexedField('情节点', idx!, '个'),
  ],
  [/\b(?:chapterBrief\.)?(?:plotPoints|plot_points)\b/g, '本章情节点'],
  [
    /\b(?:chapterBrief\.)?manipulationDirectives\[(\d+)\]\s*(与|和|&|\/|\.\.|至|-)\s*\[?(\d+)\]?(?:\.[A-Za-z0-9_]+)*/g,
    (_, a, sep, b) => formatRangeField('人物手法提示', a!, sep!, b!, '条'),
  ],
  [
    /\b(?:chapterBrief\.)?manipulationDirectives\[(\d+)\](?:\.[A-Za-z0-9_]+)*/g,
    (_, idx) => formatIndexedField('人物手法提示', idx!, '条'),
  ],
  [/\b(?:chapterBrief\.)?(?:manipulationDirectives|manipulation_directives)\b/g, '人物手法提示'],
  [/\bevolutionStages\[\d+\]/g, '成长阶段'],
  [/\bevolutionStages\b/g, '成长阶段'],
  [/\bdetails(?:\.[A-Za-z0-9_]+)+\b/g, '设定细项'],
  [/\b(?:turningPoint|turning_point)\b/g, '成长转折点'],
  [/\b(?:chapterBrief\.)?(?:assetRefs|asset_refs)\b/g, '关联设定'],
  [/\b(?:chapterBrief\.)?(?:location_refs|locationRefs)\b/g, '关联地点'],
  [/\b(?:chapterBrief\.)?(?:timeHorizon|time_horizon)\b/g, '时间范围'],
  [/\b(?:chapterBrief\.)?(?:emotionTarget|emotion_target)(?:\.[A-Za-z0-9_]+)*\b/g, '本章情绪目标'],
  [/\b(?:chapterBrief\.)?(?:promiseTasks|promise_tasks)\b/g, '伏笔推进项'],
  [/\b(?:chapterBrief\.)?(?:openDecisions|open_decisions)\b/g, '待定情节项'],
  [/\b(?:scene_graph|sceneGraph)(?:\.[A-Za-z0-9_]+|\[\d+\])*\b/g, '场次结构'],
  [/\b(?:chapterBrief\.)?(?:recompileHints|recompile_hints)\b/g, '重编提示'],
  [/\b(?:chapterBrief\.)?(?:mustHide|must_hide)\b/g, '本章暂不揭露项'],
  [/\b(?:chapterBrief\.)?(?:hintOnly|hint_only)\b/g, '本章仅作暗示项'],
  [/\b(?:chapterBrief\.)?(?:doNotWrite|do_not_write)\b/g, '本章禁写约束'],
  [/\b(?:chapterBrief\.)?(?:readerKnows|reader_knows)\b/g, '读者已知信息'],
  [/\b(?:chapterBrief\.)?(?:protagonistKnows|protagonist_knows)\b/g, '主角已知信息'],
  [/\b(?:chapterBrief\.)?(?:characterBlinds|character_blinds)\b/g, '角色盲区'],
  [/\b(?:chapterBrief\.)?(?:infoGapHook|info_gap_hook)\b/g, '信息差钩子'],
  [/\b(?:chapterBrief\.)?(?:execution_plan|executionPlan)\b/g, '场次执行安排'],
  [/\b(?:source_hint|sourceHint)\b/g, '核查线索'],
  [/\bscene_ref\b/g, '场次'],
  [/\bplan_says\b/g, '原规划'],
  [/\bbrief_says\b/g, '拟定规避方案'],
  [/\bresearch_contradiction\b/g, '写前核查冲突'],
  [/\bverify_exhausted\b/g, '核查缺漏未清'],
  [/\bpaid_off\b/gi, '已兑现'],
  [/`planned`/gi, '已规划'],
  [
    /((?:状态|阶段|动作|标记|伏笔|当前|为|是)\s*[:：=]?\s*|[:：=]\s*)`?planned`?(?![A-Za-z0-9_])/gi,
    '$1已规划',
  ],
  [/(?<=[（(【[/、，；,\s])`?planned`?(?=[）)】\]/、，；,])/gi, '已规划'],
  [/(?<=[\u4e00-\u9fff])\s*planned\b|\bplanned(?=\s*[\u4e00-\u9fff])/g, '已规划'],
  [/`advance`/gi, '推进'],
  [
    /((?:状态|阶段|动作|标记|节拍|当前|为|是)\s*[:：=]?\s*|[:：=]\s*)`?advance`?(?![A-Za-z0-9_])/gi,
    '$1推进',
  ],
  [/(?<=[（(【[/、，；,\s])`?advance`?(?=[）)】\]/、，；,])/gi, '推进'],
  [/(?<=[\u4e00-\u9fff])\s*advance\b|\badvance(?=\s*[\u4e00-\u9fff])/g, '推进'],
  [/\bchapterBrief(?:\.[A-Za-z0-9_]+|\[\d+\])*\b/g, '本章任务卡'],
  [
    /\b(?:brief|creative_brief|world_setting|episode_outlines|asset_cards|relationship_graph|promise_registry|story_decisions|feedback_ledger|info_release_map|emotion_curve|pacing_curve|growth_curve|arc_registry)(?:\.[A-Za-z0-9_]+|\[\d+\])+\b/g,
    '对应规划字段',
  ],
];

const AUDIT_PROSE_TOKEN_REPLACEMENTS: ReadonlyArray<ReplacementRule> = [
  [/[（(]\s*`?accept_as_truth`?\s*[）)]/gi, ''],
  [/[（(]\s*`?escalate_accepted`?\s*[）)]/gi, ''],
  [/\[\s*`?organic_elevation`?\s*\]\s*/gi, '【自然升华】'],
  [/([为是：:=])\s*`?organic_elevation`?(?![A-Za-z0-9_])/gi, '$1自然升华'],
  [/\borganic_elevation\b/gi, '自然升华'],
  [/([为是：:=])\s*`?accept_as_truth`?(?![A-Za-z0-9_])/gi, '$1采纳为正史'],
  [/\baccept_as_truth\b/gi, '采纳为正史'],
  [/\bescalate_accepted\b/gi, '裁决后采纳为正史'],
  [/([为是：:=])\s*`?execution_drift`?(?![A-Za-z0-9_])/gi, '$1执行偏移'],
  [/\bexecution_drift\b/gi, '执行偏移'],
  [
    /(审核结论|结论|判定|审核结果|审稿结果|总评|复审|终审|初审)(\s*(?:为|是|[:：=]))\s*`?pass`?(?![A-Za-z0-9_])/gi,
    '$1$2通过',
  ],
  [/(非|未|不是|并非|未达)\s*`?pass`?(?![A-Za-z0-9_])/gi, '$1通过'],
  [/\bseverity\s*=\s*`?block`?(?![A-Za-z0-9_])/gi, '硬拦截'],
  [/\bseverity\s*=\s*`?warn(?:ing)?`?(?![A-Za-z0-9_])/gi, '软建议'],
  [/\bblock\s*\/\s*warn(?:ing)?\b/gi, '硬拦截/软建议'],
  [/(初审|复审|终审|审稿|主审|双目审稿|硬性)\s*`?block`?(?![A-Za-z0-9_])/gi, '$1硬拦截'],
  [/([一二三四五六七八九十两\d]+\s*(?:处|条|项|个))\s*`?block`?(?![A-Za-z0-9_])/gi, '$1硬拦截'],
  [/(存在|命中|报|标|触发|仅余|仍有|保留|无)\s*`?block`?(?![A-Za-z0-9_])/gi, '$1硬拦截'],
  [/(初审|复审|终审|审稿|主审|双目审稿)\s*`?warn(?:ing)?`?(?![A-Za-z0-9_])/gi, '$1软建议'],
  [
    /([一二三四五六七八九十两\d]+\s*(?:处|条|项|个))\s*`?warn(?:ing)?`?(?![A-Za-z0-9_])/gi,
    '$1软建议',
  ],
  [/(存在|命中|报|标|触发|仅余|仍有|保留|无)\s*`?warn(?:ing)?`?(?![A-Za-z0-9_])/gi, '$1软建议'],
];

function formatEntitySlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function applyReplacement(out: string, [pattern, replacement]: ReplacementRule): string {
  return typeof replacement === 'string'
    ? out.replace(pattern, replacement)
    : out.replace(pattern, replacement);
}

/** Replaces internal schema/field/tool/entity identifiers with readable Chinese labels for author-facing prompts. */
export function sanitizeAuthorFacingPauseText(
  text: string,
  entityDisplayNames?: Readonly<Record<string, string>>,
): string {
  let out = text.replace(/\s+/g, ' ').trim();
  if (!out) return '';
  out = out.replace(AUTHOR_OVERRIDE_MARKER_RE, '');
  out = out.replace(INTERNAL_TOOL_PHRASE_RE, '核查相关档案');
  out = out.replace(INTERNAL_TOOL_CALL_RE, '');
  out = out.replace(INTERNAL_TOOL_BARE_RE, '相关资料核查');
  for (const rule of INTERNAL_FIELD_REPLACEMENTS) out = applyReplacement(out, rule);
  for (const rule of AUDIT_PROSE_TOKEN_REPLACEMENTS) out = applyReplacement(out, rule);
  out = out.replace(
    SCENE_COORDINATE_RE,
    (_, ch: string, sc: string) => `第${Number(ch)}章第${Number(sc)}场`,
  );
  out = out.replace(SCENE_SLUG_RE, '对应场次');
  out = out.replace(EPISODE_NUMBER_RE, (_, ch: string) => `第${Number(ch)}章`);
  out = out.replace(EPISODE_SLUG_RE, '对应章节');
  out = out.replace(NAMED_ENTITY_ID_RE, (full, pfx: string, slug: string) => {
    const key = full.toLowerCase();
    if (entityDisplayNames && Object.hasOwn(entityDisplayNames, key))
      return entityDisplayNames[key]!;
    const pfxKey = pfx.toLowerCase();
    const label = Object.hasOwn(NAMED_ENTITY_PREFIX_LABELS, pfxKey)
      ? NAMED_ENTITY_PREFIX_LABELS[pfxKey]!
      : '条目';
    return `${label} ${formatEntitySlug(slug)}`;
  });
  out = out.replace(TECHNICAL_ENTITY_ID_RE, (full, pfx: string) => {
    const key = full.toLowerCase();
    if (entityDisplayNames && Object.hasOwn(entityDisplayNames, key))
      return entityDisplayNames[key]!;
    const pfxKey = pfx.toLowerCase();
    return Object.hasOwn(TECHNICAL_ENTITY_PREFIX_LABELS, pfxKey)
      ? TECHNICAL_ENTITY_PREFIX_LABELS[pfxKey]!
      : '相关设定';
  });
  out = out
    .replace(/`([\u4e00-\u9fff0-9、，；：\s]+)`/g, '$1')
    .replace(/``/g, '')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/([（(])\s+/g, '$1')
    .replace(/\s+([）)])/g, '$1')
    .replace(/ {2,}/g, ' ')
    .replace(/^[：:；;，,、\s]+|[：:；;，,、\s]+$/g, '')
    .trim();
  return out;
}

function findLastBoundary(windowText: string, minCut: number, re: RegExp): number {
  for (let i = windowText.length - 1; i >= minCut; i -= 1) {
    if (re.test(windowText[i]!)) return i;
  }
  return -1;
}

export function truncateAuthorFacingLine(
  text: string,
  maxChars = 240,
  entityDisplayNames?: Readonly<Record<string, string>>,
): string {
  const clean = sanitizeAuthorFacingPauseText(text, entityDisplayNames);
  if (clean.length <= maxChars) return clean;
  const minCut = Math.floor(maxChars * 0.55);
  const windowText = clean.slice(0, maxChars);
  const terminalIdx = findLastBoundary(windowText, minCut, /[。！？]/);
  if (terminalIdx >= minCut) return clean.slice(0, terminalIdx + 1);
  const clauseIdx = findLastBoundary(windowText, minCut, /[；，;,]/);
  if (clauseIdx >= minCut) return `${clean.slice(0, clauseIdx).trimEnd()}…`;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}
