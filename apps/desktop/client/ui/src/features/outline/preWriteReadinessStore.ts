import { create } from 'zustand';
import type {
  PreWriteFailedCheck,
  PreWriteGateDomain,
  PreWriteReadinessIpcResult,
} from '@closure/shared-contracts';
import { translate } from '../../shared/i18n/useI18n';
import type { ActivePage, SidebarPanel } from '../../shared/store/types';
import type { SettingsSection } from '../../shared/store/panelsSlice';
import { registerProjectReset } from '../../shared/store/resetRegistry';
import type { EpisodeWritingActionKind, EpisodeWritingTarget } from './episodeWritingBridge';
import { formatPreWriteCheckSummary } from './preWriteReadinessI18n';

export interface PreWriteReadinessModalPayload {
  projectPath: string;
  episode: EpisodeWritingTarget;
  action: EpisodeWritingActionKind;
  chapterId?: string;
  result: PreWriteReadinessIpcResult;
}

interface PreWriteReadinessStoreState {
  open: boolean;
  payload: PreWriteReadinessModalPayload | null;
  rechecking: boolean;
  openValveModal: (payload: PreWriteReadinessModalPayload) => void;
  updateValveResult: (result: PreWriteReadinessIpcResult) => void;
  setRechecking: (rechecking: boolean) => void;
  closeValveModal: () => void;
  reset: () => void;
}

let ensureReadinessPortalCallback: (() => void) | null = null;

export function registerPreWriteReadinessPortalEnsurer(cb: (() => void) | null): void {
  ensureReadinessPortalCallback = cb;
}

export const usePreWriteReadinessStore = create<PreWriteReadinessStoreState>((set) => ({
  open: false,
  payload: null,
  rechecking: false,

  openValveModal: (payload) => {
    ensureReadinessPortalCallback?.();
    set({ open: true, payload, rechecking: false });
  },

  updateValveResult: (result) =>
    set((s) => (s.payload ? { payload: { ...s.payload, result } } : {})),

  setRechecking: (rechecking) => set({ rechecking }),

  closeValveModal: () => set({ open: false, payload: null, rechecking: false }),

  reset: () => set({ open: false, payload: null, rechecking: false }),
}));

registerProjectReset(() => {
  usePreWriteReadinessStore.getState().reset();
});

export type ValveJumpDestination =
  | { kind: 'page'; page: ActivePage; labelKey: string }
  | { kind: 'sidebar'; panel: SidebarPanel; labelKey: string }
  | { kind: 'settings'; section: SettingsSection; labelKey: string }
  | { kind: 'workbench'; labelKey: string };

/**
 * Resolve the exact editor page / sidebar panel / settings section for an author-decision gate item
 * so the author can jump in 1 click to fill in missing Models, Overview, Outline, Setting,
 * Structure, World Map, or World State items.
 */
export function resolveValveCheckJumpTarget(
  check: Pick<PreWriteFailedCheck, 'checkId' | 'domain'>,
): ValveJumpDestination {
  const id = check.checkId.toLowerCase();
  const domain: PreWriteGateDomain = check.domain;

  if (id.includes('text_model')) {
    return {
      kind: 'settings',
      section: 'model',
      labelKey: 'outlinePage.readinessValve.jumpModels',
    };
  }

  if (id.includes('writing_rules') || id.includes('writing_style')) {
    return {
      kind: 'page',
      page: 'writing_rules',
      labelKey: 'outlinePage.readinessValve.jumpWritingRules',
    };
  }
  if (id.includes('creative_brief')) {
    return { kind: 'page', page: 'overview', labelKey: 'outlinePage.readinessValve.jumpOverview' };
  }
  if (
    id.includes('protagonist') ||
    id.includes('character') ||
    id.includes('card') ||
    id.includes('location_ref')
  ) {
    return { kind: 'page', page: 'setting', labelKey: 'outlinePage.readinessValve.jumpSetting' };
  }
  if (id.includes('atlas') || id.includes('map')) {
    return { kind: 'page', page: 'world_map', labelKey: 'outlinePage.readinessValve.jumpWorldMap' };
  }
  if (id.includes('scene')) {
    return {
      kind: 'page',
      page: 'structure',
      labelKey: 'outlinePage.readinessValve.jumpStructure',
    };
  }
  if (id.includes('prior_chapter') || id.includes('previous_chapter')) {
    return { kind: 'page', page: 'writing', labelKey: 'outlinePage.readinessValve.jumpWriting' };
  }
  if (domain === 'book_foundation') {
    return { kind: 'page', page: 'overview', labelKey: 'outlinePage.readinessValve.jumpOverview' };
  }
  if (domain === 'plot_hierarchy') {
    return { kind: 'page', page: 'outline', labelKey: 'outlinePage.readinessValve.jumpOutline' };
  }
  if (domain === 'entity_character_atlas') {
    return { kind: 'page', page: 'setting', labelKey: 'outlinePage.readinessValve.jumpSetting' };
  }
  if (domain === 'world_and_system_engine') {
    return {
      kind: 'page',
      page: 'world_sandbox',
      labelKey: 'outlinePage.readinessValve.jumpWorldState',
    };
  }
  return { kind: 'workbench', labelKey: 'outlinePage.readinessValve.jumpWorkbench' };
}

export function buildLeaderAutoRemediatePrompt(params: {
  episode: EpisodeWritingTarget;
  checks: readonly PreWriteFailedCheck[];
  locale: string;
}): string {
  const { episode, checks, locale } = params;
  const epNum = (episode.index ?? 0) + 1;
  const epTitle =
    episode.title?.trim() ||
    translate(locale, 'outlinePage.readinessValve.defaultChapterTitle', { index: epNum });
  const tLocale = (key: string, vars?: Record<string, string | number>) =>
    translate(locale, key, vars);
  const checkLines = checks.map((c, idx) => {
    const summary = formatPreWriteCheckSummary(
      c,
      { chapterNumber: epNum, humanizeFallback: (raw) => raw },
      tLocale,
    );
    const toolsSuffix = c.suggestedTools?.length
      ? translate(locale, 'outlinePage.readinessValve.autoRemediateSuggestedTools', {
          tools: c.suggestedTools.join(', '),
        })
      : '';
    return `${idx + 1}. [${c.checkId}] ${summary}${toolsSuffix}`;
  });
  return [
    translate(locale, 'outlinePage.readinessValve.autoRemediateHeader', {
      index: epNum,
      title: epTitle,
      episodeId: episode.id,
    }),
    translate(locale, 'outlinePage.readinessValve.autoRemediateLead', {
      count: checks.length,
    }),
    ...checkLines,
  ].join('\n');
}
