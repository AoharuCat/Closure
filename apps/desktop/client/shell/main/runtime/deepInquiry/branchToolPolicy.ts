export const SHADOW_BRANCH_LEVEL1_SET = new Set<string>(
  'recall_story read_chapters inspect_world inspect_plot inspect_atlas search_craft discover_tools skill skill_resource_list skill_resource_read parse_document analyze_image query_world_tables card_schema_read web_search wiki_search wiki_read web_fetch render_page workbench_read_draft workbench_discover_drafts'.split(
    ' ',
  ),
);

export const BRANCH_READONLY_TOOLS = new Set<string>([
  ...SHADOW_BRANCH_LEVEL1_SET,
  ...'workbench_read workbench_read_discussion query_app_help list_stale_fields delete_impact_preview'.split(
    ' ',
  ),
]);

export const DOMAIN_RULES = [
  [
    'cocreation',
    /^(draw_variants|safe_entity_rename|card_board_|deep_inquiry_|workbench_plan_discussion|dispatch_council_member|consult_plot_council)/,
  ],
  ['atlas', /^atlas_/],
  ['visual_media', /(visual|image|media_|video_fetch|studio_prompt_edit)/],
  [
    'research',
    /^(web_|wiki_|browser_|render_page|parse_document|dispatch_researcher|request_deep_research|research_|promote_research_cache)/,
  ],
  [
    'writing',
    /^(chapter_|rewrite_passage|sync_chapter_state|review_existing_chapter|run_audit_rescue|configure_writing_style|request_style_input|dispatch_style_analyzer|start_batch|batch_status|end_batch|set_participation_gear|materialize_chapter_summary|record_episode_mentions|degrade_episode_mentions|save_craft_doc|record_author_opinion)/,
  ],
  [
    'plot_structure',
    /^(outline_|overview_|episode_outlines_|scene_graph_|promise_ledger_|arc_ledger_|growth_curve_|pacing_curve_|emotion_curve_|story_decisions_|genre_contract_|creative_brief_|creative_preferences_|review_episode_batch|dispatch_story_planner|dispatch_episode_planner|feedback_ledger_|screenwriting_blueprint_commit)/,
  ],
  [
    'world_settings',
    /^(asset_cards_|setting_md_|card_schema_|relationship_graph_|world_table_|write_world_events|amend_world_state|request_world_amendment|info_release_map_|story_sync_apply|memory_update|list_stale_fields|dismiss_stale_fields|author_profile_update|query_world_tables|card_schema_read)/,
  ],
  [
    'workflow_git',
    /^(git_|propose_|delete_impact_preview|write_file|skill|end_methodology|spawn_agent|bg_task|workbench_|query_app_help)/,
  ],
] as const;

export type ShadowDisclosureDomain = (typeof DOMAIN_RULES)[number][0];
