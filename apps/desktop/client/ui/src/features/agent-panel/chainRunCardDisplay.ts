import type { ModelConfig, ModelRef } from '@closure/shared-contracts';
import { modelProviderName, modelRouteLabel } from '../../shared/model/modelDisplay';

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
