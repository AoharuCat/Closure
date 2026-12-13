import { z } from 'zod';
import { UNIFIED_RETRIEVAL_TOOL_IDS, isLegacyScatteredReadTool } from '@closure/shared-contracts';
import type { SessionMessage, SessionState, ToolDefinition } from '../types';
import {
  getSession,
  isNativeEphemeralSession,
  registerSessionDeleteListener,
} from '../agent/session';
import { persistSession } from '../agent/persistence';
import { defineTool } from './define';
import { toolInputJsonSchema } from './jsonSchema';
import { registry } from './registry';

/**
 * Two-Stage Progressive Tool Disclosure (generous 64 KiB resident MCP schema ceiling).
 *
 * Level 1 (threshold = 0, permanently resident — 29 tools):
 *   - All 6 unified readonly retrieval facades (`recall_story`, `read_chapters`,
 *     `inspect_world`, `inspect_plot`, `inspect_atlas`, `search_craft`)
 *   - `discover_tools` (lightweight domain catalog & on-demand Level-2 schema expander)
 *   - Essential core interaction/writing tools (`ask_author`, `present_result`,
 *     `workbench_request_execution`, `write_chapter`)
 *   - 18 high-frequency research, paired readonly, document, vision, world-table,
 *     schema, draft, skill (+ `skill_resource_list` / `skill_resource_read`), deep-inquiry,
 *     and card-board tools so readonly workflows and ACP parallel `[skill, skill_resource_read]`
 *     batches never stall behind Level-2 indirection.
 *
 * Level 2 (threshold > 0, deferred until discovered via `discover_tools` or pinned):
 *   - All remaining non-retired write, planning, atlas, research, visual, git, and
 *     co-creation tools (including `draw_variants` and `safe_entity_rename`).
 *   - Zero of the 38 retired legacy read tools are ever exposed at either level.
 */

export const RESIDENT_MCP_SCHEMA_BUDGET_BYTES = 65_536; // 64 KiB generous ceiling for full Level-1 readonly tools & parameter guidance

export type ToolDisclosureDomain =
  | 'writing'
  | 'plot_structure'
  | 'world_settings'
  | 'atlas'
  | 'research'
  | 'visual_media'
  | 'cocreation'
  | 'workflow_git';

export const ALWAYS_RESIDENT_FACADE_IDS: readonly string[] = [...UNIFIED_RETRIEVAL_TOOL_IDS];

export const RESIDENT_CORE_INTERACTION_IDS = [
  'discover_tools',
  'ask_author',
  'present_result',
  'workbench_request_execution',
  'write_chapter',
] as const;

export const RESIDENT_HIGH_FREQUENCY_TOOL_IDS = [
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'analyze_image',
  'query_world_tables',
  'card_schema_read',
  'workbench_write_draft',
  'workbench_read_draft',
  'workbench_discover_drafts',
  'skill',
  'skill_resource_list',
  'skill_resource_read',
  'deep_inquiry_start',
  'deep_inquiry_read',
  'card_board_dispatch',
  'card_board_consult',
] as const;

export const RESIDENT_LEVEL1_TOOL_IDS: readonly string[] = [
  ...ALWAYS_RESIDENT_FACADE_IDS,
  ...RESIDENT_CORE_INTERACTION_IDS,
  ...RESIDENT_HIGH_FREQUENCY_TOOL_IDS,
];

const ALWAYS_RESIDENT_SET = new Set<string>(ALWAYS_RESIDENT_FACADE_IDS);
const RESIDENT_LEVEL1_SET = new Set<string>(RESIDENT_LEVEL1_TOOL_IDS);

export const COMPACT_GUIDED_PARAM_KEYS = new Set<string>([
  'mode',
  'query',
  'chapterId',
  'episodeId',
  'entryId',
  'subjectId',
  'domain',
  'toolIds',
  'action',
  'taskId',
  'goal',
  'question',
  'skill',
  'path',
  // Pagination, focus, refresh, site, material & range-read parameters (never strip descriptions)
  'offset',
  'focus',
  'maxChars',
  'refresh',
  'site',
  'materialPath',
  'pageRange',
  'head',
  'tail',
  'offsetChar',
  'limitChar',
]);

export interface ProgressiveDisclosureEntry {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly tier: 'resident' | 'expanded';
  readonly threshold: 0 | 1;
}

export interface ProgressiveDisclosureSurface {
  readonly entries: ProgressiveDisclosureEntry[];
  readonly totalBytes: number;
  readonly residentBytes: number;
  readonly residentCount: number;
  readonly expandedCount: number;
  readonly deferredCount: number;
  readonly budgetBytes: number;
  readonly withinBudget: boolean;
}

export interface DomainToolSummary {
  readonly id: string;
  readonly domain: ToolDisclosureDomain;
  readonly summary: string;
}

/** Concise Level-1 resident descriptions (full docs stay available on demand via discover_tools). */
const RESIDENT_COMPACT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  recall_story:
    'Search story lore, character cards, relationships, mentions, memory, reference materials, and chapter archives.',
  read_chapters:
    'Read chapter lists, summaries, or full chapter prose with optional range slicing.',
  inspect_world:
    'Inspect world state, character cognition, information release plans, writing rules, and world simulation.',
  inspect_plot:
    'Inspect project overview, outlines, episodes, decisions, scene graph, promises, arcs, curves, and feedback.',
  inspect_atlas: 'Inspect spatial maps, locations, scene readbacks, routes, and continuity checks.',
  search_craft:
    'Search 39 craft guides (drama conflict, scene polarity, 3-scenarios, character bone, twists, payoffs, genre playbooks), screenwriting manuals (01..06), writing terms, and canon notes.',
  discover_tools:
    'Browse available tools by domain or keyword and load specific tool definitions on demand.',
  ask_author:
    'Ask the author a structured question (optional candidates or readContextChoices) and wait for their reply.',
  present_result:
    'Declare turn completion in the same message with awaiting_intent_confirmation (boolean); summary is optional.',
  workbench_request_execution:
    'Request explicit execution authorization from the author for a scoped task and tool set.',
  write_chapter:
    'Run the guided chapter writing workflow from planning through drafting, review, and finalization.',
  web_search: 'Search the web across free engines for references, facts, or external sources.',
  wiki_search: 'Search enabled wiki sites and return matching article titles, URLs, and snippets.',
  wiki_read:
    'Read full wiki article content by title or URL with pagination, focus filtering, and cache refresh.',
  web_fetch:
    'Fetch a public http/https webpage and return clean Markdown or plain text with pagination and cache reuse.',
  render_page:
    'Render a dynamic JavaScript webpage to extract text or screenshots when static fetch is insufficient.',
  parse_document:
    'Parse project reference documents (PDF, DOCX, EPUB, TXT, MD) with paging and focus filtering.',
  analyze_image:
    'Analyze an image file or URL and return visual observations or a manual relay package.',
  query_world_tables:
    'Query custom world-system tables and numeric records defined for this project.',
  card_schema_read:
    'Read the custom asset-card category and field schema configured for this project.',
  workbench_write_draft:
    'Save a versioned working draft for this session during discussion or planning.',
  workbench_read_draft: 'Read a saved workbench draft by session, draft ID, and version.',
  workbench_discover_drafts: 'Search and list saved workbench drafts across sessions by keyword.',
  skill: 'Load a bundled or project skill by exact name to get its full instructions.',
  skill_resource_list:
    'List registered reference or asset file paths inside a bundled or project skill directory.',
  skill_resource_read:
    'Read one registered reference or resource file from inside a skill directory.',
  deep_inquiry_start:
    'Start a background multi-perspective deep inquiry and continuity audit for the story.',
  deep_inquiry_read:
    'List all deep inquiry runs in this project when runId is omitted, or read conclusions, evidence, and branch diff for a specific runId.',
  card_board_dispatch:
    'Dispatch independent read-only verification or research subtasks in parallel.',
  card_board_consult:
    'Inspect or follow up on completed parallel card-board verification or research tasks.',
};

/** Returns the concise resident tool description when defined, reducing ACP wire compaction pressure. */
export function getCompactResidentToolDescription(
  toolId: string,
  fallbackDescription: string,
): string {
  return RESIDENT_COMPACT_DESCRIPTIONS[toolId] ?? fallbackDescription;
}

const DOMAIN_DISPLAY_LABELS: Readonly<Record<ToolDisclosureDomain, string>> = {
  atlas: 'Atlas & Spatial Maps',
  cocreation: 'Co-Creation & Variants',
  plot_structure: 'Plot & Structure',
  research: 'Research & Web Sources',
  visual_media: 'Visual & Media',
  workflow_git: 'Workflow, Files & History',
  world_settings: 'World & Settings',
  writing: 'Writing & Chapters',
};

/** Internal bilingual domain keywords for search recall only (never emitted to tool output). */
const DOMAIN_SEARCH_KEYWORDS: Readonly<Record<ToolDisclosureDomain, string>> = {
  atlas: '地图 空间 场景 位置 路径 建筑 atlas map spatial location route',
  cocreation:
    '协创 抽卡 变体 重命名 议会 看板 推演 cocreation variant rename council board inquiry',
  plot_structure:
    '情节 大纲 集纲 伏笔 成长 节奏 情绪 场景 决策 题材 plot outline episode scene promise arc curve decision genre',
  research:
    '研究 考据 网页 百科 文档 搜索 浏览器 缓存池 转正 research web wiki search document browser cache promote',
  visual_media:
    '视觉 图片 配图 插图 封面 立绘 画风 提示词 音频 视频 visual image illustration cover portrait style prompt media video',
  workflow_git:
    '工作流 版本 快照 回退 删除 技能 后台 帮助 workflow git checkpoint restore delete skill background help',
  world_settings:
    '世界 设定 角色卡 关系图 记忆 系统表 过时 world setting card schema relationship memory table stale',
  writing:
    '写作 章节 改稿 文风 同步 审校 批量 过审 writing chapter rewrite style sync review batch audit',
};

const TOOL_DOMAIN_RULES: ReadonlyArray<{ domain: ToolDisclosureDomain; match: RegExp }> = [
  {
    domain: 'cocreation',
    match:
      /^(draw_variants|safe_entity_rename|card_board_|deep_inquiry_|workbench_plan_discussion|dispatch_council_member|consult_plot_council)/,
  },
  { domain: 'atlas', match: /^atlas_/ },
  { domain: 'visual_media', match: /(visual|image|media_|video_fetch|studio_prompt_edit)/ },
  {
    domain: 'research',
    match:
      /^(web_|wiki_|browser_|render_page|parse_document|dispatch_researcher|request_deep_research|research_|promote_research_cache)/,
  },
  {
    domain: 'writing',
    match:
      /^(chapter_|rewrite_passage|sync_chapter_state|review_existing_chapter|run_audit_rescue|configure_writing_style|request_style_input|dispatch_style_analyzer|start_batch|batch_status|end_batch|set_participation_gear|materialize_chapter_summary|record_episode_mentions|degrade_episode_mentions|save_craft_doc|record_author_opinion)/,
  },
  {
    domain: 'plot_structure',
    match:
      /^(outline_|overview_|episode_outlines_|scene_graph_|promise_ledger_|arc_ledger_|record_arc_audit|growth_curve_|pacing_curve_|emotion_curve_|story_decisions_|genre_contract_|creative_brief_|creative_preferences_|review_episode_batch|dispatch_story_planner|dispatch_episode_planner|feedback_ledger_|screenwriting_blueprint_commit)/,
  },
  {
    domain: 'world_settings',
    match:
      /^(asset_cards_|setting_md_|card_schema_|relationship_graph_|world_table_|write_world_events|amend_world_state|request_world_amendment|info_release_map_|story_sync_apply|memory_update|list_stale_fields|dismiss_stale_fields|author_profile_update|query_world_tables|card_schema_read)/,
  },
  {
    domain: 'workflow_git',
    match:
      /^(git_|propose_|delete_impact_preview|write_file|skill|end_methodology|spawn_agent|bg_task|workbench_|query_app_help)/,
  },
];

export function classifyDisclosureDomain(toolId: string): ToolDisclosureDomain {
  for (const rule of TOOL_DOMAIN_RULES) {
    if (rule.match.test(toolId)) return rule.domain;
  }
  return 'workflow_git';
}

export function getToolDisclosureThreshold(toolId: string): 0 | 1 {
  if (ALWAYS_RESIDENT_SET.has(toolId) || RESIDENT_LEVEL1_SET.has(toolId)) {
    return 0;
  }
  return 1;
}

const COMPACT_GUIDED_PARAM_FALLBACKS: Readonly<Record<string, string>> = {
  mode: 'Operation mode',
  query: 'Search query or keywords',
  chapterId: 'Target chapter ID',
  episodeId: 'Target episode ID',
  entryId: 'Target entity or card ID',
  subjectId: 'Target subject ID',
  domain: 'Filter domain',
  toolIds: 'Tool IDs to load',
  action: 'Action to perform',
  taskId: 'Current task ID',
  goal: 'Task goal summary',
  question: 'Question for the author',
  skill: 'Exact skill name',
  path: 'Skill-relative resource file path',
  url: 'Public http/https URL',
  name: 'Exact skill name',
  boardTitle: 'Parallel board title',
  tasks: 'Subtasks to run in parallel',
  draftId: 'Target draft ID',
  version: 'Draft version number',
  title: 'Exact article or target title',
  filePath: 'Project-relative document path',
  imagePath: 'Project-relative image path',
  imageUrl: 'Public http/https image URL',
  prompt: 'Specific analysis instruction',
  inquiryId: 'Deep inquiry run ID',
  boardId: 'Card board run ID',
  cardId: 'Target card ID',
  tableId: 'Target custom world table ID',
  offset: 'Character offset for paginated continuation',
  focus: 'Optional topic or keyword to filter and focus extracted content',
  maxChars: 'Maximum characters to return per page',
  refresh: 'Set true to bypass project research cache and fetch fresh content',
  site: 'Wiki site ID or domain (e.g. moegirl-cn, bwiki:game)',
  materialPath: 'Project-relative reference material path (supports derived Markdown)',
  pageRange: 'Optional page range for document parsing (e.g. 1-10)',
  head: 'Read only the first N characters',
  tail: 'Read only the last N characters',
  offsetChar: 'Starting character offset for range reading',
  limitChar: 'Maximum characters to return from offsetChar',
};

function compactShortDescription(
  desc: unknown,
  maxChars = 140,
  paramKey?: string,
): string | undefined {
  if (typeof desc !== 'string') {
    return paramKey ? COMPACT_GUIDED_PARAM_FALLBACKS[paramKey] : undefined;
  }
  const clean = desc.replace(/\s+/g, ' ').trim();
  if (!clean) {
    return paramKey ? COMPACT_GUIDED_PARAM_FALLBACKS[paramKey] : undefined;
  }
  if (/[\u4e00-\u9fff]/.test(clean)) {
    return paramKey ? COMPACT_GUIDED_PARAM_FALLBACKS[paramKey] : undefined;
  }
  const head =
    clean
      .split(/(?:\.\s+|[。；;\n])/)[0]
      ?.replace(/\.$/, '')
      .trim() || clean;
  return head.length > maxChars ? `${head.slice(0, maxChars - 1)}…` : head;
}

function compactUnionBranch(branch: unknown): Record<string, unknown> {
  if (!branch || typeof branch !== 'object' || Array.isArray(branch)) {
    return { type: 'string' };
  }
  const b = branch as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof b.type === 'string' || Array.isArray(b.type)) {
    out.type = b.type;
  }
  if (b.const !== undefined) out.const = b.const;
  if (Array.isArray(b.enum) && b.enum.length <= 20) out.enum = b.enum;
  if (b.type === 'array' && b.items && typeof b.items === 'object' && !Array.isArray(b.items)) {
    out.items = compactUnionBranch(b.items);
  }
  return Object.keys(out).length > 0 ? out : { type: 'object' };
}

/**
 * Compact a Draft-7 JSON Schema for Level-1 resident MCP delivery while strictly honoring:
 * 1. Preserves top-level `type: 'object'` and ALL top-level routing/mode properties + enums + defaults;
 * 2. Preserves `anyOf` / `oneOf` unions and multi-type arrays (e.g. `['string', 'null']`) without
 *    corrupting nullable or union shapes into `{ type: 'object' }`;
 * 3. Preserves concise guidance descriptions on required and core routing parameters;
 * 4. NEVER emits `additionalProperties: false` when any nested schema is compacted;
 * 5. NEVER collapses a non-empty `properties` object to empty `{}`.
 */
export function compactResidentJsonSchema(
  rawSchema: Record<string, unknown>,
): Record<string, unknown> {
  const props = rawSchema.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    return { type: 'object', properties: {} };
  }

  const requiredSet = new Set<string>(
    Array.isArray(rawSchema.required)
      ? (rawSchema.required as unknown[]).filter((r): r is string => typeof r === 'string')
      : [],
  );

  const compactProps: Record<string, unknown> = {};
  for (const [key, rawProp] of Object.entries(props as Record<string, unknown>)) {
    if (!rawProp || typeof rawProp !== 'object' || Array.isArray(rawProp)) continue;
    const p = rawProp as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    if (typeof p.type === 'string' || Array.isArray(p.type)) {
      next.type = p.type;
    } else if (Array.isArray(p.anyOf)) {
      next.anyOf = (p.anyOf as unknown[]).slice(0, 6).map(compactUnionBranch);
    } else if (Array.isArray(p.oneOf)) {
      next.oneOf = (p.oneOf as unknown[]).slice(0, 6).map(compactUnionBranch);
    }

    if (p.const !== undefined) next.const = p.const;
    if (Array.isArray(p.enum) && p.enum.length <= 20) {
      next.enum = p.enum;
    }
    if (
      p.default !== undefined &&
      (typeof p.default === 'string' ||
        typeof p.default === 'number' ||
        typeof p.default === 'boolean')
    ) {
      next.default = p.default;
    }
    const isArrayType =
      next.type === 'array' || (Array.isArray(next.type) && next.type.includes('array'));
    if (isArrayType && p.items && typeof p.items === 'object' && !Array.isArray(p.items)) {
      next.items = compactUnionBranch(p.items);
    }
    if (requiredSet.has(key) || COMPACT_GUIDED_PARAM_KEYS.has(key)) {
      const shortDesc = compactShortDescription(p.description, 140, key);
      if (shortDesc) next.description = shortDesc;
    }
    compactProps[key] = Object.keys(next).length > 0 ? next : { type: 'string' };
  }

  const required = [...requiredSet].filter((r) => r in compactProps);

  return {
    type: 'object',
    properties: compactProps,
    ...(required.length > 0 ? { required } : {}),
  };
}

export function measureMcpToolSchemaBytes(
  entries: ReadonlyArray<{ name: string; description: string; inputSchema: unknown }>,
): number {
  return Buffer.byteLength(JSON.stringify(entries), 'utf8');
}

function summarizeOneLine(description: string): string {
  const clean = description.replace(/\s+/g, ' ').trim();
  const firstSentence =
    clean
      .split(/(?:\.\s+|[。\n])/)[0]
      ?.replace(/\.$/, '')
      .trim() || clean;
  return firstSentence.length > 90 ? `${firstSentence.slice(0, 89)}…` : firstSentence;
}

// ── Per-session Level-2 on-demand expansion state (LRU cache + SessionState persistence) ───────

const MAX_DISCLOSURE_SESSIONS = 64;
const expandedToolsBySession = new Map<string, Set<string>>();
let disclosureDeleteCleanupRegistered = false;

function ensureDisclosureDeleteCleanupRegistered(): void {
  if (disclosureDeleteCleanupRegistered) return;
  disclosureDeleteCleanupRegistered = true;
  registerSessionDeleteListener((sessionId) => {
    expandedToolsBySession.delete(sessionId.trim() || '__default__');
  });
}

function touchExpandedToolsCache(key: string, set: Set<string>): void {
  if (expandedToolsBySession.has(key)) {
    expandedToolsBySession.delete(key);
  } else if (expandedToolsBySession.size >= MAX_DISCLOSURE_SESSIONS) {
    const oldest = expandedToolsBySession.keys().next().value;
    if (oldest !== undefined) expandedToolsBySession.delete(oldest);
  }
  expandedToolsBySession.set(key, set);
}

function hydrateSessionSetFromMemoryOrState(sessionId: string): Set<string> | undefined {
  const key = sessionId.trim() || '__default__';
  const cached = expandedToolsBySession.get(key);
  if (cached) {
    touchExpandedToolsCache(key, cached);
    return cached;
  }
  const session = sessionId.trim() ? getSession(sessionId.trim()) : undefined;
  const persisted = session?.expandedDisclosureTools;
  if (!persisted || persisted.length === 0) return undefined;
  const restored = new Set<string>();
  for (const id of persisted) {
    const clean = id.trim();
    if (!clean || isLegacyScatteredReadTool(clean)) continue;
    if (!registry.getPublic(clean)) continue;
    restored.add(clean);
  }
  if (restored.size === 0) return undefined;
  ensureDisclosureDeleteCleanupRegistered();
  touchExpandedToolsCache(key, restored);
  return restored;
}

function syncExpandedToolsToSessionState(sessionId: string, set: ReadonlySet<string>): void {
  const trimmedId = sessionId.trim();
  if (!trimmedId) return;
  const session = getSession(trimmedId);
  if (!session) return;
  const nextList = [...set];
  const prevList = session.expandedDisclosureTools ?? [];
  if (
    prevList.length === nextList.length &&
    prevList.every((id, index) => id === nextList[index])
  ) {
    return;
  }
  session.expandedDisclosureTools = nextList.length > 0 ? nextList : undefined;
  if (!isNativeEphemeralSession(session)) {
    try {
      persistSession(session);
    } catch {
      // Synthetic/unbacked session in unit tests may not have a writable projectPath.
    }
  }
}

export function expandDeferredToolsForSession(
  sessionId: string,
  toolIds: readonly string[],
): string[] {
  ensureDisclosureDeleteCleanupRegistered();
  const key = sessionId.trim() || '__default__';
  const set = hydrateSessionSetFromMemoryOrState(sessionId) ?? new Set<string>();
  const added: string[] = [];
  for (const id of toolIds) {
    const clean = id.trim();
    if (!clean || isLegacyScatteredReadTool(clean)) continue;
    if (!registry.getPublic(clean)) continue;
    if (!set.has(clean)) {
      set.add(clean);
      added.push(clean);
    }
  }
  touchExpandedToolsCache(key, set);
  if (added.length > 0 || set.size > 0) {
    syncExpandedToolsToSessionState(sessionId, set);
  }
  return added;
}

export function getExpandedToolsForSession(sessionId: string): readonly string[] {
  const set = hydrateSessionSetFromMemoryOrState(sessionId);
  return set ? [...set] : [];
}

/**
 * Scan committed session history for previously discovered or invoked Level-2 tools so legacy
 * sessions (or sessions restored after compaction/restart without persisted metadata) never hit
 * `tool-not-found` when re-invoking previously expanded tools.
 */
export function extractHistoricalExpandedToolIds(messages: readonly SessionMessage[]): string[] {
  const found = new Set<string>();
  const recordIfDeferredPublic = (rawId: unknown) => {
    if (typeof rawId !== 'string') return;
    const clean = rawId.trim();
    if (!clean || isLegacyScatteredReadTool(clean)) return;
    if (!registry.getPublic(clean)) return;
    if (getToolDisclosureThreshold(clean) > 0) found.add(clean);
  };
  for (const msg of messages) {
    if (Array.isArray(msg.toolCalls)) {
      for (const call of msg.toolCalls) {
        recordIfDeferredPublic(call?.name);
      }
    }
    if (Array.isArray(msg.toolResults)) {
      for (const tr of msg.toolResults) {
        recordIfDeferredPublic(tr?.toolName);
        if (tr?.toolName === 'discover_tools') {
          const metaIds = (tr.metadata as { expandedToolIds?: unknown } | undefined)
            ?.expandedToolIds;
          if (Array.isArray(metaIds)) {
            for (const id of metaIds) recordIfDeferredPublic(id);
          }
          if (typeof tr.output === 'string' && tr.output.includes('## Loaded Tools')) {
            const loadedHeadingRe = /^###\s+([a-zA-Z0-9_-]+)\s+\(/gm;
            let match: RegExpExecArray | null;
            while ((match = loadedHeadingRe.exec(tr.output)) !== null) {
              recordIfDeferredPublic(match[1]);
            }
          }
        }
      }
    }
  }
  return [...found];
}

/**
 * Cold-recovery rehydration for progressive disclosure: restores persisted
 * `session.expandedDisclosureTools`, back-scans historical `discover_tools` / L2 tool calls,
 * and merges any active `WorkbenchAuthority.grant.scope.toolIds` before persisting back.
 */
export function rehydrateExpandedToolsFromSession(
  session: SessionState,
  extraToolIds?: readonly string[],
): string[] {
  const candidates = new Set<string>();
  for (const id of session.expandedDisclosureTools ?? []) candidates.add(id);
  for (const id of extractHistoricalExpandedToolIds(session.messages)) candidates.add(id);
  for (const id of extraToolIds ?? []) candidates.add(id);
  if (candidates.size === 0) return [];
  return expandDeferredToolsForSession(session.id, [...candidates]);
}

export function clearExpandedToolsForSession(sessionId?: string): void {
  if (!sessionId) {
    expandedToolsBySession.clear();
    return;
  }
  expandedToolsBySession.delete(sessionId.trim() || '__default__');
}

/**
 * Filter a tool list to the active Level-1 resident tools plus any Level-2 tools
 * expanded for `sessionId` (or pinned via `extraAllowedIds`), never exposing retired legacy reads.
 */
export function resolveProgressiveSessionToolDefinitions(
  tools: readonly ToolDefinition[],
  options?: {
    readonly sessionId?: string;
    readonly expandedToolIds?: readonly string[];
    readonly pinnedToolIds?: readonly string[];
  },
): ToolDefinition[] {
  const sessionExpanded = options?.sessionId ? getExpandedToolsForSession(options.sessionId) : [];
  const visibleExtra = new Set<string>([
    ...sessionExpanded,
    ...(options?.expandedToolIds ?? []),
    ...(options?.pinnedToolIds ?? []),
  ]);
  return tools.filter((tool) => {
    if (isLegacyScatteredReadTool(tool.id)) return false;
    return getToolDisclosureThreshold(tool.id) === 0 || visibleExtra.has(tool.id);
  });
}

/**
 * Build the Level-1 resident (plus any Level-2 expanded) MCP tool surface.
 *
 * Guarantees:
 * - Zero of the 38 retired legacy scattered read tools ever enter the surface;
 * - All 6 unified readonly retrieval facades are ALWAYS present at `threshold = 0`;
 * - `withinBudget` measures `residentBytes < RESIDENT_MCP_SCHEMA_BUDGET_BYTES` (64 KiB) even after Level-2 expansion.
 */
export function buildProgressiveMcpToolSurface(
  tools: readonly ToolDefinition[],
  options?: {
    readonly sessionId?: string;
    readonly expandedToolIds?: readonly string[];
    readonly includeAllExpandedFullSchema?: boolean;
  },
): ProgressiveDisclosureSurface {
  const sessionExpanded = options?.sessionId ? getExpandedToolsForSession(options.sessionId) : [];
  const expandedSet = new Set<string>([...sessionExpanded, ...(options?.expandedToolIds ?? [])]);

  const entries: ProgressiveDisclosureEntry[] = [];
  const residentOnlyEntries: ProgressiveDisclosureEntry[] = [];
  let residentCount = 0;
  let expandedCount = 0;
  let deferredCount = 0;

  for (const tool of tools) {
    if (isLegacyScatteredReadTool(tool.id)) continue;

    const threshold = getToolDisclosureThreshold(tool.id);
    if (threshold === 0) {
      const fullSchema = toolInputJsonSchema(tool.parameters);
      const compactEntry: ProgressiveDisclosureEntry = {
        name: tool.id,
        description: RESIDENT_COMPACT_DESCRIPTIONS[tool.id] ?? summarizeOneLine(tool.description),
        inputSchema: compactResidentJsonSchema(fullSchema),
        tier: 'resident',
        threshold: 0,
      };
      residentOnlyEntries.push(compactEntry);
      const isExpandedFull =
        options?.includeAllExpandedFullSchema === true || expandedSet.has(tool.id);
      entries.push(
        isExpandedFull
          ? {
              name: tool.id,
              description: tool.description,
              inputSchema: fullSchema,
              tier: 'resident',
              threshold: 0,
            }
          : compactEntry,
      );
      residentCount += 1;
      continue;
    }

    if (expandedSet.has(tool.id)) {
      entries.push({
        name: tool.id,
        description: tool.description,
        inputSchema: toolInputJsonSchema(tool.parameters),
        tier: 'expanded',
        threshold: 1,
      });
      expandedCount += 1;
    } else {
      deferredCount += 1;
    }
  }

  const totalBytes = measureMcpToolSchemaBytes(entries);
  const residentBytes = measureMcpToolSchemaBytes(residentOnlyEntries);
  return {
    entries,
    totalBytes,
    residentBytes,
    residentCount,
    expandedCount,
    deferredCount,
    budgetBytes: RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
    withinBudget: residentBytes < RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  };
}

/** Level-2 visual/media tool family auto-expanded on visual user intent. */
export const VISUAL_MEDIA_AUTO_EXPAND_TOOL_IDS = [
  'studio_prompt_edit',
  'assess_visual_opportunities',
  'propose_visual_generation',
  'analyze_image',
] as const;

/** Unified Closure web/wiki/research tool family auto-expanded on research user intent. */
export const WEB_RESEARCH_AUTO_EXPAND_TOOL_IDS = [
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'promote_research_cache',
  'dispatch_researcher',
  'request_deep_research',
] as const;

/** Level-2 deep-inquiry & card-board follow-up & live command tools auto-expanded when inspecting, steering, deciding, or applying runs. */
export const DEEP_INQUIRY_FOLLOWUP_AUTO_EXPAND_TOOL_IDS = [
  'deep_inquiry_read',
  'deep_inquiry_apply',
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
  'deep_inquiry_steer',
  'deep_inquiry_plan_change',
  'deep_inquiry_decide',
  'deep_inquiry_control',
  'card_board_consult',
] as const;

/** World-table & card-schema readonly tools auto-expanded on table/schema user intent. */
export const WORLD_TABLES_SCHEMA_AUTO_EXPAND_TOOL_IDS = [
  'query_world_tables',
  'card_schema_read',
] as const;

/** Screenwriting blueprint atomic commit tool auto-expanded on drama/cast/outline/scene planning intent (stays L2). */
export const SCREENWRITING_BLUEPRINT_AUTO_EXPAND_TOOL_IDS = [
  'screenwriting_blueprint_commit',
] as const;

const VISUAL_MEDIA_INTENT_RE =
  /(?:提示词|画风|配图|插图|插画|封面|立绘|生图|出图|改图|看图|识图|审图|分镜|画布|草稿标签|\b(?:prompt|studio|visual|image|illustration|cover|portrait)\b)/iu;

const WEB_RESEARCH_INTENT_RE =
  /(?:上网|联网|搜一下|搜索|查一下|查资料|查证|考据|维基|百科|萌娘|原典|摸排|设定集|解析文档|读文档|考据缓存|缓存转正|转正材料|https?:\/\/|\b(?:wiki|wikipedia|fandom|miraheze|moegirl|bwiki|web\s*search|search\s+the\s+web|look\s*up|fact[- ]?check|fetch\s+url|web\s*fetch|render\s*page|parse\s*document|promote\s*research\s*cache|deep\s*research|pdf|docx|epub)\b)/iu;

const DEEP_INQUIRY_FOLLOWUP_INTENT_RE =
  /(?:深度推演|深挖报告|推演报告|推演结果|应用推演|落地推演|推演方案|摸排报告|活体缺口树|缺口树|纠偏推演|拍板裁决|权威裁决|暂停推演|恢复推演|收束推演|调整深度|调高上限|增删卡片|剪枝分支|专家咨询|看板追问|子卡追问|追问子卡|查看子卡|合并分支|分支合并|合入主线|丢弃分支|放弃分支|影子分支|分支冲突|\b(?:deep[-_\s]?inquiry|card[-_\s]?board|living[-_\s]?gap[-_\s]?tree|canonical[-_\s]?ruling|merge[-_\s]?branch|discard[-_\s]?branch)\b)/iu;

const WORLD_TABLES_SCHEMA_INTENT_RE =
  /(?:世界表|系统表|数值表|自定义表|卡片字段|设定卡结构|自定义分类|字段\s*schema|\b(?:world[-_\s]?tables?|card[-_\s]?schema)\b)/iu;

const SCREENWRITING_BLUEPRINT_INTENT_RE =
  /(?:戏剧|角色班底|人物骨相|反派动机|大纲|卷纲|分场|场结构|箱书|同题三景|单场极性|编剧蓝图|创作观|冲突引擎|\b(?:screenwriting[-_\s]?blueprint|dramaturgy|box[-_\s]?script|scene[-_\s]?polarity)\b)/iu;

/**
 * Rich bilingual search aliases so Chinese/English `discover_tools(query=...)`
 * queries reliably recall tools even when descriptions are concise.
 */
export const TOOL_DISCOVERY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  studio_prompt_edit:
    '提示词 画风 草稿 标签页 负向 角色槽位 步数 尺寸 生图工作台 改图 改提示词 协作 prompt studio tag draft style negative seed steps',
  assess_visual_opportunities:
    '配图 插图 插画 封面 立绘 视觉机会 分镜 评估 章节配图 visual opportunity illustration cover portrait scene',
  propose_visual_generation:
    '生图 出图 绘图 插画 配图 封面 立绘 提议 方案 visual generate image proposal draft',
  analyze_image: '看图 识图 图片分析 刚生成的图 参考图 审图 视觉解析 image vision analyze inspect',
  web_search: '上网 联网 搜索 搜一下 查资料 网页搜索 考据 查证 search web internet lookup',
  wiki_search:
    '维基 百科 萌娘 词条 设定集 原典 查wiki wiki wikipedia fandom moegirl bwiki miraheze',
  wiki_read:
    '维基正文 读词条 百科全文 原典 萌娘 翻页 续读 wiki read article page content offset focus refresh',
  web_fetch:
    '抓取网页 读取链接 打开网址 网页正文 fetch url webpage link http https offset focus refresh',
  render_page:
    '渲染网页 动态网页 截图 展开折叠 JS页面 浏览器渲染 render page browser screenshot dynamic spa offset focus',
  parse_document:
    '解析文档 读PDF 读DOCX 读EPUB 读文件 参考文档 本地资料 附件 分页 parse document pdf docx epub txt markdown file pageRange offset focus',
  promote_research_cache:
    '考据缓存 转正 存入材料库 缓存池 永久保存 考据沉淀 一键转正 promote research cache save material archive',
  query_world_tables:
    '世界表 系统表 数值表 查询表 自定义表 属性表 经济表 境界表 world table custom table numeric query',
  card_schema_read:
    '设定卡结构 卡片字段 自定义分类 字段schema 卡片模板 card schema custom fields categories template',
  dispatch_researcher:
    '深度研究 研究员 考据 多源查证 调查报告 researcher deep research investigate',
  request_deep_research: '链内深度研究 静默考据 写前查证 chain deep research verify',
  deep_inquiry_read:
    '深度推演报告 推演结果 矛盾分析 方案报告 摸排报告 deep inquiry read report conclusions',
  deep_inquiry_apply: '应用推演 落地推演 批量落盘 推演方案 deep inquiry apply',
  deep_inquiry_merge:
    '合并推演分支 分支合并 合入主线 解决冲突 影子分支 覆盖锁定字段 deep inquiry merge branch shadow workspace conflict resolution',
  deep_inquiry_discard_branch:
    '丢弃推演分支 放弃分支 清理影子分支 取消分支工作区 deep inquiry discard branch shadow workspace',
  deep_inquiry_steer:
    '推演纠偏 实时引导 注入约束 纠正姐妹卡 方向修正 deep inquiry steer tell constraint',
  deep_inquiry_plan_change:
    '改推演计划 加卡 改派 取消卡片 剪枝分支 专家咨询 升格节点 deep inquiry plan change add_card prune_branch consult promote',
  deep_inquiry_decide:
    '推演拍板 作者裁决 权威裁决 同意 否决 重构 延后 重开 deep inquiry decide canonical ruling approve reject reframe defer reopen',
  deep_inquiry_control:
    '控制推演 调整上限 暂停 恢复 预算 取消 提前收束 活体缺口树快照 deep inquiry control limits pause resume budget cancel force-finalize living_tree_snapshot',
  card_board_consult: '看板追问 子卡追问 追问子卡 侧挂追问 card board consult followup',
  safe_entity_rename: '改名 换名 重名 撞名 实体重命名 角色改名 批量改名 rename entity collision',
  asset_cards_update:
    '起名 命名 人物命名 考据档案 命名档案 设定卡 角色卡 更新卡片 character naming profile etymology asset card update',
  screenwriting_blueprint_commit:
    '编剧蓝图 原子提交 共识落盘 箱书 场次蓝图 极性 人物骨相 表达光源 认知标尺 创作观 screenwriting blueprint commit box script polarity dramatic bone',
  record_author_opinion:
    '作者意见 写作偏好 文风规则 红线 记忆沉淀 撤回偏好 升格偏好 手艺 craft writing_rules hindsight author opinion preference directive prose style',
});

/** Deterministic turn-entry auto-expansion for Level-2 tools (filtered by toolPolicy). */
export function inferAutoExpandedDisclosureTools(input: {
  readonly userText?: string;
  readonly hasLiveStudioDraft?: boolean;
}): string[] {
  const expanded = new Set<string>();
  const text = input.userText?.trim() ?? '';
  if (text.length > 0) {
    if (VISUAL_MEDIA_INTENT_RE.test(text)) {
      for (const id of VISUAL_MEDIA_AUTO_EXPAND_TOOL_IDS) expanded.add(id);
    }
    if (WEB_RESEARCH_INTENT_RE.test(text)) {
      for (const id of WEB_RESEARCH_AUTO_EXPAND_TOOL_IDS) expanded.add(id);
    }
    if (DEEP_INQUIRY_FOLLOWUP_INTENT_RE.test(text)) {
      for (const id of DEEP_INQUIRY_FOLLOWUP_AUTO_EXPAND_TOOL_IDS) expanded.add(id);
    }
    if (WORLD_TABLES_SCHEMA_INTENT_RE.test(text)) {
      for (const id of WORLD_TABLES_SCHEMA_AUTO_EXPAND_TOOL_IDS) expanded.add(id);
    }
    if (SCREENWRITING_BLUEPRINT_INTENT_RE.test(text)) {
      for (const id of SCREENWRITING_BLUEPRINT_AUTO_EXPAND_TOOL_IDS) expanded.add(id);
    }
  }
  if (input.hasLiveStudioDraft) {
    expanded.add('studio_prompt_edit');
  }
  return Array.from(expanded);
}

export function listDeferredDomainCatalog(
  tools: readonly ToolDefinition[],
  filter?: { readonly domain?: ToolDisclosureDomain | 'all'; readonly query?: string },
): DomainToolSummary[] {
  const needle = filter?.query?.trim().toLowerCase() ?? '';
  const targetDomain = filter?.domain && filter.domain !== 'all' ? filter.domain : undefined;
  const results: DomainToolSummary[] = [];

  for (const tool of tools) {
    if (isLegacyScatteredReadTool(tool.id)) continue;
    const domain = classifyDisclosureDomain(tool.id);
    if (targetDomain && domain !== targetDomain) continue;
    const summary = summarizeOneLine(tool.description);
    if (needle) {
      const aliases = (TOOL_DISCOVERY_ALIASES[tool.id] ?? '').toLowerCase();
      const domainKeywords = (DOMAIN_SEARCH_KEYWORDS[domain] ?? '').toLowerCase();
      const matched =
        tool.id.toLowerCase().includes(needle) ||
        tool.description.toLowerCase().includes(needle) ||
        summary.toLowerCase().includes(needle) ||
        aliases.includes(needle) ||
        domainKeywords.includes(needle);
      if (!matched) continue;
    }
    results.push({ id: tool.id, domain, summary });
  }
  return results.sort((a, b) => a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id));
}

export const discoverToolsInputSchema = z.object({
  domain: z
    .enum([
      'all',
      'writing',
      'plot_structure',
      'world_settings',
      'atlas',
      'research',
      'visual_media',
      'cocreation',
      'workflow_git',
    ])
    .optional()
    .default('all')
    .describe('Filter available tools by functional domain'),
  query: z.string().optional().describe('Search available tools by name or purpose keyword'),
  toolIds: z
    .array(z.string().min(1))
    .max(20)
    .optional()
    .describe('Tool IDs to load full definitions for'),
  includeSchema: z
    .boolean()
    .optional()
    .describe(
      'Include full parameter definitions for loaded tools (defaults to true when toolIds is provided)',
    ),
});

export type DiscoverToolsInput = z.infer<typeof discoverToolsInputSchema>;

export const discoverToolsTool = defineTool<DiscoverToolsInput>({
  id: 'discover_tools',
  description:
    'Browse available tools by domain (writing, plot_structure, world_settings, atlas, research, visual_media, cocreation, workflow_git) or keyword, and load full definitions for specific toolIds on demand.',
  parameters: discoverToolsInputSchema,
  async execute(params, ctx) {
    const publicTools = registry.all();
    const requestedIds = (params.toolIds ?? []).map((id) => id.trim()).filter(Boolean);
    const rejectedLegacyIds = requestedIds.filter((id) => isLegacyScatteredReadTool(id));
    const validIds = requestedIds.filter(
      (id) => !isLegacyScatteredReadTool(id) && Boolean(registry.getPublic(id)),
    );
    const unknownIds = requestedIds.filter(
      (id) => !isLegacyScatteredReadTool(id) && !registry.getPublic(id),
    );

    const includeSchema = params.includeSchema ?? validIds.length > 0;
    const expandedSchemas: Array<{
      id: string;
      domain: ToolDisclosureDomain;
      description: string;
      inputSchema: Record<string, unknown>;
    }> = [];

    if (validIds.length > 0) {
      expandDeferredToolsForSession(ctx.sessionId, validIds);
      for (const id of validIds) {
        const tool = registry.getPublic(id)!;
        expandedSchemas.push({
          id: tool.id,
          domain: classifyDisclosureDomain(tool.id),
          description: tool.description,
          inputSchema: toolInputJsonSchema(tool.parameters),
        });
      }
    }

    const effectiveDomain = params.domain ?? 'all';
    const catalog =
      validIds.length > 0 && !params.query && (!params.domain || params.domain === 'all')
        ? []
        : listDeferredDomainCatalog(publicTools, { domain: effectiveDomain, query: params.query });

    const lines: string[] = [];
    if (catalog.length > 0) {
      lines.push(`## Available Tools (${catalog.length})`);
      let lastDomain = '';
      for (const item of catalog) {
        if (item.domain !== lastDomain) {
          lines.push('', `### ${DOMAIN_DISPLAY_LABELS[item.domain]} (${item.domain})`);
          lastDomain = item.domain;
        }
        lines.push(`- \`${item.id}\`: ${item.summary}`);
      }
    }

    if (expandedSchemas.length > 0) {
      lines.push('', `## Loaded Tools (${expandedSchemas.length})`);
      for (const entry of expandedSchemas) {
        lines.push(
          '',
          `### ${entry.id} (${entry.domain})`,
          entry.description,
          ...(includeSchema ? ['```json', JSON.stringify(entry.inputSchema), '```'] : []),
        );
      }
    }

    if (rejectedLegacyIds.length > 0) {
      lines.push(
        '',
        `> Unavailable tools: ${rejectedLegacyIds.join(', ')}. Use the 6 unified read tools instead: recall_story, read_chapters, inspect_world, inspect_plot, inspect_atlas, search_craft.`,
      );
    }
    if (unknownIds.length > 0) {
      lines.push('', `> Unknown tool IDs: ${unknownIds.join(', ')}.`);
    }

    if (lines.length === 0) {
      lines.push('No matching tools found. Pass domain="all" to browse all available tools.');
    }

    const cleanQuery = params.query?.trim() ?? '';
    const title = `discover_tools(${validIds.length > 0 ? validIds.join(', ') : (params.domain ?? 'all')})`;

    return {
      title,
      output: lines.join('\n').trim(),
      metadata: {
        ok: true,
        domain: params.domain ?? 'all',
        query: cleanQuery,
        catalogCount: catalog.length,
        catalogItems: catalog.map((item) => ({
          id: item.id,
          domain: item.domain,
          summary: item.summary,
        })),
        expandedToolIds: validIds,
        rejectedLegacyIds,
        unknownIds,
        ...(includeSchema ? { expandedSchemas } : {}),
      },
    };
  },
});
