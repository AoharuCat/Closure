import path from 'node:path';

const FIELD_TOOL_TARGETS: Readonly<Record<string, string>> = {
  outline_update: 'outline',
  overview_update: 'overview',
  scene_graph_update: 'scene_graph',
  info_release_map_update: 'info_release_map',
  emotion_curve_update: 'emotion_curve',
  promise_ledger_update: 'promise_registry',
  arc_ledger_update: 'arc_registry',
  growth_curve_update: 'growth_curve',
  pacing_curve_update: 'pacing_curve',
  episode_outlines_update: 'episode_outlines',
  creative_brief_update: 'creative_brief',
  creative_preferences_update: 'creative_preferences',
  asset_cards_update: 'asset_cards',
  story_decisions_update: 'story_decisions',
  relationship_graph_update: 'relationship_graph',
  relationship_graph_apply: 'relationship_graph',
  relationship_graph_undo: 'relationship_graph',
  relationship_graph_layout: 'relationship_graph',
};

const FIXED_TOOL_RESOURCES: Readonly<Record<string, string>> = {
  configure_writing_style_and_rules: 'file:settings/writing-rules.json',
  card_schema_update: 'file:.closure/setting/card-schema.yaml',
  memory_update: 'file:story-memory.yaml',
  atlas_edit: 'file:maps/atlas.json',
  atlas_operation: 'file:maps/atlas.json',
  atlas_sync_apply: 'file:maps/atlas.json',
  start_batch: 'batch:state',
  end_batch: 'batch:state',
  video_fetch_evidence: 'file:materials',
  promote_research_cache: 'file:materials',
  git_commit: 'git:project',
  git_create_checkpoint: 'git:project',
  author_profile_update: 'profile:author',
  record_author_opinion: 'derived:hindsight:author-opinions',
  studio_prompt_edit: 'derived:visual-studio:live-draft',
  generate_image: 'derived:generate_image',
  edit_image: 'derived:edit_image',
  screenwriting_blueprint_commit: 'field:scene_graph',
};

function trimStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asRec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => v.length > 0))];
}

function deriveToolSemanticResources(
  toolId: string,
  rec: Record<string, unknown>,
): string[] | undefined {
  const fixedField = FIELD_TOOL_TARGETS[toolId];
  if (fixedField) return [`field:${fixedField}`];
  const fixedRes = FIXED_TOOL_RESOURCES[toolId];
  if (fixedRes) return [fixedRes];

  if (toolId === 'media_transcribe') {
    const ref = trimStr(rec.materialId) ?? trimStr(rec.filePath) ?? 'source';
    return [`media:transcribe:${ref}`];
  }
  if (toolId === 'dismiss_stale_fields') {
    if (Array.isArray(rec.fields)) {
      const fields = unique(
        rec.fields
          .map((item) => trimStr(item))
          .filter((item): item is string => item !== undefined)
          .map((id) => `field:${id}`),
      );
      if (fields.length > 0) return fields;
    }
    return ['field:stale_metadata'];
  }
  if (toolId === 'genre_contract_update') {
    const targets: string[] = [];
    if (rec.genre_tags !== undefined || rec.commitments !== undefined) {
      targets.push('field:creative_brief');
    }
    if (rec.world_constitution !== undefined || rec.world_guardrails !== undefined) {
      targets.push('field:world_setting');
    }
    return targets.length > 0 ? targets : ['field:creative_brief'];
  }
  if (
    toolId === 'chapter_write' ||
    toolId === 'rewrite_passage' ||
    toolId === 'run_audit_rescue' ||
    toolId === 'accept_chapter_candidate'
  ) {
    const ch = trimStr(rec.chapterId)?.replace(/\.md$/i, '');
    if (ch) return [`chapter:${ch}`];
  }
  if (toolId === 'sync_chapter_state') {
    const ch = trimStr(rec.chapterId)?.replace(/\.md$/i, '');
    if (ch) return [`chapter:${ch}`];
    const ep = trimStr(rec.episodeId);
    return [ep ? `derived:${ep}` : 'derived:stale-chapters'];
  }
  if (toolId === 'setting_md_update') {
    const ref = trimStr(rec.settingId) ?? trimStr(rec.title) ?? trimStr(rec.category) ?? 'doc';
    return [`setting:${ref}`];
  }
  if (toolId === 'world_table_define') {
    const schemaRec = asRec(rec.schema);
    const defRec = asRec(rec.tableDef);
    const tableId = trimStr(schemaRec.tableId) ?? trimStr(defRec.tableId) ?? trimStr(rec.tableId);
    return [`derived:world-table:${tableId ?? 'default'}`];
  }
  if (toolId === 'world_table_mutate') {
    const tableId = trimStr(rec.tableId) ?? 'default';
    return [`derived:world-table:${tableId}`];
  }
  if (toolId === 'safe_entity_rename') {
    if (rec.action === 'undo') {
      return [`derived:entity-rename-undo:${trimStr(rec.patchId) ?? 'undo'}`];
    }
    return [`derived:entity-rename:${trimStr(rec.entityId) ?? 'entity'}`];
  }
  if (toolId === 'draw_variants') {
    const ch = trimStr(rec.chapterId)?.replace(/\.md$/i, '');
    if (ch) return [`chapter:${ch}`];
    return [`derived:draw-variants:${trimStr(rec.drawSessionId) ?? 'session'}`];
  }
  if (toolId === 'build_world_snapshot') {
    return [`derived:world-snapshot:${trimStr(rec.projection) ?? 'state'}`];
  }
  if (toolId === 'save_craft_doc') {
    const ref = trimStr(rec.filename) ?? trimStr(rec.title) ?? 'untitled';
    return [`profile:craft-kb:${ref.replace(/\.md$/i, '')}`];
  }
  if (toolId === 'story_sync_apply') {
    const targets: string[] = [];
    if (Array.isArray(rec.patches)) {
      for (const p of rec.patches) {
        const f = trimStr(asRec(p).field);
        if (f) targets.push(`field:${f}`);
      }
    }
    if (Array.isArray(rec.settingMdPatches)) {
      for (const p of rec.settingMdPatches) {
        const s = trimStr(asRec(p).settingId);
        if (s) targets.push(`setting:${s}`);
      }
    }
    return targets.length > 0 ? unique(targets) : ['derived:story_sync'];
  }
  if (
    toolId === 'deep_inquiry_apply' ||
    toolId === 'deep_inquiry_merge' ||
    toolId === 'deep_inquiry_discard_branch'
  ) {
    const runId = trimStr(rec.runId) ?? 'run';
    return toolId === 'deep_inquiry_apply'
      ? [`derived:deep-inquiry:${runId}`]
      : [`derived:deep-inquiry:${runId}`, 'git:project'];
  }
  if (toolId === 'record_arc_audit') {
    const arcRef = trimStr(asRec(rec.result).arcRef) ?? trimStr(rec.arcRef) ?? 'arc';
    return [`derived:arc-audit:${arcRef}`];
  }
  if (
    toolId === 'write_world_events' ||
    toolId === 'amend_world_state' ||
    toolId === 'materialize_chapter_summary' ||
    toolId === 'record_episode_mentions' ||
    toolId === 'degrade_episode_mentions' ||
    toolId === 'feedback_ledger_write'
  ) {
    const ep =
      trimStr(rec.episodeId) ??
      trimStr(rec.episode_id) ??
      trimStr(asRec(rec.generation).episodeId) ??
      trimStr(asRec(rec.slice).episodeId) ??
      trimStr(asRec(rec.slice).id);
    return [`derived:${ep ?? toolId}`];
  }

  const genericEp = trimStr(rec.episodeId) ?? trimStr(rec.episode_id);
  if (genericEp) return [`derived:${genericEp}`];
  return undefined;
}

/**
 * Derives fine-grained resource lock keys for durable gateway claims so an isolated
 * failure in one tool/domain never poisons unrelated writes via coarse `mutation:<projectId>`.
 */
export function deriveTargetResources(
  projectId: string,
  canonicalRoot: string,
  params: unknown,
  toolId?: string,
  normalizeFileKey: (absPath: string) => string = (p) => path.resolve(p),
): string[] {
  const rec = asRec(params);
  const rawPath = trimStr(rec.path) ?? trimStr(rec.filePath) ?? trimStr(rec.targetPath);
  if (rawPath) {
    const resolved = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(canonicalRoot, rawPath);
    return [`file:${normalizeFileKey(resolved)}`];
  }
  if (toolId) {
    const semantic = deriveToolSemanticResources(toolId, rec);
    if (semantic && semantic.length > 0) return semantic;
  }
  return [`mutation:${projectId}`];
}
