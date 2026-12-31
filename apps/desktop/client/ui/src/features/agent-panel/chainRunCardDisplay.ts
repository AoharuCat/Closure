import type { ModelConfig, ModelRef } from '@closure/shared-contracts';
import { modelProviderName, modelRouteLabel } from '../../shared/model/modelDisplay';
import {
  isWriterSubphaseLabel,
  resolveChainNodeOrder,
  resolveChainPreparingLabelKey,
  type ChainRunState,
} from '../../shared/store/chainStreamBuffer';
import { nodeDisplayName } from '../writing/chainTimelineView';

const CLI_PROVIDER_RE =
  /^(?:antigravity(?:\s+cli|-cli|-acp)?|agy(?:\s+cli|-cli)?|claude(?:\s+code)?(?:\s+cli|-cli)?|codex(?:\s+cli|-cli)?|chatgpt(?:\s+plan)?)$/i;
const RAW_MODEL_SLUG_RE = /^(?:gemini|claude|gpt|deepseek|qwen|o\d)[a-z0-9._-]*$/i;

function humanizeModelSlug(modelId: string): string {
  const trimmed = modelId.trim();
  if (!RAW_MODEL_SLUG_RE.test(trimmed)) return trimmed;
  return trimmed
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      if (/^\d+(?:\.\d+)*$/.test(part)) return part;
      if (/^gpt$/i.test(part)) return 'GPT';
      if (/^o\d/i.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

/**
 * Formats a chain step's model badge for display in `ChainRunCard`:
 * - Built-in CLI providers (e.g. `Antigravity CLI / gemini-4-neon-high`) use user alias when
 *   configured, otherwise strip the raw CLI provider prefix and humanize the slug so narrow
 *   sidebars avoid truncated `Antigravity CLI / gemini-4-ne...` strings.
 * - Custom API connections preserve `provider / modelId` via `modelRouteLabel`.
 */
export function formatChainStepModelLabel(
  modelConfig: ModelConfig | undefined,
  ref: ModelRef | undefined,
): string {
  if (!ref) return '';
  const provider = ref.keyId.trim() ? modelProviderName(modelConfig, ref).trim() : '';
  const isCliProvider = CLI_PROVIDER_RE.test(provider) || CLI_PROVIDER_RE.test(ref.keyId.trim());
  if (!isCliProvider) return modelRouteLabel(modelConfig, ref);
  const key = modelConfig?.keys.find((k) => k.id === ref.keyId);
  const alias = key?.models.find((m) => m.id === ref.modelId)?.alias?.trim();
  if (alias) return alias;
  return humanizeModelSlug(ref.modelId);
}

/** Scrolls the active/errored chain step row inside `.chain-run-card-steps` into view safely. */
export function scrollActiveChainStepIntoView(
  container: HTMLElement | null,
  nodeId: string | null,
): void {
  if (!container || !nodeId) return;
  const rows = container.querySelectorAll<HTMLElement>('[data-chain-step-node]');
  for (const el of rows) {
    if (el.getAttribute('data-chain-step-node') !== nodeId) continue;
    if (typeof el.scrollIntoView === 'function') {
      try {
        el.scrollIntoView({ block: 'nearest' });
      } catch {
        el.scrollIntoView();
      }
    }
    return;
  }
}

/** Resolves ordered chain step node IDs, appending any observed extra node IDs in order. */
export function buildOrderedChainNodes(params: {
  completedNodes: readonly string[];
  currentNodeId: string | null;
  errorNodeId: string | null;
  streamNodeId?: string | null;
  totalNodeCount?: number;
}): string[] {
  const { completedNodes, currentNodeId, errorNodeId, streamNodeId, totalNodeCount } = params;
  const base = resolveChainNodeOrder(
    [...completedNodes, currentNodeId, errorNodeId, streamNodeId],
    totalNodeCount,
  );
  const known = new Set(base);
  const extra = Array.from(
    new Set(
      [...completedNodes, currentNodeId, errorNodeId].filter(
        (id): id is string => typeof id === 'string' && id.length > 0 && !known.has(id),
      ),
    ),
  );
  return [...base, ...extra];
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

/** Computes header step summary, placeholder text, and auto-scroll anchor node for `ChainRunCard`. */
export function resolveChainRunCardDisplayText(params: {
  status: ChainRunState['status'];
  preparingLabel?: string;
  currentNodeId: string | null;
  errorNodeId: string | null;
  terminalNode: string | null;
  compact: boolean;
  interrupted: boolean;
  failed: boolean;
  t: TranslateFn;
}): {
  headerStepLabel: string;
  placeholderText: string;
  activeStepNodeId: string | null;
} {
  const {
    status,
    preparingLabel,
    currentNodeId,
    errorNodeId,
    terminalNode,
    compact,
    interrupted,
    failed,
    t,
  } = params;
  const currentLabel = currentNodeId ? nodeDisplayName(currentNodeId, t) : null;
  const terminalLabel = terminalNode ? nodeDisplayName(terminalNode, t) : null;
  const summaryNodeLabel = interrupted || failed ? (terminalLabel ?? currentLabel) : currentLabel;
  const isWriterSubphase = isWriterSubphaseLabel(preparingLabel);
  const preparingText = t(resolveChainPreparingLabelKey(preparingLabel));
  const runningNodeWithSubphase =
    currentLabel && status === 'running' && isWriterSubphase
      ? `${currentLabel} · ${preparingText}`
      : summaryNodeLabel;
  const headerStepLabel = runningNodeWithSubphase
    ? `${runningNodeWithSubphase} · `
    : status === 'running' && preparingLabel
      ? `${preparingText} · `
      : '';
  const placeholderText = interrupted
    ? terminalLabel
      ? t('agent.chainInterruptedAt', { node: terminalLabel })
      : t('agent.chainInterruptedNoNode')
    : failed
      ? terminalLabel
        ? t('agent.chainFailedAt', { node: terminalLabel })
        : t('agent.chainFailedNoNode')
      : currentLabel
        ? t('agent.chainWorking', { node: runningNodeWithSubphase ?? currentLabel })
        : preparingText;
  const activeStepNodeId =
    !compact && errorNodeId
      ? errorNodeId
      : (currentNodeId ?? (interrupted || failed ? terminalNode : null));
  return { headerStepLabel, placeholderText, activeStepNodeId };
}

/** Resolves model badges, route tooltips, and status indicator props for one chain step row. */
export function resolveChainStepDisplay(params: {
  nodeId: string;
  modelSelections: ChainRunState['modelSelections'];
  modelConfig: ModelConfig | undefined;
  errored: boolean;
  done: boolean;
  current: boolean;
  compact: boolean;
}): {
  stepModels: string[];
  stepRoutes: string[];
  indicatorStatus: 'error' | 'success' | 'warning' | 'running' | 'idle';
  statusClassName: string;
} {
  const { nodeId, modelSelections, modelConfig, errored, done, current, compact } = params;
  const nodeSelections = (modelSelections ?? []).filter((s) => s.nodeId === nodeId);
  const stepModels = Array.from(
    new Set(
      nodeSelections.map((s) => formatChainStepModelLabel(modelConfig, s.modelRef)).filter(Boolean),
    ),
  );
  const stepRoutes = Array.from(
    new Set(nodeSelections.map((s) => modelRouteLabel(modelConfig, s.modelRef)).filter(Boolean)),
  );
  const indicatorStatus = errored
    ? 'error'
    : done
      ? 'success'
      : current
        ? compact
          ? 'warning'
          : 'running'
        : 'idle';
  const statusClassName = [
    'chain-run-card-step-status',
    errored ? 'chain-run-card-step-dot--error' : '',
    done ? 'chain-run-card-step-dot--done' : '',
    current ? 'chain-run-card-step-dot--current' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return { stepModels, stepRoutes, indicatorStatus, statusClassName };
}
