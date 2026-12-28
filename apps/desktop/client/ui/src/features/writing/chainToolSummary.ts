const MODE_ALIASES: Record<string, string> = {
  arcs: 'arc',
  promises: 'promise',
  episode_outline: 'episodes',
  episode_outlines: 'episodes',
  story_decisions: 'decisions',
  full_chapter: 'full_text',
  chapter: 'full_text',
  summary: 'summaries',
};

const FALLBACK_MODE_KEYS: Record<string, string> = {
  capabilities: 'agent.toolMode.inspect_atlas_capabilities',
  scene_readback: 'agent.toolMode.inspect_atlas_scene_readback',
  promise: 'agent.toolMode.inspect_plot_promise',
  arc: 'agent.toolMode.inspect_plot_arc',
  decisions: 'agent.toolMode.inspect_plot_decisions',
  episodes: 'agent.toolMode.inspect_plot_episodes',
  bundle: 'agent.toolMode.inspect_plot_bundle',
  list: 'agent.toolMode.read_chapters_list',
  summaries: 'agent.toolMode.read_chapters_summaries',
  full_text: 'agent.toolMode.read_chapters_full_text',
  entries: 'agent.toolMode.recall_story_entries',
};

function resolveToolModeLabel(
  toolName: string,
  rawMode: string,
  t: (key: string) => string,
): string {
  const normalized = rawMode.trim().toLowerCase().replace(/\s+/g, '_');
  const canonical = MODE_ALIASES[normalized] ?? normalized;
  const candidates = [
    `agent.toolMode.${toolName}_${normalized}`,
    `agent.toolMode.${toolName}_${canonical}`,
    `agent.tool.${toolName}_${normalized}`,
    `agent.tool.${toolName}_${canonical}`,
    ...(FALLBACK_MODE_KEYS[canonical] ? [FALLBACK_MODE_KEYS[canonical]] : []),
  ];
  for (const key of candidates) {
    const resolved = t(key);
    if (resolved !== key) return resolved;
  }
  return rawMode.trim().replace(/_/g, ' ');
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
  if (typeof obj.mode === 'string' && obj.mode.trim()) {
    parts.push(resolveToolModeLabel(toolName, obj.mode, t));
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'mode' || v === undefined || v === null || v === '') continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const s = String(v).trim();
      if (s) parts.push(s.length > 40 ? `${s.slice(0, 40)}…` : s);
    } else if (Array.isArray(v) && v.length > 0) {
      const items = v.slice(0, 3).map(String).join('、');
      parts.push(v.length > 3 ? `${items}…` : items);
    }
    if (parts.length >= 3) break;
  }
  return parts.join(' · ');
}
