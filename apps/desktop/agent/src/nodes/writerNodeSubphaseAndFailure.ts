import { REQUIRED_TOOL_CHECK_KINDS, type RequiredToolCheckSpec } from '@closure/shared-contracts';
import type { SessionMessage } from '../types';

export const REQUIRED_SPEC_TOOL_FAMILIES: Record<RequiredToolCheckSpec, readonly string[]> = {
  world: [
    'inspect_world',
    'query_world_state',
    'query_world_slice',
    'find_world_refs',
    'build_world_snapshot',
  ],
  atlas: [
    'inspect_atlas',
    'atlas_capabilities',
    'atlas_read',
    'atlas_scene_readback',
    'atlas_route',
    'atlas_check',
  ],
  cognition: ['inspect_world', 'query_cognition_graph', 'query_cognition', 'info_release_map_read'],
  promise: ['inspect_plot', 'query_promise'],
};

export const REQUIRED_SPEC_LABELS: Record<RequiredToolCheckSpec, string> = {
  world:
    'world（世界状态/主体迁移/快照：inspect_world(mode="bundle"|"slice"|"state"|"snapshot"|"refs")，兼容 query_world_*）',
  atlas:
    'atlas（空间布局/连通/位置校验：inspect_atlas(mode="scene_readback"|"capabilities"|"read"|"route"|"check")，兼容 atlas_*）',
  cognition:
    'cognition（角色认知边界/信息释放：inspect_world(mode="bundle"|"cognition"|"cognition_graph"|"info_release")，兼容 query_cognition_*）',
  promise: 'promise（伏笔与读者承诺账：inspect_plot(mode="promise"|"bundle")，兼容 query_promise）',
};

export function extractRequiredToolCheckSpecs(chapterBrief: unknown): RequiredToolCheckSpec[] {
  if (!chapterBrief || typeof chapterBrief !== 'object' || Array.isArray(chapterBrief)) return [];
  const raw = (chapterBrief as Record<string, unknown>).requiredToolCheckSpecs;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<RequiredToolCheckSpec>();
  for (const item of raw) {
    if ((REQUIRED_TOOL_CHECK_KINDS as readonly string[]).includes(String(item))) {
      seen.add(item as RequiredToolCheckSpec);
    }
  }
  return [...seen];
}

export type WriterSubphaseLabel =
  'writer-phase1-research' | 'writer-phase1-verify' | 'writer-phase2-drafting';

const REPEATED_HOST_TOOL_ERROR_THRESHOLD = 2;

const DETERMINISTIC_HOST_ERROR_PATTERNS: readonly { token: string; pattern: RegExp }[] = [
  { token: 'atlas-read-budget', pattern: /\batlas-read-budget\b/i },
  { token: 'read-budget', pattern: /\bread-budget\b/i },
  { token: 'SQLITE_BUSY', pattern: /\bSQLITE_BUSY\b/i },
  { token: 'EACCES', pattern: /\bEACCES\b/i },
  { token: 'timeout', pattern: /\b(?:ETIMEDOUT|timeout|timed out)\b/i },
];

type ToolResultEntry = NonNullable<SessionMessage['toolResults']>[number];
type ToolCallEntry = NonNullable<SessionMessage['toolCalls']>[number];

export interface RepeatedHostToolErrorHit {
  spec: RequiredToolCheckSpec;
  toolName: string;
  errorToken: string;
  consecutiveCount: number;
  detail: string;
}

export function createWriterSubphaseEmitter(
  onChainPhase?: (phaseLabel: WriterSubphaseLabel) => void,
): (phaseLabel: WriterSubphaseLabel) => void {
  let lastPhase: WriterSubphaseLabel | undefined;
  return (phaseLabel) => {
    if (!onChainPhase || lastPhase === phaseLabel) return;
    lastPhase = phaseLabel;
    onChainPhase(phaseLabel);
  };
}

export function isToolResultError(tr: ToolResultEntry): boolean {
  if ((tr as { isError?: unknown }).isError === true) return true;
  if (tr.metadata?.ok === false) return true;
  if (typeof tr.output === 'string' && tr.output.startsWith('Error:')) return true;
  return false;
}

export function collectEmpiricalToolErrors(
  messages: readonly SessionMessage[],
): Array<{ toolName: string; detail: string }> {
  const errors: Array<{ toolName: string; detail: string }> = [];
  for (const msg of messages) {
    if (msg.role !== 'tool') continue;
    for (const tr of msg.toolResults ?? []) {
      if (isToolResultError(tr)) {
        errors.push({ toolName: tr.toolName, detail: tr.output || 'metadata.ok=false' });
      }
    }
  }
  return errors;
}

function extractDeterministicHostErrorToken(tr: ToolResultEntry): string | undefined {
  const meta = tr.metadata;
  const haystack = [
    typeof tr.output === 'string' ? tr.output : '',
    typeof meta?.reason === 'string' ? meta.reason : '',
    typeof meta?.code === 'string' ? meta.code : '',
    typeof meta?.error === 'string' ? meta.error : '',
  ]
    .filter(Boolean)
    .join('\n');
  if (!haystack) return undefined;
  for (const entry of DETERMINISTIC_HOST_ERROR_PATTERNS) {
    if (entry.pattern.test(haystack)) return entry.token;
  }
  return undefined;
}

function compactErrorDetail(raw: string): string {
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return 'host tool error';
  return firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine;
}

/**
 * Inspect Phase 1 messages in chronological order to detect a missing required
 * tool dimension whose calls repeatedly hit deterministic host/runtime errors.
 * Only results flagged by `isToolResultError` count so normal prose mentioning
 * words like "timeout" never causes a false fast-fail.
 */
export function detectRepeatedHostToolErrorForMissingSpecs(input: {
  missingSpecs: readonly RequiredToolCheckSpec[];
  messages: readonly SessionMessage[];
  collectSpecsForCall: (toolName: string, rawArgs: string, out: Set<RequiredToolCheckSpec>) => void;
  threshold?: number;
}): RepeatedHostToolErrorHit | undefined {
  const {
    missingSpecs,
    messages,
    collectSpecsForCall,
    threshold = REPEATED_HOST_TOOL_ERROR_THRESHOLD,
  } = input;
  if (missingSpecs.length === 0) return undefined;

  const missingSet = new Set(missingSpecs);
  const callById = new Map<string, ToolCallEntry>();
  const callsByName = new Map<string, ToolCallEntry[]>();
  const usedCalls = new Set<ToolCallEntry>();
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    for (const call of msg.toolCalls ?? []) {
      if (call.id) callById.set(call.id, call);
      const list = callsByName.get(call.name) ?? [];
      list.push(call);
      callsByName.set(call.name, list);
    }
  }

  const resolveMatchedCall = (tr: ToolResultEntry): ToolCallEntry | undefined => {
    if (tr.toolCallId) {
      const direct = callById.get(tr.toolCallId);
      if (direct && !usedCalls.has(direct)) {
        usedCalls.add(direct);
        return direct;
      }
    }
    const candidates = callsByName.get(tr.toolName) ?? [];
    const fallback = candidates.find(
      (call) => !usedCalls.has(call) && (!call.id || !tr.toolCallId || call.id === tr.toolCallId),
    );
    if (fallback) usedCalls.add(fallback);
    return fallback;
  };

  const streaks = new Map<
    RequiredToolCheckSpec,
    { count: number; toolName: string; errorToken: string; detail: string }
  >();
  let hit: RepeatedHostToolErrorHit | undefined;

  for (const msg of messages) {
    if (msg.role !== 'tool') continue;
    for (const tr of msg.toolResults ?? []) {
      const matchedCall = resolveMatchedCall(tr);
      const targetSpecs = new Set<RequiredToolCheckSpec>();
      if (matchedCall) {
        collectSpecsForCall(matchedCall.name, matchedCall.arguments, targetSpecs);
      }
      if (targetSpecs.size === 0) {
        for (const spec of missingSpecs) {
          if (REQUIRED_SPEC_TOOL_FAMILIES[spec].includes(tr.toolName)) targetSpecs.add(spec);
        }
      }
      const relevantSpecs = [...targetSpecs].filter((spec) => missingSet.has(spec));
      if (relevantSpecs.length === 0) continue;

      if (!isToolResultError(tr)) {
        for (const spec of relevantSpecs) streaks.delete(spec);
        continue;
      }
      const token = extractDeterministicHostErrorToken(tr);
      if (!token) {
        for (const spec of relevantSpecs) streaks.delete(spec);
        continue;
      }
      const detail = compactErrorDetail(
        tr.output || (typeof tr.metadata?.reason === 'string' ? tr.metadata.reason : token),
      );
      for (const spec of relevantSpecs) {
        const prev = streaks.get(spec);
        const count = (prev?.count ?? 0) + 1;
        streaks.set(spec, { count, toolName: tr.toolName, errorToken: token, detail });
        if (count >= threshold && (!hit || count > hit.consecutiveCount)) {
          hit = {
            spec,
            toolName: tr.toolName,
            errorToken: token,
            consecutiveCount: count,
            detail,
          };
        }
      }
    }
  }
  return hit;
}

export function formatRepeatedHostErrorMessage(
  hit: RepeatedHostToolErrorHit,
  missingSpecs: readonly RequiredToolCheckSpec[],
): string {
  return `阶段一必查维度（${missingSpecs.join(', ')}）中 ${hit.spec} 连续 ${hit.consecutiveCount} 次触发宿主工具错误（${hit.errorToken} / ${hit.toolName}），已快速拦截停止（readonly_tool_failure：${hit.detail}）`;
}
