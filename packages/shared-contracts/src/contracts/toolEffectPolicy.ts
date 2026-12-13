/**
 * Single source of truth for conditional read-only tool invocation submodes.
 *
 * Boundary invariants:
 * - Zero Node.js built-ins and zero runtime Zod dependency.
 * - Consumed jointly by agent gateway (`resolvePersistingEffects`) and shell
 *   dispatcher (`toolExecution.ts`) so read-only submodes of dual-mode tools
 *   never acquire durable write locks or touch `closure_pi_gateway_*`.
 */

function asRecord(params: unknown): Record<string, unknown> {
  return params && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

export const CONDITIONAL_READONLY_TOOL_IDS: ReadonlySet<string> = new Set([
  'configure_writing_style_and_rules',
  'safe_entity_rename',
  'draw_variants',
  'world_table_mutate',
  'build_world_snapshot',
  'run_audit_rescue',
  'research_media_candidate',
]);

/**
 * Returns `true` when an invocation of a dual-mode (read/write) tool runs in a
 * strictly read-only submode that performs zero disk/DB/external mutations.
 */
export function isConditionalReadonlyToolInvocation(toolId: string, params: unknown): boolean {
  const rec = asRecord(params);
  switch (toolId) {
    case 'configure_writing_style_and_rules':
      return rec.action === 'list_presets';
    case 'safe_entity_rename':
      return rec.action === 'preview';
    case 'draw_variants':
      return rec.action === 'inspect';
    case 'world_table_mutate':
      return rec.dryRun === true;
    case 'build_world_snapshot':
      return rec.readOnly === true;
    case 'run_audit_rescue':
      return rec.applyToChapter !== true && rec.saveSnapshot !== true;
    case 'research_media_candidate':
      return rec.candidates === undefined;
    default:
      return false;
  }
}
