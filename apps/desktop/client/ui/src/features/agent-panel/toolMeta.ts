/**
 * Human-facing presentation for agent tool calls. Maps the raw tool id (what the
 * runtime emits) to a Material Symbols icon + an i18n key, and derives a short
 * one-line summary of *what* the call did from the tool-result metadata so a
 * collapsed card is legible without expanding it.
 *
 * Pure presentation — no store access, no side effects. Unknown tool ids fall
 * back to the raw id + a generic icon, so a new backend tool never renders blank.
 */

import { SHARED_ERROR_RULES, matchWorkbenchFallback } from '../../shared/utils/agentErrorDisplay';
import { extractDiscoverToolsData, isKnownToolDomain } from './discoverToolsParser';

export type ToolPresentation = { icon: string; i18nKey: string };

const TOOL_META: Record<string, ToolPresentation> = {
  read_file: { icon: 'description', i18nKey: 'agent.tool.read_file' },
  write_file: { icon: 'edit_document', i18nKey: 'agent.tool.write_file' },
  list_files: { icon: 'folder_open', i18nKey: 'agent.tool.list_files' },
  search: { icon: 'search', i18nKey: 'agent.tool.search' },
  chapter_list: { icon: 'menu_book', i18nKey: 'agent.tool.chapter_list' },
  chapter_read: { icon: 'auto_stories', i18nKey: 'agent.tool.chapter_read' },
  chapter_write: { icon: 'edit_note', i18nKey: 'agent.tool.chapter_write' },
  write_chapter: { icon: 'edit_note', i18nKey: 'agent.tool.write_chapter' },
  rewrite_passage: { icon: 'format_quote', i18nKey: 'agent.tool.rewrite_passage' },
  // Batch leader tools
  start_batch: { icon: 'stacks', i18nKey: 'agent.tool.start_batch' },
  batch_status: { icon: 'monitoring', i18nKey: 'agent.tool.batch_status' },
  end_batch: { icon: 'flag', i18nKey: 'agent.tool.end_batch' },
  set_participation_gear: { icon: 'tune', i18nKey: 'agent.tool.set_participation_gear' },
  outline_read: { icon: 'account_tree', i18nKey: 'agent.tool.outline_read' },
  outline_update: { icon: 'account_tree', i18nKey: 'agent.tool.outline_update' },
  scene_graph_read: { icon: 'hub', i18nKey: 'agent.tool.scene_graph_read' },
  scene_graph_update: { icon: 'hub', i18nKey: 'agent.tool.scene_graph_update' },
  setting_md_update: { icon: 'edit_note', i18nKey: 'agent.tool.setting_md_update' },
  asset_cards_update: { icon: 'style', i18nKey: 'agent.tool.asset_cards_update' },
  creative_brief_update: { icon: 'edit_note', i18nKey: 'agent.tool.creative_brief_update' },
  creative_preferences_update: { icon: 'tune', i18nKey: 'agent.tool.creative_preferences_update' },
  author_profile_update: { icon: 'history_edu', i18nKey: 'agent.tool.author_profile_update' },
  overview_update: { icon: 'dashboard', i18nKey: 'agent.tool.overview_update' },
  memory_query: { icon: 'psychology', i18nKey: 'agent.tool.memory_query' },
  memory_update: { icon: 'psychology', i18nKey: 'agent.tool.memory_update' },
  generate_image: { icon: 'image', i18nKey: 'agent.tool.generate_image' },
  edit_image: { icon: 'auto_fix_high', i18nKey: 'agent.tool.edit_image' },
  project_meta: { icon: 'info', i18nKey: 'agent.tool.project_meta' },
  git_status: { icon: 'commit', i18nKey: 'agent.tool.git_status' },
  git_commit: { icon: 'commit', i18nKey: 'agent.tool.git_commit' },
  git_log: { icon: 'history', i18nKey: 'agent.tool.git_log' },
  git_diff: { icon: 'difference', i18nKey: 'agent.tool.git_diff' },
  skill: { icon: 'extension', i18nKey: 'agent.tool.skill' },
  spawn_agent: { icon: 'smart_toy', i18nKey: 'agent.tool.spawn_agent' },
  // Creative-field write tools:
  genre_contract_update: { icon: 'handshake', i18nKey: 'agent.tool.genre_contract_update' },
  story_decisions_update: { icon: 'fact_check', i18nKey: 'agent.tool.story_decisions_update' },
  growth_curve_read: { icon: 'trending_up', i18nKey: 'agent.tool.growth_curve_read' },
  growth_curve_update: { icon: 'trending_up', i18nKey: 'agent.tool.growth_curve_update' },
  pacing_curve_read: { icon: 'speed', i18nKey: 'agent.tool.pacing_curve_read' },
  pacing_curve_update: { icon: 'speed', i18nKey: 'agent.tool.pacing_curve_update' },
  episode_outlines_update: { icon: 'view_agenda', i18nKey: 'agent.tool.episode_outlines_update' },
  info_release_map_read: { icon: 'visibility', i18nKey: 'agent.tool.info_release_map_read' },
  info_release_map_update: { icon: 'visibility', i18nKey: 'agent.tool.info_release_map_update' },
  emotion_curve_read: { icon: 'monitor_heart', i18nKey: 'agent.tool.emotion_curve_read' },
  emotion_curve_update: { icon: 'monitor_heart', i18nKey: 'agent.tool.emotion_curve_update' },
  query_promise: { icon: 'checklist', i18nKey: 'agent.tool.query_promise' },
  promise_ledger_update: { icon: 'checklist', i18nKey: 'agent.tool.promise_ledger_update' },
  query_arc: { icon: 'insights', i18nKey: 'agent.tool.query_arc' },
  arc_ledger_update: { icon: 'insights', i18nKey: 'agent.tool.arc_ledger_update' },
  query_arc_summary: { icon: 'grading', i18nKey: 'agent.tool.query_arc_summary' },
  record_arc_audit: { icon: 'grading', i18nKey: 'agent.tool.record_arc_audit' },
  // 检索 / 查询族：
  query_story: { icon: 'travel_explore', i18nKey: 'agent.tool.query_story' },
  query_relations: { icon: 'share', i18nKey: 'agent.tool.query_relations' },
  query_craft: { icon: 'school', i18nKey: 'agent.tool.query_craft' },
  craft_terms_read: { icon: 'school', i18nKey: 'agent.tool.craft_terms_read' },
  decon_canon_read: { icon: 'travel_explore', i18nKey: 'agent.tool.decon_canon_read' },
  catalog_entries: { icon: 'list_alt', i18nKey: 'agent.tool.catalog_entries' },
  get_entry: { icon: 'article', i18nKey: 'agent.tool.get_entry' },
  query_mentions: { icon: 'person_search', i18nKey: 'agent.tool.query_mentions' },
  // 世界状态 / 认知族（6.6 / 8.1）：
  query_world_state: { icon: 'public', i18nKey: 'agent.tool.query_world_state' },
  query_world_slice: { icon: 'timeline', i18nKey: 'agent.tool.query_world_slice' },
  find_world_refs: { icon: 'link', i18nKey: 'agent.tool.find_world_refs' },
  write_world_events: { icon: 'edit_calendar', i18nKey: 'agent.tool.write_world_events' },
  amend_world_state: { icon: 'published_with_changes', i18nKey: 'agent.tool.amend_world_state' },
  request_world_amendment: {
    icon: 'published_with_changes',
    i18nKey: 'agent.tool.request_world_amendment',
  },
  query_cognition: { icon: 'psychology', i18nKey: 'agent.tool.query_cognition' },
  query_cognition_graph: { icon: 'bubble_chart', i18nKey: 'agent.tool.query_cognition_graph' },
  build_world_snapshot: { icon: 'layers', i18nKey: 'agent.tool.build_world_snapshot' },
  query_chapter_summary: { icon: 'summarize', i18nKey: 'agent.tool.query_chapter_summary' },
  materialize_chapter_summary: {
    icon: 'post_add',
    i18nKey: 'agent.tool.materialize_chapter_summary',
  },
  record_episode_mentions: { icon: 'how_to_reg', i18nKey: 'agent.tool.record_episode_mentions' },
  degrade_episode_mentions: {
    icon: 'trending_down',
    i18nKey: 'agent.tool.degrade_episode_mentions',
  },
  // 反馈 / 设定同步 / 涟漪族：
  feedback_ledger_write: { icon: 'forum', i18nKey: 'agent.tool.feedback_ledger_write' },
  feedback_ledger_read: { icon: 'forum', i18nKey: 'agent.tool.feedback_ledger_read' },
  story_sync_apply: { icon: 'sync_alt', i18nKey: 'agent.tool.story_sync_apply' },
  list_stale_fields: { icon: 'pending_actions', i18nKey: 'agent.tool.list_stale_fields' },
  dismiss_stale_fields: { icon: 'task_alt', i18nKey: 'agent.tool.dismiss_stale_fields' },
  diagnose_impacts: { icon: 'troubleshoot', i18nKey: 'agent.tool.diagnose_impacts' },
  // 研究工具族（3.6）：
  wiki_search: { icon: 'menu_book', i18nKey: 'agent.tool.wiki_search' },
  wiki_read: { icon: 'menu_book', i18nKey: 'agent.tool.wiki_read' },
  web_search: { icon: 'language', i18nKey: 'agent.tool.web_search' },
  web_fetch: { icon: 'cloud_download', i18nKey: 'agent.tool.web_fetch' },
  render_page: { icon: 'web_asset', i18nKey: 'agent.tool.render_page' },
  parse_document: { icon: 'upload_file', i18nKey: 'agent.tool.parse_document' },
  analyze_image: { icon: 'image_search', i18nKey: 'agent.tool.analyze_image' },
  save_craft_doc: { icon: 'bookmarks', i18nKey: 'agent.tool.save_craft_doc' },
  // 派发 / 收尾 / 技能资源族（agent 包 leader tools）：
  dispatch_story_planner: { icon: 'architecture', i18nKey: 'agent.tool.dispatch_story_planner' },
  dispatch_episode_planner: { icon: 'event_note', i18nKey: 'agent.tool.dispatch_episode_planner' },
  dispatch_researcher: { icon: 'manage_search', i18nKey: 'agent.tool.dispatch_researcher' },
  // 9.8 创作议会 W2/W3：议会成员派发件（leader 同条消息逐位调用 fan-out）。
  dispatch_council_member: { icon: 'groups', i18nKey: 'agent.tool.dispatch_council_member' },
  // 风格卡片 MVP（08-28）：派发族 + UI 请求工具。
  dispatch_style_analyzer: { icon: 'palette', i18nKey: 'agent.tool.dispatch_style_analyzer' },
  request_style_input: { icon: 'edit_note', i18nKey: 'agent.tool.request_style_input' },
  present_result: { icon: 'campaign', i18nKey: 'agent.tool.present_result' },
  ask_author: { icon: 'contact_support', i18nKey: 'agent.tool.ask_author' },
  end_methodology: { icon: 'flag', i18nKey: 'agent.tool.end_methodology' },
  query_app_help: { icon: 'info', i18nKey: 'agent.tool.query_app_help' },
  workbench_read: { icon: 'dashboard', i18nKey: 'agent.tool.workbench_read' },
  workbench_request_execution: {
    icon: 'handshake',
    i18nKey: 'agent.tool.workbench_request_execution',
  },
  workbench_plan_discussion: { icon: 'groups', i18nKey: 'agent.tool.workbench_plan_discussion' },
  workbench_read_discussion: { icon: 'forum', i18nKey: 'agent.tool.workbench_read_discussion' },
  workbench_write_draft: { icon: 'edit_document', i18nKey: 'agent.tool.workbench_write_draft' },
  workbench_read_draft: { icon: 'description', i18nKey: 'agent.tool.workbench_read_draft' },
  workbench_discover_drafts: {
    icon: 'travel_explore',
    i18nKey: 'agent.tool.workbench_discover_drafts',
  },
  spawn_agent_bg: { icon: 'smart_toy', i18nKey: 'agent.tool.spawn_agent_bg' },
  bg_tasks_status: { icon: 'monitoring', i18nKey: 'agent.tool.bg_tasks_status' },
  bg_task_result: { icon: 'article', i18nKey: 'agent.tool.bg_task_result' },
  bg_task_cancel: { icon: 'block', i18nKey: 'agent.tool.bg_task_cancel' },
  bg_task_resume: { icon: 'published_with_changes', i18nKey: 'agent.tool.bg_task_resume' },
  card_board_dispatch: { icon: 'dashboard', i18nKey: 'agent.tool.card_board_dispatch' },
  card_board_consult: { icon: 'forum', i18nKey: 'agent.tool.card_board_consult' },
  atlas_capabilities: { icon: 'public', i18nKey: 'agent.tool.atlas_capabilities' },
  atlas_read: { icon: 'public', i18nKey: 'agent.tool.atlas_read' },
  atlas_scene_readback: { icon: 'layers', i18nKey: 'agent.tool.atlas_scene_readback' },
  atlas_route: { icon: 'timeline', i18nKey: 'agent.tool.atlas_route' },
  atlas_check: { icon: 'fact_check', i18nKey: 'agent.tool.atlas_check' },
  atlas_edit: { icon: 'edit_note', i18nKey: 'agent.tool.atlas_edit' },
  atlas_operation: { icon: 'layers', i18nKey: 'agent.tool.atlas_operation' },
  atlas_sync_propose: { icon: 'sync_alt', i18nKey: 'agent.tool.atlas_sync_propose' },
  atlas_sync_review: { icon: 'grading', i18nKey: 'agent.tool.atlas_sync_review' },
  atlas_sync_apply: { icon: 'sync_alt', i18nKey: 'agent.tool.atlas_sync_apply' },
  skill_resource_list: { icon: 'topic', i18nKey: 'agent.tool.skill_resource_list' },
  skill_resource_read: { icon: 'topic', i18nKey: 'agent.tool.skill_resource_read' },
  browser_start: { icon: 'travel_explore', i18nKey: 'agent.tool.browser_start' },
  browser_action: { icon: 'web_asset', i18nKey: 'agent.tool.browser_action' },
  browser_observe: { icon: 'visibility', i18nKey: 'agent.tool.browser_observe' },
  browser_list: { icon: 'list_alt', i18nKey: 'agent.tool.browser_list' },
  browser_close: { icon: 'close', i18nKey: 'agent.tool.browser_close' },
  media_observe: { icon: 'play_arrow', i18nKey: 'agent.tool.media_observe' },
  media_subtitles: { icon: 'description', i18nKey: 'agent.tool.media_subtitles' },
  research_media_candidate: { icon: 'bookmarks', i18nKey: 'agent.tool.research_media_candidate' },
  configure_writing_style_and_rules: {
    icon: 'tune',
    i18nKey: 'agent.tool.configure_writing_style_and_rules',
  },
  review_episode_batch: { icon: 'fact_check', i18nKey: 'agent.tool.review_episode_batch' },
  run_audit_rescue: { icon: 'auto_fix_high', i18nKey: 'agent.tool.run_audit_rescue' },
  // Wave 6 / Wave 7: unified retrieval facades, deep inquiry, consultation, world tables, card schema, graph & safe delete / git restore proposals
  recall_story: { icon: 'travel_explore', i18nKey: 'agent.tool.recall_story' },
  read_chapters: { icon: 'auto_stories', i18nKey: 'agent.tool.read_chapters' },
  inspect_world: { icon: 'public', i18nKey: 'agent.tool.inspect_world' },
  inspect_plot: { icon: 'hub', i18nKey: 'agent.tool.inspect_plot' },
  inspect_atlas: { icon: 'layers', i18nKey: 'agent.tool.inspect_atlas' },
  search_craft: { icon: 'school', i18nKey: 'agent.tool.search_craft' },
  deep_inquiry_start: { icon: 'psychology', i18nKey: 'agent.tool.deep_inquiry_start' },
  deep_inquiry_read: { icon: 'article', i18nKey: 'agent.tool.deep_inquiry_read' },
  deep_inquiry_apply: { icon: 'published_with_changes', i18nKey: 'agent.tool.deep_inquiry_apply' },
  deep_inquiry_control: { icon: 'tune', i18nKey: 'agent.tool.deep_inquiry_control' },
  deep_inquiry_steer: { icon: 'insights', i18nKey: 'agent.tool.deep_inquiry_steer' },
  deep_inquiry_plan_change: { icon: 'edit_note', i18nKey: 'agent.tool.deep_inquiry_plan_change' },
  deep_inquiry_decide: { icon: 'fact_check', i18nKey: 'agent.tool.deep_inquiry_decide' },
  deep_inquiry_merge: { icon: 'sync_alt', i18nKey: 'agent.tool.deep_inquiry_merge' },
  deep_inquiry_discard_branch: {
    icon: 'block',
    i18nKey: 'agent.tool.deep_inquiry_discard_branch',
  },
  promote_research_cache: { icon: 'bookmarks', i18nKey: 'agent.tool.promote_research_cache' },
  screenwriting_blueprint_commit: {
    icon: 'architecture',
    i18nKey: 'agent.tool.screenwriting_blueprint_commit',
  },
  record_author_opinion: { icon: 'history_edu', i18nKey: 'agent.tool.record_author_opinion' },
  request_deep_research: { icon: 'manage_search', i18nKey: 'agent.tool.request_deep_research' },
  consult_plot_council: { icon: 'groups', i18nKey: 'agent.tool.consult_plot_council' },
  workbench_update_draft: { icon: 'edit_document', i18nKey: 'agent.tool.workbench_update_draft' },
  world_table_define: { icon: 'layers', i18nKey: 'agent.tool.world_table_define' },
  world_table_mutate: { icon: 'edit_calendar', i18nKey: 'agent.tool.world_table_mutate' },
  query_world_tables: { icon: 'public', i18nKey: 'agent.tool.query_world_tables' },
  card_schema_read: { icon: 'style', i18nKey: 'agent.tool.card_schema_read' },
  card_schema_update: { icon: 'style', i18nKey: 'agent.tool.card_schema_update' },
  relationship_graph_update: { icon: 'share', i18nKey: 'agent.tool.relationship_graph_update' },
  relationship_graph_apply: { icon: 'share', i18nKey: 'agent.tool.relationship_graph_apply' },
  sync_chapter_state: { icon: 'sync_alt', i18nKey: 'agent.tool.sync_chapter_state' },
  review_existing_chapter: { icon: 'grading', i18nKey: 'agent.tool.review_existing_chapter' },
  git_create_checkpoint: { icon: 'commit', i18nKey: 'agent.tool.git_create_checkpoint' },
  propose_git_restore: { icon: 'history', i18nKey: 'agent.tool.propose_git_restore' },
  delete_impact_preview: { icon: 'troubleshoot', i18nKey: 'agent.tool.delete_impact_preview' },
  propose_safe_delete: { icon: 'delete', i18nKey: 'agent.tool.propose_safe_delete' },
  propose_chapter_rollback: { icon: 'undo', i18nKey: 'agent.tool.propose_chapter_rollback' },
  // W3A / Wave 9B / media evidence tools: progressive discovery, visual studio, co-creation & media transcription
  discover_tools: { icon: 'extension', i18nKey: 'agent.tool.discover_tools' },
  studio_prompt_edit: { icon: 'palette', i18nKey: 'agent.tool.studio_prompt_edit' },
  assess_visual_opportunities: {
    icon: 'image_search',
    i18nKey: 'agent.tool.assess_visual_opportunities',
  },
  propose_visual_generation: { icon: 'image', i18nKey: 'agent.tool.propose_visual_generation' },
  draw_variants: { icon: 'auto_fix_high', i18nKey: 'agent.tool.draw_variants' },
  safe_entity_rename: { icon: 'sync_alt', i18nKey: 'agent.tool.safe_entity_rename' },
  media_transcribe: { icon: 'record_voice_over', i18nKey: 'agent.tool.media_transcribe' },
  video_fetch_evidence: { icon: 'cloud_download', i18nKey: 'agent.tool.video_fetch_evidence' },
};

const FALLBACK: ToolPresentation = { icon: 'build', i18nKey: '' };

/** All Material icon names consumed by toolMeta (including FALLBACK) for icon-mapping guards. */
export function toolIconNames(): string[] {
  return [...new Set([...Object.values(TOOL_META).map((m) => m.icon), FALLBACK.icon])];
}

/** Resolve the icon + i18n key for a tool id (falls back gracefully). */
export function toolPresentation(toolId: string): ToolPresentation {
  return TOOL_META[toolId] ?? FALLBACK;
}

const HARNESS_TAG_DETECT_RE = /<\/?harness\s*>/i;
const HARNESS_SEVERITY_PREFIX_RE = /^\[(?:error|warn|info)\]:?\s*/i;

/**
 * Strips PiDurable `<harness>...</harness>` envelope tags while preserving inner text
 * (including severity prefixes such as `[error]` / `[warn]` / `[info]`).
 */
export function stripToolOutputHarnessShell(raw: string): string {
  if (!HARNESS_TAG_DETECT_RE.test(raw)) return raw;
  return raw
    .replace(/([^\r\n])[ \t]*<harness\s*>[ \t]*(?:\r?\n)?/gi, '$1\n')
    .replace(/[ \t]*<harness\s*>[ \t]*(?:\r?\n)?/gi, '')
    .replace(/(?:\r?\n)?[ \t]*<\/harness>[ \t]*([^\r\n])/gi, '\n$1')
    .replace(/(?:\r?\n)?[ \t]*<\/harness>[ \t]*/gi, '')
    .trim();
}

/**
 * Strips `<harness>...</harness>` envelope tags and leading `[error]` / `[warn]` / `[info]`
 * markers, returning the first non-empty meaningful text line (or `''` if none).
 */
export function extractToolOutputFirstLine(raw: string): string {
  const unwrapped = stripToolOutputHarnessShell(raw);
  for (const rawLine of unwrapped.split(/\r?\n/)) {
    const cleaned = rawLine.trim().replace(HARNESS_SEVERITY_PREFIX_RE, '').trim();
    if (cleaned.length > 0) return cleaned;
  }
  return '';
}

/** Single-source predicate for failed tool output prefixes (`Error:` / `[error]` / `<harness>`). */
export function isToolErrorOutput(output: unknown): boolean {
  if (typeof output !== 'string') return false;
  const trimmed = output.trimStart();
  if (/^error\b/i.test(trimmed) || /^\[error\]/i.test(trimmed)) {
    return true;
  }
  if (/^<harness\s*>/i.test(trimmed)) {
    const unwrapped = stripToolOutputHarnessShell(trimmed);
    return /^(?:error\b|\[error\])/i.test(unwrapped);
  }
  return false;
}

/** Friendly localized label for a `discover_tools` domain slug. */
export function toolDomainLabel(
  domain: string,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const clean = domain.trim();
  if (!clean) return '';
  if (isKnownToolDomain(clean) && t) {
    const key = `agent.toolDomain.${clean}`;
    const label = t(key);
    if (label !== key) return label;
  }
  return clean;
}

/** Friendly tool name: translated label, or the raw id when unmapped. */
export function toolLabel(toolId: string, t: (key: string) => string): string {
  const meta = TOOL_META[toolId];
  if (!meta) return toolId;
  const label = t(meta.i18nKey);
  if (label !== meta.i18nKey) return label;
  if (toolId === 'ask_author') {
    return t('agent.you') === 'You' ? 'Ask author' : '向作者提问';
  }
  // `t` returns the key itself when a translation is missing; guard against that.
  return toolId;
}

/** Subagent role id → i18n key map; unknown ids fall back to raw id. */
const ROLE_LABELS: Record<string, string> = {
  'story-planner-agent': 'agent.role.story-planner-agent',
  'episode-planner-agent': 'agent.role.episode-planner-agent',
  'researcher-agent': 'agent.role.researcher-agent',
  'style-analyzer-agent': 'agent.role.style-analyzer-agent',
  'draft-writer-agent': 'agent.role.draft-writer-agent',
  'multi-review-agent': 'agent.role.multi-review-agent',
  'revision-guard-agent': 'agent.role.revision-guard-agent',
  'revision-optimizer-agent': 'agent.role.revision-optimizer-agent',
  'adjudicator-agent': 'agent.role.adjudicator-agent',
  'arc-audit-agent': 'agent.role.arc-audit-agent',
  'arc-emergence-agent': 'agent.role.arc-emergence-agent',
  'promise-emergence-agent': 'agent.role.promise-emergence-agent',
  'asset-loader-agent': 'agent.role.asset-loader-agent',
  'chapter-task-agent': 'agent.role.chapter-task-agent',
  'completeness-verify-agent': 'agent.role.completeness-verify-agent',
  'continuity-memory-agent': 'agent.role.continuity-memory-agent',
  'director-agent': 'agent.role.director-agent',
  'event-extractor-cognitive': 'agent.role.event-extractor-cognitive',
  'event-extractor-emotional': 'agent.role.event-extractor-emotional',
  'event-extractor-factional': 'agent.role.event-extractor-factional',
  'event-extractor-physical': 'agent.role.event-extractor-physical',
  'event-extractor-relational': 'agent.role.event-extractor-relational',
  'intake-agent': 'agent.role.intake-agent',
  'retrieval-agent': 'agent.role.retrieval-agent',
  'ripple-diagnosis-agent': 'agent.role.ripple-diagnosis-agent',
  'route-agent': 'agent.role.route-agent',
  'world-amender-agent': 'agent.role.world-amender-agent',
  'episode-batch-reviewer-agent': 'agent.role.episode-batch-reviewer-agent',
  'search-boost-searcher-agent': 'agent.role.search-boost-searcher-agent',
  'search-boost-summarizer-agent': 'agent.role.search-boost-summarizer-agent',
  'atlas-sync-review-agent': 'agent.role.atlas-sync-review-agent',
  'brief-reviewer-agent': 'agent.role.brief-reviewer-agent',
  'world-sim-auditor-agent': 'agent.role.world-sim-auditor-agent',
  'world-sim-tick-agent': 'agent.role.world-sim-tick-agent',
  'world-extractor-agent': 'agent.role.world-extractor-agent',
  'story-sync-agent': 'agent.role.story-sync-agent',
  'reader-audit-agent': 'agent.role.reader-audit-agent',
  'reader-audit': 'agent.role.reader-audit-agent',
  'council-member-agent': 'agent.role.council-member-agent',
};

/** Translates `<role>·<modelId>` by localizing the base role while preserving the model suffix. */
export function roleLabel(role: string, t: (key: string) => string): string {
  const sep = role.indexOf('·');
  if (sep > 0) {
    return `${roleLabel(role.slice(0, sep), t)}${role.slice(sep)}`;
  }
  const key = ROLE_LABELS[role] ?? ROLE_LABELS[role.toLowerCase()];
  if (!key) return role;
  const label = t(key);
  return label === key ? role : label;
}

export interface CouncilMemberRoleMeta {
  isCouncil: boolean;
  modelId?: string;
  perspective?: string;
}

export function parseCouncilMemberRole(rawRole: string): CouncilMemberRoleMeta | null {
  if (rawRole !== 'council-member-agent' && !rawRole.startsWith('council-member-agent·')) {
    return null;
  }
  const parts = rawRole.split('·');
  const rawModel = parts[1]?.trim();
  const modelId = rawModel && rawModel !== 'default' ? rawModel : undefined;
  const rawPerspective = parts.slice(2).join('·').trim();
  const perspective = rawPerspective.length > 0 ? rawPerspective : undefined;
  return {
    isCouncil: true,
    modelId,
    perspective,
  };
}

type ToolResultMeta = {
  fileName?: string;
  filePath?: string;
  materialPath?: string;
  displayTitle?: string;
  reportKind?: 'report' | 'audit' | 'landing' | 'card';
  inquiryRunId?: string;
  inquiryCardId?: string;
  closureRef?: string;
  chapterId?: string;
  field?: string;
  query?: string;
  url?: string;
  finalUrl?: string;
  paths?: string[];
  count?: number;
  perspective?: string;
  summary?: unknown;
  data?: unknown;
} & Record<string, unknown>;

type ChapterRunSummaryLike = {
  reviewVerdict?: string;
  draftWordCount?: number;
  routeDecision?: { decision?: unknown };
};
function isChapterRunSummaryLike(v: unknown): v is ChapterRunSummaryLike {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return typeof r.status === 'string' && Array.isArray(r.errors);
}

const TOOL_ERROR_SLUG_RULES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [
    /read-context-invalid-selection/i,
    'agent.errorReadContextInvalidSelection',
    '阅读范围候选项校验未通过，已跳过本次无效提问',
  ],
  [/read-context-chapter-unresolved/i, 'agent.errorChapterUnresolved', '尚未匹配到对应的章节文件'],
  [
    /\bnative-(?:chapter-)?source-(?:project-document-drift|document-semantic-mismatch|[a-z0-9-]*drift)\b/i,
    'agent.errorNativeDocumentDrift',
    '当前文档在写作过程中发生了同步变化，请确认最新正文已保存后重试或继续。',
  ],
  [
    /\bnative-(?:chapter-)?source-(?!occurrence-unsettled\b)[a-z0-9-]+\b/i,
    'agent.errorNativeSource',
    '章节来源暂时无法核对。本步骤不能继续，请检查章节、设定和待处理的写入结果。',
  ],
  [/Harness is closed/i, 'agent.errorHarnessClosed', '模型连接通道已关闭'],
  [
    /native-original-request-live-owner-unavailable|workbench-ancestor-conversation-cancelled|workbench-legacy-resume-execution-authority-required/i,
    'agent.errorAuthorityRevoked',
    '当前对话已停止或执行授权已收回',
  ],
  ...SHARED_ERROR_RULES.map(({ match, key, fallback }) => [match, key, fallback] as const),
  [
    /(?:effect-intent-record-failed:)?\bresource-blocked-unknown(?::[^\s]+)?/i,
    'agent.errorGatewayResourceBlocked',
    '检测到未确认的写入锁保护，已暂停后续写操作以防数据异常。请核对上方「写入锁待核验」卡片确认无误后点击解锁。',
  ],
  [
    /\b(?:cli-acp-)?location-unsupported\b|FAILED_PRECONDITION[\s\S]*User location is not supported|User location is not supported for the API use/i,
    'agent.errorAcpLocationUnsupported',
    '当前网络地区不支持该模型服务，请检查代理设置并考虑更换节点后重试。',
  ],
  [
    /\bcli-acp-failed-precondition\b|FAILED_PRECONDITION\s*\(\s*code\s+\d+\s*\)/i,
    'agent.errorAcpFailedPrecondition',
    '模型服务前置条件校验未通过，请检查账号状态、地区或代理配置后重试。',
  ],
  [
    /\bclaude-cli-(?:not-authenticated|authentication-[a-z0-9-]+|auth-[a-z0-9-]+|oauth-[a-z0-9-]+|cloud-credential-error|discovery-authentication-failed|account-on-hold|managed-policy-unqualified|catalog-not-entitlement-proof)\b/i,
    'agent.errorClaudeCliAuth',
    'Claude CLI 登录状态失效或未完成授权，请前往「设置 → 模型 → Claude Code CLI」重新登录后重试。',
  ],
  [
    /\bclaude-cli-billing-error\b/i,
    'agent.errorClaudeCliBilling',
    'Claude CLI 账号计费或额度受限，请检查订阅与额度状态后重试，或切换其他模型。',
  ],
  [
    /\bclaude-cli-image-[a-z0-9-]+\b/i,
    'agent.errorClaudeCliImage',
    'Claude CLI 图片输入传输或校验失败，请重试，或移除图片附件后继续对话。',
  ],
  [
    /\bclaude-cli-[a-z0-9-]+\b/i,
    'agent.errorClaudeCliInterrupted',
    'Claude CLI 本轮执行异常中断或环境校验未通过，请检查连接状态后重试。',
  ],
  [
    /\bcli-native-auth-[a-z0-9-]+\b/i,
    'agent.errorAcpAuthOrIsolation',
    '内置 CLI 登录状态或运行环境校验已变更，请重新检测连接后再试。',
  ],
  [
    /\b(?:cli-native|cli-acp)-[a-z0-9-]+\b/i,
    'agent.errorNativeDialogueInterrupted',
    '本轮对话执行中途异常中断，请点击「从断点继续」或「重试」恢复。',
  ],
];

/** Humanizes known internal error slugs in tool result lines into localized copy. */
export function humanizeToolErrorSlug(
  line: string,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const cleaned =
    HARNESS_TAG_DETECT_RE.test(line) || HARNESS_SEVERITY_PREFIX_RE.test(line.trim())
      ? extractToolOutputFirstLine(line)
      : line;
  if (/\bTool\s+ask_author\s+was\s+aborted\b/i.test(cleaned)) {
    return translateIfPresent(t, 'agent.errorAskAuthorAborted') ?? cleaned;
  }
  if (/\bTool\s+[a-z0-9_.:-]+\s+was\s+aborted\b/i.test(cleaned)) {
    return translateIfPresent(t, 'agent.errorToolAborted') ?? cleaned;
  }
  for (const [pattern, key, fallback] of TOOL_ERROR_SLUG_RULES) {
    if (pattern.test(cleaned)) return translateIfPresent(t, key) ?? (t ? t(key) : fallback);
  }
  return matchWorkbenchFallback(cleaned, t) ?? cleaned;
}

type PresentResultMessageLike = {
  role?: string;
  content?: string;
  streaming?: boolean;
  toolCalls?: Array<{ id?: string; name?: string; arguments?: unknown }>;
};

type PresentResultToolOutcomeLike = {
  toolCallId?: string;
  toolName?: string;
  toolId?: string;
  output?: unknown;
  metadata?: unknown;
};

function extractSummaryFromPresentResultArgs(rawArgs: unknown): string | null {
  if (!rawArgs) return null;
  let obj: Record<string, unknown> | null = null;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    obj = rawArgs as Record<string, unknown>;
  }
  if (!obj) return null;
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
  return summary.length > 0 ? summary : null;
}

function extractSummaryFromPresentResultMeta(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const record = meta as Record<string, unknown>;
  const nested = record.presentResult;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const nestedSummary = (nested as Record<string, unknown>).summary;
    if (typeof nestedSummary === 'string' && nestedSummary.trim().length > 0) {
      return nestedSummary.trim();
    }
  }
  if (typeof record.summary === 'string' && record.summary.trim().length > 0) {
    return record.summary.trim();
  }
  return null;
}

/**
 * When an assistant turn finishes with empty visible prose but invoked `present_result`
 * carrying a non-empty `summary` (and the tool call did not fail), surface that summary
 * as fallback prose so the workbench never terminates in silent blank space.
 */
export function extractPresentResultFallbackSummary(
  message: PresentResultMessageLike,
  toolResultsByCallId?: ReadonlyMap<string, PresentResultToolOutcomeLike>,
): string | null {
  if (message.role !== 'assistant' || message.streaming === true) return null;
  if (typeof message.content === 'string' && message.content.trim().length > 0) return null;
  const calls = message.toolCalls;
  if (!Array.isArray(calls) || calls.length === 0) return null;

  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const tc = calls[i];
    if (!tc || tc.name !== 'present_result') continue;
    const outcome = tc.id ? toolResultsByCallId?.get(tc.id) : undefined;
    if (outcome) {
      const metaOk = (outcome.metadata as { ok?: unknown } | undefined)?.ok;
      if (metaOk === false || isToolErrorOutput(outcome.output)) continue;
    }
    const fromArgs = extractSummaryFromPresentResultArgs(tc.arguments);
    if (fromArgs) return fromArgs;
    if (outcome) {
      const fromMeta = extractSummaryFromPresentResultMeta(outcome.metadata);
      if (fromMeta) return fromMeta;
    }
  }
  return null;
}

function formatWebFetchUrlSummary(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^www\./i, '');
    let pathname = parsed.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // Keep raw pathname when percent-encoding is malformed.
    }
    pathname = pathname.replace(/\/+$/, '');
    if (!pathname || pathname === '/') return host;
    const maxPathLen = Math.max(12, 48 - host.length);
    const shortPath = pathname.length > maxPathLen ? `${pathname.slice(0, maxPathLen)}…` : pathname;
    return `${host}${shortPath}`;
  } catch {
    return trimmed.length > 52 ? `${trimmed.slice(0, 52)}…` : trimmed;
  }
}

const UNIFIED_FACADE_MODE_KEYS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  recall_story: {
    search: 'agent.toolMode.recall_story_search',
    expand: 'agent.toolMode.recall_story_expand',
    catalog: 'agent.toolMode.recall_story_catalog',
    entry: 'agent.toolMode.recall_story_entry',
    entries: 'agent.toolMode.recall_story_entries',
    relations: 'agent.toolMode.recall_story_relations',
    relationship_graph: 'agent.toolMode.recall_story_relationship_graph',
    mentions: 'agent.toolMode.recall_story_mentions',
    memory: 'agent.toolMode.recall_story_memory',
    materials: 'agent.toolMode.recall_story_materials_list',
    chapter_archive: 'agent.toolMode.recall_story_chapter_archive',
    sessions: 'agent.toolMode.recall_story_sessions',
  },
  read_chapters: {
    list: 'agent.toolMode.read_chapters_list',
    summaries: 'agent.toolMode.read_chapters_summaries',
    full_text: 'agent.toolMode.read_chapters_full_text',
  },
  inspect_world: {
    bundle: 'agent.toolMode.inspect_world_bundle',
    slice: 'agent.toolMode.inspect_world_slice',
    state: 'agent.toolMode.inspect_world_state',
    snapshot: 'agent.toolMode.inspect_world_snapshot',
    refs: 'agent.toolMode.inspect_world_refs',
    cognition: 'agent.toolMode.inspect_world_cognition',
    cognition_graph: 'agent.toolMode.inspect_world_cognition_graph',
    info_release: 'agent.toolMode.inspect_world_info_release',
    impacts: 'agent.toolMode.inspect_world_impacts',
    writing_rules: 'agent.toolMode.inspect_world_writing_rules',
    world_sim: 'agent.toolMode.inspect_world_world_sim',
  },
  inspect_plot: {
    bundle: 'agent.toolMode.inspect_plot_bundle',
    overview: 'agent.toolMode.inspect_plot_overview',
    outline: 'agent.toolMode.inspect_plot_outline',
    episodes: 'agent.toolMode.inspect_plot_episodes',
    decisions: 'agent.toolMode.inspect_plot_decisions',
    scene_graph: 'agent.toolMode.inspect_plot_scene_graph',
    promise: 'agent.toolMode.inspect_plot_promise',
    arc: 'agent.toolMode.inspect_plot_arc',
    arc_summary: 'agent.toolMode.inspect_plot_arc_summary',
    emotion_curve: 'agent.toolMode.inspect_plot_emotion_curve',
    growth_curve: 'agent.toolMode.inspect_plot_growth_curve',
    pacing_curve: 'agent.toolMode.inspect_plot_pacing_curve',
    feedback_ledger: 'agent.toolMode.inspect_plot_feedback_ledger',
  },
  inspect_atlas: {
    capabilities: 'agent.toolMode.inspect_atlas_capabilities',
    read: 'agent.toolMode.inspect_atlas_read',
    scene_readback: 'agent.toolMode.inspect_atlas_scene_readback',
    route: 'agent.toolMode.inspect_atlas_route',
    check: 'agent.toolMode.inspect_atlas_check',
  },
  search_craft: {
    all: 'agent.toolMode.search_craft_all',
    craft: 'agent.toolMode.search_craft_craft',
    terms: 'agent.toolMode.search_craft_terms',
    canon: 'agent.toolMode.search_craft_canon',
    catalog: 'agent.toolMode.search_craft_catalog',
    read: 'agent.toolMode.search_craft_read',
  },
};

function translateIfPresent(
  t: ((key: string, vars?: Record<string, string | number>) => string) | undefined,
  key: string,
  vars?: Record<string, string | number>,
): string | undefined {
  if (!t) return undefined;
  const value = t(key, vars);
  return value && value !== key ? value : undefined;
}

function shortMetaText(value: unknown, maxLen = 36): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

function basenameMetaPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const base = trimmed.split(/[\\/]/).pop()?.trim() || trimmed;
  return base.length > 40 ? `${base.slice(0, 40)}…` : base;
}

const MATERIAL_REPORT_KIND_KEYS: Readonly<Record<string, string>> = {
  report: 'agent.toolMode.recall_story_material_kind_report',
  audit: 'agent.toolMode.recall_story_material_kind_audit',
  landing: 'agent.toolMode.recall_story_material_kind_landing',
  card: 'agent.toolMode.recall_story_material_kind_card',
};

const LEGACY_INQUIRY_CARD_FILE_RE = /^card-[a-z0-9_-]+\.md$/i;

function inferMaterialReportKindFromPath(
  pathLike: unknown,
): 'report' | 'audit' | 'landing' | 'card' | undefined {
  if (typeof pathLike !== 'string') return undefined;
  const trimmed = pathLike.trim();
  if (!trimmed) return undefined;
  const base = (trimmed.split(/[\\/]/).pop() ?? '').trim().toLowerCase();
  if (base === 'report.md') return 'report';
  if (base === 'audit_report.md') return 'audit';
  if (base === 'landing_report.md') return 'landing';
  if (LEGACY_INQUIRY_CARD_FILE_RE.test(base)) return 'card';
  return undefined;
}

function resolveMaterialDisplayTarget(
  meta: ToolResultMeta,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  const explicitTitle = shortMetaText(meta.displayTitle, 44);
  if (explicitTitle) return explicitTitle;

  const rawReportKind =
    typeof meta.reportKind === 'string' ? meta.reportKind.trim().toLowerCase() : '';
  const resolvedReportKind =
    (rawReportKind && rawReportKind in MATERIAL_REPORT_KIND_KEYS ? rawReportKind : undefined) ??
    inferMaterialReportKindFromPath(meta.materialPath) ??
    inferMaterialReportKindFromPath(meta.filePath) ??
    inferMaterialReportKindFromPath(meta.fileName);

  if (resolvedReportKind) {
    const kindKey = MATERIAL_REPORT_KIND_KEYS[resolvedReportKind];
    const kindLabel = kindKey ? translateIfPresent(t, kindKey) : undefined;
    if (kindLabel) return kindLabel;
  }

  return (
    basenameMetaPath(meta.materialPath) ??
    basenameMetaPath(meta.filePath) ??
    basenameMetaPath(meta.fileName) ??
    shortMetaText(meta.cacheKey)
  );
}

function formatUnifiedFacadeSummary(
  toolName: string,
  meta: ToolResultMeta,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  const modeMap = UNIFIED_FACADE_MODE_KEYS[toolName];
  if (!modeMap) return undefined;

  let mode = typeof meta.mode === 'string' ? meta.mode.trim() : '';
  if (!mode && toolName === 'recall_story') {
    if (
      meta.materialPath !== undefined ||
      meta.displayTitle !== undefined ||
      meta.reportKind !== undefined ||
      meta.materialAction !== undefined ||
      typeof meta.globalCount === 'number' ||
      typeof meta.cacheCount === 'number'
    ) {
      mode = 'materials';
    } else if (typeof meta.query === 'string' && meta.query.trim().length > 0) {
      mode = 'search';
    }
  }
  if (!mode) return undefined;

  const query = shortMetaText(meta.query);
  const materialTarget = resolveMaterialDisplayTarget(meta, t);
  const count =
    typeof meta.count === 'number' && Number.isFinite(meta.count)
      ? meta.count
      : typeof meta.supplementalMaterialHitCount === 'number' &&
          Number.isFinite(meta.supplementalMaterialHitCount)
        ? meta.supplementalMaterialHitCount
        : undefined;

  if (toolName === 'recall_story' && mode === 'materials') {
    if (materialTarget) {
      const readLabel = translateIfPresent(t, 'agent.toolMode.recall_story_materials_read');
      return readLabel ? `${readLabel} · ${materialTarget}` : materialTarget;
    }
    if (query) {
      const searchLabel = translateIfPresent(t, 'agent.toolMode.recall_story_materials_search');
      if (searchLabel) {
        return (
          translateIfPresent(t, 'agent.toolMode.withQuery', { mode: searchLabel, query }) ??
          `${searchLabel} "${query}"`
        );
      }
      return `"${query}"`;
    }
    const listLabel = translateIfPresent(t, 'agent.toolMode.recall_story_materials_list');
    if (listLabel) {
      return count !== undefined
        ? (translateIfPresent(t, 'agent.toolMode.withCount', { mode: listLabel, count }) ??
            `${listLabel} · ${count}`)
        : listLabel;
    }
    return 'materials';
  }

  if (toolName === 'recall_story' && mode === 'search') {
    if (query) {
      const searchLabel = translateIfPresent(t, 'agent.toolMode.recall_story_search');
      if (searchLabel) {
        if (count !== undefined && count > 0) {
          const withQC = translateIfPresent(t, 'agent.toolMode.withQueryCount', {
            mode: searchLabel,
            query,
            count,
          });
          if (withQC) return withQC;
        }
        return (
          translateIfPresent(t, 'agent.toolMode.withQuery', { mode: searchLabel, query }) ??
          `${searchLabel} "${query}"`
        );
      }
      return `"${query}"`;
    }
    const defaultLabel = translateIfPresent(t, 'agent.toolMode.recall_story_search_default');
    if (defaultLabel) {
      return count !== undefined && count > 0
        ? (translateIfPresent(t, 'agent.toolMode.withCount', { mode: defaultLabel, count }) ??
            `${defaultLabel} · ${count}`)
        : defaultLabel;
    }
    return 'search';
  }

  const modeKey = modeMap[mode];
  const modeLabel = modeKey ? translateIfPresent(t, modeKey) : undefined;
  const target =
    materialTarget ??
    shortMetaText(meta.chapterId) ??
    shortMetaText(meta.entryId) ??
    shortMetaText(meta.episodeId) ??
    shortMetaText(meta.subjectId) ??
    shortMetaText(meta.slug) ??
    shortMetaText(meta.docId) ??
    shortMetaText(meta.arcRef) ??
    shortMetaText(meta.characterId) ??
    shortMetaText(meta.sceneId) ??
    shortMetaText(meta.refId) ??
    shortMetaText(meta.collection) ??
    shortMetaText(meta.entryType) ??
    shortMetaText(meta.craftType) ??
    shortMetaText(meta.category) ??
    shortMetaText(meta.domain);

  if (modeLabel) {
    if (query) {
      return (
        translateIfPresent(t, 'agent.toolMode.withQuery', { mode: modeLabel, query }) ??
        `${modeLabel} "${query}"`
      );
    }
    if (target) return `${modeLabel} · ${target}`;
    if (count !== undefined) {
      return (
        translateIfPresent(t, 'agent.toolMode.withCount', { mode: modeLabel, count }) ??
        `${modeLabel} · ${count}`
      );
    }
    return modeLabel;
  }

  if (query) return `"${query}"`;
  if (target) return `${mode} · ${target}`;
  return mode;
}

export function toolSummary(
  result: { toolId?: string; toolName?: string; metadata?: unknown; output?: unknown },
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  const meta = (
    result.metadata && typeof result.metadata === 'object' ? result.metadata : {}
  ) as ToolResultMeta;
  const toolName = result.toolName ?? result.toolId;
  if (toolName && toolName in UNIFIED_FACADE_MODE_KEYS) {
    const facadeSummary = formatUnifiedFacadeSummary(toolName, meta, t);
    if (facadeSummary) return facadeSummary;
  }
  if (toolName === 'discover_tools') {
    const discover = extractDiscoverToolsData(result);
    if (discover && t) {
      const sepRaw = t('agent.discoverTools.listSeparator');
      const sep = sepRaw === 'agent.discoverTools.listSeparator' ? ', ' : sepRaw;
      if (discover.expandedItems.length > 0) {
        const previewNames = discover.expandedItems
          .slice(0, 2)
          .map((item) => toolLabel(item.id, t))
          .join(sep);
        const key =
          discover.expandedItems.length > 2
            ? 'agent.discoverTools.summaryExpandedMore'
            : 'agent.discoverTools.summaryExpanded';
        return t(key, { count: discover.expandedItems.length, names: previewNames });
      }
      if (discover.catalogCount > 0) {
        const hasSpecificDomain = Boolean(discover.domain && discover.domain !== 'all');
        const localizedDomain =
          hasSpecificDomain && discover.domain ? toolDomainLabel(discover.domain, t) : '';
        if (discover.query && hasSpecificDomain) {
          return t('agent.discoverTools.summaryFoundInDomainQuery', {
            domain: localizedDomain,
            query: discover.query,
            count: discover.catalogCount,
          });
        }
        if (discover.query) {
          return t('agent.discoverTools.summaryFoundQuery', {
            query: discover.query,
            count: discover.catalogCount,
          });
        }
        if (hasSpecificDomain) {
          return t('agent.discoverTools.summaryFoundInDomain', {
            domain: localizedDomain,
            count: discover.catalogCount,
          });
        }
        return t('agent.discoverTools.summaryFoundAll', { count: discover.catalogCount });
      }
      const noticeCount = discover.rejectedLegacyIds.length + discover.unknownIds.length;
      if (noticeCount > 0) {
        return t('agent.discoverTools.summaryNoticeOnly', { count: noticeCount });
      }
      if (discover.query) {
        return t('agent.discoverTools.summaryEmptyQuery', { query: discover.query });
      }
      return t('agent.discoverTools.summaryEmpty');
    }
    if (discover) return undefined;
  }
  if (
    toolName === 'ask_author' &&
    typeof result.output === 'string' &&
    result.output.trim().length > 0
  ) {
    const cleanFirstLine = extractToolOutputFirstLine(result.output);
    if (!cleanFirstLine) return undefined;
    const firstLine = humanizeToolErrorSlug(cleanFirstLine, t);
    return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
  }
  if (toolName === 'bg_task_resume') {
    const role =
      typeof meta.role === 'string' && meta.role.trim().length > 0 ? meta.role.trim() : undefined;
    const taskId =
      typeof meta.taskId === 'string' && meta.taskId.trim().length > 0
        ? meta.taskId.trim()
        : undefined;
    if (role || taskId) return role ?? taskId;
  }
  if (toolName === 'propose_safe_delete' || toolName === 'delete_impact_preview') {
    const targetObj =
      meta.target && typeof meta.target === 'object' && !Array.isArray(meta.target)
        ? (meta.target as { kind?: unknown; id?: unknown; label?: unknown })
        : undefined;
    if (targetObj && typeof targetObj.kind === 'string' && typeof targetObj.id === 'string') {
      const label =
        typeof targetObj.label === 'string' && targetObj.label.trim()
          ? targetObj.label.trim()
          : targetObj.id;
      return `${targetObj.kind}:${label}`;
    }
  }
  if (toolName === 'propose_chapter_rollback') {
    if (typeof meta.chapterId === 'string' && meta.chapterId.trim()) {
      return meta.chapterId.trim();
    }
  }
  if (toolName === 'propose_git_restore') {
    const shortOid =
      typeof meta.shortOid === 'string' && meta.shortOid.trim()
        ? meta.shortOid.trim()
        : typeof meta.targetOid === 'string'
          ? meta.targetOid.slice(0, 7)
          : undefined;
    const msg =
      typeof meta.targetMessage === 'string'
        ? meta.targetMessage.split(/\r?\n/)[0]?.trim()
        : undefined;
    if (shortOid && msg) return `${shortOid} · ${msg.length > 36 ? `${msg.slice(0, 36)}…` : msg}`;
    if (shortOid) return shortOid;
  }
  if (toolName === 'git_create_checkpoint') {
    const oid =
      typeof meta.oid === 'string' && meta.oid.length >= 7 ? meta.oid.slice(0, 7) : undefined;
    const msg =
      typeof meta.message === 'string' ? meta.message.split(/\r?\n/)[0]?.trim() : undefined;
    if (oid && msg) return `${oid} · ${msg.length > 36 ? `${msg.slice(0, 36)}…` : msg}`;
    if (oid) return oid;
  }
  if (
    toolName === 'world_table_define' ||
    toolName === 'world_table_mutate' ||
    toolName === 'query_world_tables'
  ) {
    if (typeof meta.tableId === 'string' && meta.tableId.trim()) return meta.tableId.trim();
  }
  if (toolName === 'relationship_graph_update') {
    if (typeof meta.nodeCount === 'number' && typeof meta.edgeCount === 'number') {
      return `${meta.nodeCount} nodes · ${meta.edgeCount} edges`;
    }
  }
  if (toolName === 'card_schema_update') {
    if (typeof meta.appliedCount === 'number') return `${meta.appliedCount}`;
  }
  if (toolName === 'wiki_search' || toolName === 'web_search') {
    const rawQuery = typeof meta.query === 'string' ? meta.query.trim() : '';
    const shortQuery = rawQuery.length > 36 ? `${rawQuery.slice(0, 36)}…` : rawQuery;
    const count =
      typeof meta.count === 'number' && Number.isFinite(meta.count) ? meta.count : undefined;
    if (shortQuery && count !== undefined) {
      if (t) {
        const key = 'agent.toolSummarySearchQueryCount';
        const formatted = t(key, { query: shortQuery, count });
        if (formatted !== key) return formatted;
      }
      return `"${shortQuery}" · ${count}`;
    }
    if (shortQuery) {
      return `"${shortQuery}"`;
    }
    if (count !== undefined) {
      if (t) {
        const key = 'agent.toolSummarySearchCount';
        const formatted = t(key, { count });
        if (formatted !== key) return formatted;
      }
      return String(count);
    }
  }
  if (toolName === 'web_fetch') {
    const rawUrl =
      typeof meta.finalUrl === 'string' && meta.finalUrl.trim().length > 0
        ? meta.finalUrl
        : typeof meta.url === 'string' && meta.url.trim().length > 0
          ? meta.url
          : '';
    if (rawUrl) {
      const formatted = formatWebFetchUrlSummary(rawUrl);
      if (formatted) return formatted;
    }
  }
  if (toolName === 'write_chapter') {
    const summary = isChapterRunSummaryLike(meta.summary) ? meta.summary : undefined;
    if (summary) {
      const dataObj =
        meta.data && typeof meta.data === 'object' && !Array.isArray(meta.data)
          ? (meta.data as { chapterId?: unknown })
          : undefined;
      const chapterId =
        typeof dataObj?.chapterId === 'string'
          ? dataObj.chapterId
          : typeof meta.chapterId === 'string'
            ? meta.chapterId
            : undefined;
      const verdict =
        summary.reviewVerdict ??
        (typeof summary.routeDecision?.decision === 'string'
          ? summary.routeDecision.decision
          : undefined);
      const words = typeof summary.draftWordCount === 'number' ? summary.draftWordCount : undefined;
      const parts: string[] = [];
      if (chapterId) parts.push(chapterId);
      if (verdict) parts.push(verdict);
      if (words !== undefined) parts.push(`${words} 字`);
      if (parts.length > 0) return parts.join(' · ');
    }
  }
  const basename = (p?: string) => (p ? p.split(/[\\/]/).pop() : undefined);
  const authoredSummary =
    typeof meta.summary === 'string' && meta.summary.length > 0
      ? meta.summary.length > 60
        ? `${meta.summary.slice(0, 60)}…`
        : meta.summary
      : undefined;

  const target =
    authoredSummary ??
    basename(meta.fileName) ??
    basename(meta.filePath) ??
    meta.chapterId ??
    meta.field ??
    meta.perspective ??
    (typeof meta.query === 'string' ? `"${meta.query}"` : undefined);

  if (target) return target;
  if (Array.isArray(meta.paths) && meta.paths.length > 0) return basename(meta.paths[0]);
  if (typeof meta.count === 'number') return String(meta.count);
  if (isToolErrorOutput(result.output) && typeof result.output === 'string') {
    const cleanFirstLine = extractToolOutputFirstLine(result.output);
    if (cleanFirstLine) {
      const humanized = humanizeToolErrorSlug(cleanFirstLine, t);
      if (humanized !== cleanFirstLine) {
        return humanized.length > 60 ? `${humanized.slice(0, 60)}…` : humanized;
      }
    }
  }
  return undefined;
}

/** Parses `[skill:role:dN]` / `[subagent:role:dN]` prefixes prepended to child steps. */
export function parseChildTag(content: string): {
  source: 'skill' | 'subagent';
  role: string;
  depth: number;
  rest: string;
} | null {
  const m = /^\[(skill|subagent):([^\]:]+)(?::d(\d+))?\]\s*/.exec(content);
  if (!m) return null;
  return {
    source: m[1] as 'skill' | 'subagent',
    role: m[2],
    depth: m[3] ? Number(m[3]) : 1,
    rest: content.slice(m[0].length),
  };
}
