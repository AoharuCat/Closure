import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  DEEP_INQUIRY_COMMAND_TOOL_IDS,
  type CliTurnInput,
  type PiNativeToolSpec,
  type ResolvedModel,
  type ThinkingControl,
} from '@closure/shared-contracts';
import { classifyTool } from '@closure/desktop-agent';

/**
 * AGY ACP compaction recent-history UTF-8 byte cap (intersected with stock
 * `keepRecentTokens = 20_000` in `pi-durable` `selectCut`).
 *
 * Chinese UTF-8 takes 3 B/char (~10.5 B per estimated token at 3.5 chars/token),
 * so keeping 20,000 tokens retains ~140–210 KB and immediately collides with
 * AGY's 180 KB cold-rebuild ceiling. Capping AGY ACP at 52,000 UTF-8 bytes
 * preserves a full max-size 50 KiB tool result + active user message while
 * leaving ample headroom below 180 KB; non-AGY providers keep `undefined`.
 */
export const AGY_COMPACTION_KEEP_RECENT_BYTES = 52_000;
export const AGY_COMPACTION_BACKGROUND_THRESHOLD_BYTES = 260_000;
export const AGY_COMPACTION_BLOCKING_THRESHOLD_BYTES = 440_000;
export const AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES = 130_000;

interface AgyCompactionTargetDeps {
  readonly getActiveProtocol: (conversationId: string) => string | undefined;
  readonly resolveModelRef: (ref: {
    readonly keyId: string;
    readonly modelId: string;
  }) => Pick<ResolvedModel, 'protocol'> | undefined;
  readonly realKeyIdOf: (provider: string) => string;
}

function isAgyCompactionTarget(
  deps: AgyCompactionTargetDeps,
  info: {
    readonly conversationId: unknown;
    readonly model: { readonly provider: string; readonly modelId: string };
  },
): boolean {
  try {
    const resolved = deps.resolveModelRef({
      keyId: deps.realKeyIdOf(info.model.provider),
      modelId: info.model.modelId,
    });
    if (resolved !== undefined) {
      return resolved.protocol === 'antigravity-cli';
    }
  } catch {
    // Fall back to active conversation protocol when model ref resolution fails.
  }
  return deps.getActiveProtocol(String(info.conversationId)) === 'antigravity-cli';
}

export function createAgyCompactionKeepRecentBytesResolver(
  deps: AgyCompactionTargetDeps,
): (info: {
  readonly conversationId: unknown;
  readonly model: { readonly provider: string; readonly modelId: string };
}) => number | undefined {
  return (info) =>
    isAgyCompactionTarget(deps, info) ? AGY_COMPACTION_KEEP_RECENT_BYTES : undefined;
}

export function createAgyCompactionSettings(
  externalTurns: ReadonlyMap<string, { readonly protocol: string }>,
  resolveModelRef: (ref: {
    readonly keyId: string;
    readonly modelId: string;
  }) => Pick<ResolvedModel, 'protocol'> | undefined,
  realKeyIdOf: (provider: string) => string,
) {
  const deps: AgyCompactionTargetDeps = {
    getActiveProtocol: (id) => externalTurns.get(id)?.protocol,
    resolveModelRef,
    realKeyIdOf,
  };
  return {
    steeringMode: 'all' as const,
    compaction: {
      resolveKeepRecentBytes: createAgyCompactionKeepRecentBytesResolver(deps),
      resolveThresholdBytes: (info: {
        readonly conversationId: unknown;
        readonly model: { readonly provider: string; readonly modelId: string };
      }) =>
        isAgyCompactionTarget(deps, info)
          ? {
              backgroundBytes: AGY_COMPACTION_BACKGROUND_THRESHOLD_BYTES,
              blockingBytes: AGY_COMPACTION_BLOCKING_THRESHOLD_BYTES,
            }
          : undefined,
      resolveMaxSummaryPromptBytes: (info: {
        readonly conversationId: unknown;
        readonly model: { readonly provider: string; readonly modelId: string };
      }) =>
        isAgyCompactionTarget(deps, info) ? AGY_COMPACTION_MAX_SUMMARY_PROMPT_BYTES : undefined,
    },
  };
}

export function normalizeAcpPathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function acpSha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function canonicalizeAcpJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeAcpJsonValue(item)));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeAcpJsonValue(entry);
    }
  }
  return sorted;
}

export function canonicalAcpStringify(value: unknown): string {
  return JSON.stringify(canonicalizeAcpJsonValue(value));
}

export interface AcpSessionConfigSignatureInput {
  readonly modelId: string;
  readonly thinking?: ThinkingControl;
  readonly generationThinking?: ThinkingControl;
  readonly system: string;
  readonly tools: readonly PiNativeToolSpec[];
  readonly mode: CliTurnInput['mode'];
  readonly outputSchema?: unknown;
  readonly jsonCompletionAllowance?: CliTurnInput['jsonCompletionAllowance'];
  readonly markdownOutputAllocation?: CliTurnInput['markdownOutputAllocation'];
  readonly cwd: string;
}

/**
 * Explicit fail-closed allowlist of non-destructive read/proposal/discussion tools
 * whose temporary hiding (e.g. by a single-turn `skill()` overlay's `allowed-tools`)
 * does NOT weaken `AgentCapabilityMode` or expose privileged write capabilities.
 * Removing any tool outside this set (all write/diff/dangerous/branch/unknown tools)
 * always forces a fail-closed ACP session rebuild.
 */
const ACP_NON_SECURITY_SHRINK_ALLOWED_REMOVALS: ReadonlySet<string> = new Set([
  'recall_story',
  'read_chapters',
  'inspect_world',
  'inspect_plot',
  'inspect_atlas',
  'search_craft',
  'discover_tools',
  'query_app_help',
  'end_methodology',
  'present_result',
  'skill',
  'skill_resource_list',
  'skill_resource_read',
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'analyze_image',
  'dispatch_researcher',
  'request_deep_research',
  'consult_plot_council',
  'query_world_tables',
  'card_schema_read',
  'card_board_dispatch',
  'card_board_consult',
  'workbench_read',
  'workbench_read_discussion',
  'workbench_read_draft',
  'workbench_discover_drafts',
  'deep_inquiry_read',
  'deep_reading_read',
  'assess_visual_opportunities',
  'propose_visual_generation',
  'propose_safe_delete',
  'propose_chapter_rollback',
  'propose_git_restore',
  'delete_impact_preview',
  'review_existing_chapter',
  'set_participation_gear',
  'workbench_plan_discussion',
  'dispatch_council_member',
]);

/**
 * Tools forbidden in `readonly` mode (mirrors `READONLY_FORBIDDEN_TOOLS` in toolPolicy).
 * Removing any of these is only allowed without rebuild if the remaining active tool set
 * still proves a non-`readonly` mode (e.g. `discussion`/`suggest`/`execution`/`auto`).
 */
const ACP_READONLY_FORBIDDEN_MARKER_TOOLS: ReadonlySet<string> = new Set([
  'deep_inquiry_start',
  'deep_reading_start',
  ...DEEP_INQUIRY_COMMAND_TOOL_IDS,
  'propose_visual_generation',
  'set_participation_gear',
  'screenwriting_blueprint_commit',
  'record_author_opinion',
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
]);

function isNonReadonlyModeProofTool(toolId: string): boolean {
  return ACP_READONLY_FORBIDDEN_MARKER_TOOLS.has(toolId) || classifyTool(toolId) !== 'read';
}

function canonicalToolSignature(tool: PiNativeToolSpec): string {
  return canonicalAcpStringify({
    id: tool.id,
    description: tool.description,
    parametersJson: tool.parametersJson,
  });
}

export function areAcpToolFacesEqual(
  left: readonly PiNativeToolSpec[],
  right: readonly PiNativeToolSpec[],
): boolean {
  if (left.length !== right.length) return false;
  const leftMap = new Map(left.map((tool) => [tool.id, canonicalToolSignature(tool)]));
  if (leftMap.size !== left.length) return false;
  const seenRight = new Set<string>();
  for (const tool of right) {
    if (seenRight.has(tool.id) || leftMap.get(tool.id) !== canonicalToolSignature(tool)) {
      return false;
    }
    seenRight.add(tool.id);
  }
  return seenRight.size === right.length;
}

/**
 * Returns true ONLY when `nextTools` is a non-empty strict subset of `exposedTools`
 * with identical retained definitions, zero added tools, every removed tool explicitly
 * in the non-security allowlist, and no `AgentCapabilityMode` downgrade into `readonly`.
 * Callers must still enforce `nextTools` strictly at the permission/dispatch layer.
 */
export function isSafeNonSecurityToolShrink(
  exposedTools: readonly PiNativeToolSpec[],
  nextTools: readonly PiNativeToolSpec[],
): boolean {
  if (exposedTools.length === 0 || nextTools.length === 0) return false;
  if (nextTools.length >= exposedTools.length) return false;

  const exposedMap = new Map<string, string>();
  for (const tool of exposedTools) {
    exposedMap.set(tool.id, canonicalToolSignature(tool));
  }
  if (exposedMap.size !== exposedTools.length) return false;
  const nextIds = new Set<string>();
  for (const tool of nextTools) {
    const exposedSig = exposedMap.get(tool.id);
    if (exposedSig === undefined || exposedSig !== canonicalToolSignature(tool)) {
      return false;
    }
    nextIds.add(tool.id);
  }
  if (nextIds.size !== nextTools.length) return false;

  let removedAnyReadonlyForbidden = false;
  let removedCount = 0;
  for (const tool of exposedTools) {
    if (nextIds.has(tool.id)) continue;
    removedCount++;
    if (
      !ACP_NON_SECURITY_SHRINK_ALLOWED_REMOVALS.has(tool.id) ||
      classifyTool(tool.id) !== 'read'
    ) {
      return false;
    }
    if (ACP_READONLY_FORBIDDEN_MARKER_TOOLS.has(tool.id)) {
      removedAnyReadonlyForbidden = true;
    }
  }
  if (removedCount === 0) return false;

  if (removedAnyReadonlyForbidden) {
    const stillNonReadonly = nextTools.some((tool) => isNonReadonlyModeProofTool(tool.id));
    if (!stillNonReadonly) return false;
  }

  return true;
}

export function computeAcpSessionBaseConfigSignature(
  input: Omit<AcpSessionConfigSignatureInput, 'tools'>,
): string {
  const outputSchemaJson =
    input.outputSchema !== undefined ? canonicalAcpStringify(input.outputSchema) : null;
  const payload = {
    modelId: input.modelId,
    thinking: {
      input: input.thinking ?? null,
      generation: input.generationThinking ?? null,
    },
    system: input.system,
    mode: input.mode,
    outputSchemaJson,
    jsonCompletionAllowance: input.jsonCompletionAllowance ?? null,
    markdownOutputAllocation: input.markdownOutputAllocation ?? null,
    cwd: normalizeAcpPathKey(input.cwd),
  };
  return acpSha256Hex(canonicalAcpStringify(payload));
}

export function computeAcpSessionConfigSignature(input: AcpSessionConfigSignatureInput): string {
  const canonicalToolsJson = canonicalAcpStringify(
    input.tools.map((tool) => ({
      id: tool.id,
      description: tool.description,
      parametersJson: tool.parametersJson,
    })),
  );
  const outputSchemaJson =
    input.outputSchema !== undefined ? canonicalAcpStringify(input.outputSchema) : null;
  const payload = {
    modelId: input.modelId,
    thinking: {
      input: input.thinking ?? null,
      generation: input.generationThinking ?? null,
    },
    system: input.system,
    canonicalToolsJson,
    mode: input.mode,
    outputSchemaJson,
    jsonCompletionAllowance: input.jsonCompletionAllowance ?? null,
    markdownOutputAllocation: input.markdownOutputAllocation ?? null,
    cwd: normalizeAcpPathKey(input.cwd),
  };
  return acpSha256Hex(canonicalAcpStringify(payload));
}
