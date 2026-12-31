import type { ResearchConfigView } from '@closure/shared-contracts';
import { getDesktopBridge } from '../../shared/api/callDesktop';

export type WikiSearchKind = 'opensearch' | 'fulltext';

export const DEFAULT_ENABLED_WIKI_PRESET_IDS = new Set([
  'moegirl-cn',
  'moegirl-uk',
  'zhwiki',
  'enwiki',
  'wikidata',
]);

const WIKI_ENABLE_PREFIX = 'wiki-enable:';
const WIKI_DISABLE_PREFIX = 'wiki-disable:';

const researchConfigViewCache = new WeakMap<object, ResearchConfigView>();

export function getCachedResearchConfigView(): ResearchConfigView | null {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge !== 'object') return null;
  if (typeof bridge.settings?.loadResearchConfig !== 'function') return null;
  return researchConfigViewCache.get(bridge) ?? null;
}

export function setCachedResearchConfigView(view: ResearchConfigView): void {
  const bridge = getDesktopBridge();
  if (
    bridge &&
    typeof bridge === 'object' &&
    typeof bridge.settings?.loadResearchConfig === 'function'
  ) {
    researchConfigViewCache.set(bridge, view);
  }
}

export function clearCachedResearchConfigView(): void {
  const bridge = getDesktopBridge();
  if (bridge && typeof bridge === 'object') {
    researchConfigViewCache.delete(bridge);
  }
}

export function splitDisabledFreeAndWikiTokens(rawList?: readonly string[]): {
  disabledFreeEngines: string[];
  wikiPresetToggles: Record<string, boolean>;
} {
  const disabledFreeEngines: string[] = [];
  const wikiPresetToggles: Record<string, boolean> = {};
  for (const raw of rawList ?? []) {
    if (typeof raw !== 'string') continue;
    const token = raw.trim();
    if (!token) continue;
    if (token.startsWith(WIKI_ENABLE_PREFIX)) {
      const id = token.slice(WIKI_ENABLE_PREFIX.length).trim();
      if (id) wikiPresetToggles[id] = true;
    } else if (token.startsWith(WIKI_DISABLE_PREFIX)) {
      const id = token.slice(WIKI_DISABLE_PREFIX.length).trim();
      if (id) wikiPresetToggles[id] = false;
    } else {
      disabledFreeEngines.push(token);
    }
  }
  return { disabledFreeEngines, wikiPresetToggles };
}

export function serializeWikiToggleTokens(toggles: Record<string, boolean>): string[] {
  const tokens: string[] = [];
  for (const [id, enabled] of Object.entries(toggles)) {
    const defaultEnabled = DEFAULT_ENABLED_WIKI_PRESET_IDS.has(id);
    if (enabled === defaultEnabled) continue;
    tokens.push(enabled ? `${WIKI_ENABLE_PREFIX}${id}` : `${WIKI_DISABLE_PREFIX}${id}`);
  }
  return tokens;
}

export interface WikiSiteDraft {
  id: string;
  name: string;
  apiBaseUrl: string;
  searchKind: WikiSearchKind;
}

export function parseEngineOrder(text: string): string[] | undefined {
  const parts = text
    .split(/[,，;；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

export function parseUrlLines(text: string): string[] | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines : undefined;
}
