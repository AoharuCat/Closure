const MODE_ALIASES: Record<string, string> = {
  arcs: 'arc',
  promises: 'promise',
  episode_outline: 'episodes',
  episode_outlines: 'episodes',
  story_decisions: 'decisions',
  full_chapter: 'full_text',
  chapter: 'full_text',
  summary: 'summaries',
  material_list: 'materials_list',
  material_read: 'materials_read',
  material_search: 'materials_search',
  relations_graph: 'relationship_graph',
  rules: 'writing_rules',
  sim: 'world_sim',
  impact: 'impacts',
  cognition_map: 'cognition_graph',
  feedback: 'feedback_ledger',
  emotion: 'emotion_curve',
  growth: 'growth_curve',
  pacing: 'pacing_curve',
};

const FALLBACK_MODE_KEYS: Record<string, string> = {
  // recall_story
  search: 'agent.toolMode.recall_story_search',
  search_default: 'agent.toolMode.recall_story_search_default',
  expand: 'agent.toolMode.recall_story_expand',
  catalog: 'agent.toolMode.recall_story_catalog',
  entry: 'agent.toolMode.recall_story_entry',
  entries: 'agent.toolMode.recall_story_entries',
  relations: 'agent.toolMode.recall_story_relations',
  relationship_graph: 'agent.toolMode.recall_story_relationship_graph',
  mentions: 'agent.toolMode.recall_story_mentions',
  memory: 'agent.toolMode.recall_story_memory',
  materials_list: 'agent.toolMode.recall_story_materials_list',
  materials_read: 'agent.toolMode.recall_story_materials_read',
  materials_search: 'agent.toolMode.recall_story_materials_search',
  chapter_archive: 'agent.toolMode.recall_story_chapter_archive',
  sessions: 'agent.toolMode.recall_story_sessions',
  // read_chapters
  list: 'agent.toolMode.read_chapters_list',
  summaries: 'agent.toolMode.read_chapters_summaries',
  full_text: 'agent.toolMode.read_chapters_full_text',
  // inspect_world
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
  // inspect_plot
  bundle: 'agent.toolMode.inspect_plot_bundle',
  overview: 'agent.toolMode.inspect_plot_overview',
  outline: 'agent.toolMode.inspect_plot_outline',
  episodes: 'agent.toolMode.inspect_plot_episodes',
  decisions: 'agent.toolMode.inspect_plot_decisions',
  scene_graph: 'agent.toolMode.inspect_plot_scene_graph',
  promise: 'agent.toolMode.inspect_plot_promise',
  arc: 'agent.toolMode.inspect_plot_arc',
  emotion_curve: 'agent.toolMode.inspect_plot_emotion_curve',
  growth_curve: 'agent.toolMode.inspect_plot_growth_curve',
  pacing_curve: 'agent.toolMode.inspect_plot_pacing_curve',
  feedback_ledger: 'agent.toolMode.inspect_plot_feedback_ledger',
  // inspect_atlas
  capabilities: 'agent.toolMode.inspect_atlas_capabilities',
  read: 'agent.toolMode.inspect_atlas_read',
  scene_readback: 'agent.toolMode.inspect_atlas_scene_readback',
  route: 'agent.toolMode.inspect_atlas_route',
  check: 'agent.toolMode.inspect_atlas_check',
  // search_craft
  all: 'agent.toolMode.search_craft_all',
  craft: 'agent.toolMode.search_craft_craft',
  terms: 'agent.toolMode.search_craft_terms',
  canon: 'agent.toolMode.search_craft_canon',
};

const PRIORITY_ARG_KEYS = [
  'query',
  'episodeId',
  'subjectId',
  'chapterId',
  'entryId',
  'title',
  'name',
  'topic',
  'target',
  'path',
  'id',
  'kind',
  'section',
  'from',
  'to',
] as const;

function resolveToolModeLabel(
  toolName: string,
  rawMode: string,
  t: (key: string) => string,
): string {
  const normalized = rawMode.trim().toLowerCase().replace(/\s+/g, '_');
  const canonical = Object.hasOwn(MODE_ALIASES, normalized) ? MODE_ALIASES[normalized] : normalized;
  const fallbackNorm = Object.hasOwn(FALLBACK_MODE_KEYS, normalized)
    ? FALLBACK_MODE_KEYS[normalized]
    : undefined;
  const fallbackCanonical = Object.hasOwn(FALLBACK_MODE_KEYS, canonical)
    ? FALLBACK_MODE_KEYS[canonical]
    : undefined;
  const candidates = [
    `agent.toolMode.${toolName}_${normalized}`,
    `agent.toolMode.${toolName}_${canonical}`,
    `agent.tool.${toolName}_${normalized}`,
    `agent.tool.${toolName}_${canonical}`,
    ...(fallbackNorm ? [fallbackNorm] : []),
    ...(fallbackCanonical ? [fallbackCanonical] : []),
  ];
  for (const key of candidates) {
    const resolved = t(key);
    if (resolved !== key) return resolved;
  }
  return rawMode.trim().replace(/_/g, ' ');
}

function formatArgValue(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    const s = String(v).trim();
    if (!s) return null;
    return s.length > 40 ? `${s.slice(0, 40)}…` : s;
  }
  if (Array.isArray(v) && v.length > 0) {
    const items = v.slice(0, 3).map(String).join('、');
    const joined = v.length > 3 ? `${items}…` : items;
    return joined.length > 40 ? `${joined.slice(0, 40)}…` : joined;
  }
  return null;
}

/** Formats chain tool-call input summaries into plain readable text without raw JSON braces. */
export function formatChainToolInputSummary(
  toolName: string,
  raw: string,
  t: (key: string) => string,
): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return trimmed;
  const obj = parsed as Record<string, unknown>;
  const parts: string[] = [];
  const seenKeys = new Set<string>(['mode']);
  if (typeof obj.mode === 'string' && obj.mode.trim()) {
    parts.push(resolveToolModeLabel(toolName, obj.mode, t));
  }
  for (const key of PRIORITY_ARG_KEYS) {
    if (seenKeys.has(key) || !(key in obj)) continue;
    const formatted = formatArgValue(obj[key]);
    if (!formatted) continue;
    seenKeys.add(key);
    parts.push(formatted);
    if (parts.length >= 3) break;
  }
  if (parts.length < 3) {
    for (const [k, v] of Object.entries(obj)) {
      if (seenKeys.has(k)) continue;
      const formatted = formatArgValue(v);
      if (!formatted) continue;
      parts.push(formatted);
      if (parts.length >= 3) break;
    }
  }
  return parts.join(' · ');
}
