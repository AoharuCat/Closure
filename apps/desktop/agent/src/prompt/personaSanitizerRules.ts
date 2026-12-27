/**
 * 单一真源：所有落盘作品资产、规划蓝图、设定记忆与后台推演指令的工具白名单。
 * Shell 单一关口（`toolExecution.ts`）与 `remote.ts` 均复用 `shouldSanitizeToolArgs`，严禁双套清单漂移。
 */
export const PERSONA_SANITIZED_TOOL_IDS: ReadonlySet<string> = new Set<string>([
  // 蓝图与大纲规划
  'screenwriting_blueprint_commit',
  'creative_brief_update',
  'genre_contract_update',
  'outline_update',
  'overview_update',
  'volume_update',
  'episode_outlines_update',
  'scene_graph_update',
  'info_release_map_update',
  'growth_curve_update',
  'pacing_curve_update',
  'emotion_curve_update',
  'promise_ledger_update',
  'foreshadow_update',
  'arc_ledger_update',
  'story_decisions_update',
  // 设定、角色、世界表与空间地图
  'asset_cards_update',
  'setting_md_update',
  'relationship_graph_update',
  'relationship_graph_apply',
  'card_schema_update',
  'world_table_define',
  'world_table_mutate',
  'write_world_events',
  'amend_world_state',
  'atlas_edit',
  'atlas_operation',
  'story_sync_apply',
  // 正文、改写与工作台草稿
  'chapter_create',
  'chapter_update',
  'chapter_write',
  'rewrite_passage',
  'workbench_write_draft',
  'write_file',
  'studio_prompt_edit',
  // 记忆、规则与技艺沉淀
  'record_author_opinion',
  'memory_update',
  'save_craft_doc',
  'writing_rules_update',
  'configure_writing_style_and_rules',
  'creative_preferences_update',
  'author_profile_update',
  'feedback_ledger_write',
  // 深度推演与子系统指令
  'deep_inquiry_start',
  'deep_reading_start',
  'deep_inquiry_steer',
  'deep_inquiry_decide',
  'deep_inquiry_apply',
  'deep_inquiry_plan_change',
  'deep_inquiry_merge',
]);

/** 判断某工具入参是否须经过人设净水中间件（单一真源）。 */
export function shouldSanitizeToolArgs(toolName: string): boolean {
  if (!toolName || typeof toolName !== 'string') return false;
  return PERSONA_SANITIZED_TOOL_IDS.has(toolName.trim());
}

export const STRUCTURAL_STRING_KEYS = new Set<string>([
  'id',
  'draftId',
  'chapterId',
  'episodeId',
  'sceneId',
  'phaseId',
  'phase_ref',
  'arcId',
  'arcRef',
  'cardId',
  'characterId',
  'targetId',
  'fromId',
  'toId',
  'runId',
  'nodeId',
  'parentNodeId',
  'rootNodeId',
  'branchId',
  'branchName',
  'refId',
  'settingId',
  'tableId',
  'unitId',
  'directiveId',
  'restoreSupersededId',
  'canonicalKey',
  'boardId',
  'memberId',
  'agentType',
  'domain',
  'scope',
  'ratingScope',
  'targetScope',
  'bookDistributionProfile',
  'projectContentMode',
  'applyBuiltInSuiteId',
  'type',
  'kind',
  'status',
  'mode',
  'action',
  'operation',
  'op',
  'role',
  'presetId',
  'quirkLevel',
  'filePath',
  'relPath',
  'path',
  'projectPath',
  'sessionId',
  'workId',
  'namespace',
  'b64hash',
  'hash',
  'sha256',
  'source',
  'sourceType',
  'visibility',
  'createdAt',
  'updatedAt',
  'color',
  'icon',
  'slug',
]);

export const ASCII_IDENTIFIER_RE = /^[A-Za-z0-9_.:/#-]+$/;

export const LEADING_META_LINE_RE =
  /^(?:(?:好的|收到|好嘞|没问题|来啦|明白|放心|嘿嘿|哼哼)[^。！？!?\n]{0,24}(?:主人|铲屎官|博士|老师|总编大人)|(?:主人|铲屎官|博士|老师)[，,！!~～\s]{1,4}(?:本喵|本总工|可露希尔|琉璃幻梦|这?就|已经|下面|以下是)|[^\n]{0,28}(?:本喵|本总工)[^\n]{0,28}[：:])$/u;

export const TRAILING_META_LINE_RE =
  /^(?:[^\n]{0,40}(?:草莓味小鱼干|快夸夸本喵|本喵随时待命|本总工随时待命)[^\n]*|(?:主人|铲屎官|博士|老师)[，,！!~～\s]{0,3}[^\n]{0,30}(?:觉得怎么样|看看满不满意|要不要本喵再改|需要调整随时喊)[^\n]*)$/u;

export const PARENTHETICAL_META_ASIDE_RE =
  /[（(][^）)\n]{0,48}?(?:本喵|本总工|可露希尔|琉璃幻梦|草莓味小鱼干|铲屎官|(?:摇尾巴|竖起猫耳|晃尾巴|晃着猫?尾巴)|(?:罗德岛(?:总工程师|工程部)|工程部(?:连夜|飞线|抢修)))[^）)\n]{0,48}?[）)]/gu;

export const FIRST_PERSON_PERSONA_CLAUSE_RE =
  /(?:本喵|本总工)(?:觉得|认为|建议|看来|猜想|整理了?|汇总了?|特地)?[，,：:\s]*/gu;

export const HONORIFIC_META_PREFIX_RE =
  /(?:^|(?<=[。！？!?\n]))\s*(?:铲屎官|主人)[，,！!~～：:\s]+(?=(?:第[零一二三四五六七八九十百千万\d]+[章节卷幕回]|【|#|-|\*|\d+\.))/gu;

// 仅在叙事/规划元语境或与工程部人设自称共现时剥离以下隐喻黑话，避免误伤科幻/工业题材正文。
const STORY_META_ANCHOR_RE =
  /总纲|大纲|卷纲|集纲|细纲|分场|伏笔|主线|支线|暗线|剧情|故事|节奏|情绪曲线|人物|角色|动机|冲突|爽点|结构|章节|水章|战力|逻辑|设定|世界观|桥段|转折|悬念|钩子|开篇|高潮|收尾|叙事|幕次|漏洞|人设|弧线|编剧/u;

const PERSONA_ENGINEERING_ANCHOR_RE = /本总工|可露希尔|罗德岛总工程师|罗德岛工程部|PRTS/u;

// 无论何种上下文均非字面工业描写的纯规划黑话短语
const UNMISTAKABLE_ENGINEERING_META_RE =
  /(?:顺手)?(?:焊死(?:逻辑)?漏洞|爽点增压(?:方案)?|伏笔断路(?:悬空)?|水章泄压掉电)/gu;

// 通用工程词（电路排线 / 功率满载 / 飞线抢修 / 泄压掉电 / 承重龙骨 / 短路跳闸）
// 仅在同分句/邻近窗口出现剧情规划锚点或人设锚点时精准剥离。
const CONTEXTUAL_ENGINEERING_JARGON_RE =
  /(?:(?:像|犹如|如同)?(?:精密)?(?:舰船)?(?:电路排线|功率满载|线路满载|飞线抢修(?:方案)?|泄压掉电|承重龙骨|短路跳闸)(?:一样|一般)?)/gu;

export function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripContextualEngineeringJargon(
  input: string,
  addMarker: (marker: string) => void,
): string {
  let out = input.replace(UNMISTAKABLE_ENGINEERING_META_RE, (m) => {
    addMarker(`eng_meta:${m.replace(/^顺手/, '')}`);
    return '';
  });

  // 先处理显式引号包裹的工程隐喻标签，如 “伏笔断路悬空”“水章泄压掉电”“动机短路跳闸”
  out = out.replace(
    /[“"「『]([^”"」』\n]{0,10}(?:伏笔|水章|战力|动机|主线|剧情|大纲|节奏)[^”"」』\n]{0,8}(?:断路|泄压掉电|短路跳闸|电路排线|功率满载|承重龙骨|飞线抢修)[^”"」』\n]{0,6})[”"」』]/gu,
    (full, inner: string) => {
      addMarker(`eng_quoted:${inner}`);
      return '';
    },
  );

  // 再在短句上下文窗口内剥离与剧情/人设锚点共现的工程部隐喻词
  out = out.replace(
    CONTEXTUAL_ENGINEERING_JARGON_RE,
    (fullMatch, offset: number, whole: string) => {
      const start = Math.max(0, offset - 28);
      const end = Math.min(whole.length, offset + fullMatch.length + 28);
      const windowSlice = whole.slice(start, end);
      // 限定在同一句（不跨句号/问号/叹号/换行）判断语境
      const before = whole.slice(start, offset);
      const after = whole.slice(offset + fullMatch.length, end);
      const leftBreak = Math.max(
        before.lastIndexOf('。'),
        before.lastIndexOf('！'),
        before.lastIndexOf('？'),
        before.lastIndexOf('\n'),
      );
      const rightBreakCandidates = [
        after.indexOf('。'),
        after.indexOf('！'),
        after.indexOf('？'),
        after.indexOf('\n'),
      ].filter((idx) => idx >= 0);
      const rightBreak =
        rightBreakCandidates.length > 0 ? Math.min(...rightBreakCandidates) : after.length;
      const sentenceSlice = `${before.slice(leftBreak + 1)}${fullMatch}${after.slice(0, rightBreak)}`;

      if (
        STORY_META_ANCHOR_RE.test(sentenceSlice) ||
        PERSONA_ENGINEERING_ANCHOR_RE.test(windowSlice)
      ) {
        addMarker(`eng_jargon:${fullMatch}`);
        return '';
      }
      return fullMatch;
    },
  );

  return out;
}
