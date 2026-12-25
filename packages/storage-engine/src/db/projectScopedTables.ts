export type ProjectScopedCleanupStrategy =
  | 'project_id'
  | 'optional_project_id'
  | 'task_asset_refs'
  | 'setting_link_document'
  | 'vector_payload'
  | 'entry_vec'
  | 'decon_job_child'
  | 'decon_material_ref'
  | 'craft_distill_material'
  | 'source_observation'
  | 'nwm_generation_child';

export interface ProjectScopedSqliteTableSpec {
  readonly table: string;
  readonly strategy: ProjectScopedCleanupStrategy;
}

/**
 * 权威项目级派生 SQLite 表清单（子表优先 / 外键安全顺序，单一真源，M-P0-07 + M-P0-05 + W2A + Wave 2C）：
 * 涵盖 `projects.db` 与单项目 `<projectDir>/.closure/workspace.sqlite` 中全部项目级派生表
 * （含原 `project.sqlite`、`hindsight.sqlite`、`inquiry/inquiry.sqlite` 合并表）。
 */
export const PROJECT_SCOPED_SQLITE_TABLES: readonly ProjectScopedSqliteTableSpec[] = Object.freeze([
  // 1. Tasks & Assets (child-first)
  { table: 'task_asset_refs', strategy: 'task_asset_refs' },
  { table: 'tasks', strategy: 'project_id' },
  { table: 'project_assets', strategy: 'project_id' },

  // 2. Closure Retrieval, Setting Links & Vector Projection (children before closure_entry)
  { table: 'closure_setting_link_document', strategy: 'setting_link_document' },
  { table: 'closure_vector_payload', strategy: 'vector_payload' },
  { table: 'entry_vec', strategy: 'entry_vec' },
  { table: 'closure_entry', strategy: 'project_id' },
  { table: 'closure_relation', strategy: 'project_id' },
  { table: 'relation_type', strategy: 'project_id' },
  { table: 'closure_foreshadow', strategy: 'project_id' },

  // 3. World State (child-first: patch -> slice -> subject/checkpoint/generation)
  { table: 'closure_world_patch', strategy: 'project_id' },
  { table: 'closure_world_slice', strategy: 'project_id' },
  { table: 'closure_world_subject', strategy: 'project_id' },
  { table: 'closure_world_checkpoint', strategy: 'project_id' },
  { table: 'closure_world_generation', strategy: 'project_id' },

  // 4. Wave 7 Custom World Tables (child-first: delta -> row -> table)
  { table: 'closure_world_custom_delta', strategy: 'project_id' },
  { table: 'closure_world_custom_row', strategy: 'project_id' },
  { table: 'closure_world_custom_table', strategy: 'project_id' },

  // 5. Wave 9A World Simulation V2 (7 tables, child-first)
  { table: 'closure_world_sim_audit_log', strategy: 'project_id' },
  { table: 'closure_world_sim_atlas_overlay', strategy: 'project_id' },
  { table: 'closure_world_sim_edge', strategy: 'project_id' },
  { table: 'closure_world_sim_ripple', strategy: 'project_id' },
  { table: 'closure_world_sim_patch', strategy: 'project_id' },
  { table: 'closure_world_sim_clock', strategy: 'project_id' },
  { table: 'closure_world_sim_tick', strategy: 'project_id' },

  // 6. Wave 9B Unified Visual Asset Registry (3 tables, child-first)
  { table: 'closure_visual_asset_uses', strategy: 'project_id' },
  { table: 'closure_visual_derivations', strategy: 'project_id' },
  { table: 'closure_visual_assets', strategy: 'project_id' },

  // 7. Chapter Summaries, Feedback Ledger, Mentions
  { table: 'closure_chapter_summary', strategy: 'project_id' },
  { table: 'closure_feedback_ledger', strategy: 'project_id' },
  { table: 'closure_mention_signals', strategy: 'project_id' },
  { table: 'closure_mention', strategy: 'project_id' },

  // 8. Deconstruction (job-keyed children -> job -> material_ref-keyed tables including facts/entity/dictionary)
  { table: 'closure_decon_pass_state', strategy: 'decon_job_child' },
  { table: 'closure_canon_entry', strategy: 'decon_job_child' },
  { table: 'closure_decon_product', strategy: 'decon_job_child' },
  { table: 'closure_decon_report', strategy: 'decon_job_child' },
  { table: 'closure_decon_review', strategy: 'decon_job_child' },
  { table: 'closure_decon_job', strategy: 'decon_material_ref' },
  { table: 'closure_decon_facts', strategy: 'decon_material_ref' },
  { table: 'closure_decon_entity', strategy: 'decon_material_ref' },
  { table: 'closure_decon_entity_override', strategy: 'decon_material_ref' },
  { table: 'closure_decon_dictionary', strategy: 'decon_material_ref' },
  { table: 'closure_decon_source_lock', strategy: 'decon_material_ref' },

  // 9. Project Materials & Craft Distill
  { table: 'closure_craft_distill', strategy: 'craft_distill_material' },
  { table: 'closure_material', strategy: 'project_id' },

  // 10. Source Observations
  { table: 'closure_source_observation', strategy: 'source_observation' },

  // 11. NWM SDK GraphRAG (strict RESTRICT FK order: lease & dependency BEFORE generation & scope)
  { table: 'closure_sdk_nwm_lease', strategy: 'nwm_generation_child' },
  { table: 'closure_sdk_nwm_dependency', strategy: 'nwm_generation_child' },
  { table: 'closure_sdk_nwm_generation', strategy: 'project_id' },
  { table: 'closure_sdk_nwm_scope', strategy: 'project_id' },

  // 12. W2A + W3A + Wave 2C Unified Per-Project Single-DB Tables (<projectDir>/.closure/workspace.sqlite, child-first)
  { table: 'project_story_graph_edges', strategy: 'project_id' },
  { table: 'project_graph_edges', strategy: 'project_id' },
  { table: 'project_graph_nodes', strategy: 'project_id' },
  { table: 'derived_index_chunks', strategy: 'project_id' },
  { table: 'derived_index_files', strategy: 'project_id' },
  { table: 'derived_index_generations', strategy: 'project_id' },
  { table: 'project_setting_links', strategy: 'project_id' },
  { table: 'project_ledger_entries', strategy: 'project_id' },
  { table: 'project_ledger_events', strategy: 'project_id' },
  { table: 'project_chapter_archives', strategy: 'project_id' },
  { table: 'project_temporal_facts', strategy: 'project_id' },
  { table: 'project_knowledge_events', strategy: 'project_id' },
  { table: 'project_foreshadow_items', strategy: 'project_id' },
  { table: 'project_volume_retrospectives', strategy: 'project_id' },
  { table: 'project_depiction_exposure', strategy: 'project_id' },
  { table: 'project_macro_review_chunks', strategy: 'optional_project_id' },
  { table: 'project_macro_reviews', strategy: 'project_id' },
  { table: 'project_visual_configs', strategy: 'project_id' },
  { table: 'chapter_derivation_state', strategy: 'project_id' },
  { table: 'epistemic_belief_vectors', strategy: 'project_id' },
  { table: 'vector_space_aliases', strategy: 'optional_project_id' },
  { table: 'closure_research_cache', strategy: 'project_id' },
  { table: 'closure_research_cache_fts', strategy: 'optional_project_id' },
  { table: 'embedding_cache', strategy: 'optional_project_id' },

  // 12b. Consolidated Project Hindsight Tables (child-first FK order)
  { table: 'hs_memory_vectors', strategy: 'optional_project_id' },
  { table: 'hs_memory_links', strategy: 'optional_project_id' },
  { table: 'hs_directives', strategy: 'optional_project_id' },
  { table: 'hs_memory_units_fts', strategy: 'optional_project_id' },
  { table: 'hs_memory_units', strategy: 'optional_project_id' },
  { table: 'hs_mental_models', strategy: 'optional_project_id' },
  { table: 'hs_retracted_fingerprints', strategy: 'optional_project_id' },

  // 12c. Consolidated DeepInquiry & Reading Tables (child-first FK order)
  { table: 'inquiry_consultations', strategy: 'optional_project_id' },
  { table: 'inquiry_steers', strategy: 'optional_project_id' },
  { table: 'inquiry_sources', strategy: 'optional_project_id' },
  { table: 'inquiry_contradictions', strategy: 'optional_project_id' },
  { table: 'inquiry_divergence_options', strategy: 'optional_project_id' },
  { table: 'inquiry_cards', strategy: 'optional_project_id' },
  { table: 'inquiry_edges', strategy: 'optional_project_id' },
  { table: 'inquiry_paths', strategy: 'optional_project_id' },
  { table: 'inquiry_nodes', strategy: 'optional_project_id' },
  { table: 'inquiry_runs', strategy: 'optional_project_id' },
  { table: 'reading_turns', strategy: 'optional_project_id' },
  { table: 'reading_sessions', strategy: 'optional_project_id' },

  // 12d. Workspace Consolidation Metadata
  { table: 'workspace_source_manifest', strategy: 'optional_project_id' },
  { table: 'workspace_consolidation_meta', strategy: 'project_id' },

  // 13. Optional project-scoped rows in LLM log (machine-global today without project_id; auto-cleans if column exists)
  { table: 'closure_llm_log', strategy: 'optional_project_id' },
]);

/** 显式归类的全局/系统表（不属于单个项目派生面，sqlite_master 覆盖校验白名单）。 */
export const KNOWN_GLOBAL_SQLITE_TABLES: readonly string[] = Object.freeze([
  'projects',
  'project_meta',
  'hs_meta',
  'closure_db_migrations',
  'closure_craft_entry',
  'closure_craft_fts',
  'closure_craft_vec',
  'closure_craft_card',
  'closure_craft_term',
  'closure_craft_merge_review',
  'closure_global_material_chunk',
  'closure_global_material_chunk_fts',
  'closure_global_material_chunk_fts_data',
  'closure_global_material_chunk_fts_idx',
  'closure_global_material_chunk_fts_docsize',
  'closure_global_material_chunk_fts_config',
  'entry_fts',
  'derived_index_chunks_fts',
  'sqlite_sequence',
]);
