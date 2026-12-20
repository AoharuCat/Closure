import { useEffect, useState, type MutableRefObject } from 'react';
import { lazy } from 'react';
import { isStyleExemplarLibraryActive } from '@closure/shared-contracts';
import {
  getCachedStyleExemplars,
  subscribeStyleExemplarsCache,
} from '../../shared/api/styleExemplarsApi';
import { registerEditorContentFlush } from '../../shared/store/editorContentFlush';

export const LazyStyleExemplarSection = lazy(() => import('./exemplars/StyleExemplarSection'));
export const LazyStyleLearningDrawer = lazy(() => import('../cocreation/StyleLearningDrawer'));
export const LazyConditionalFeedbackSection = lazy(() => import('./ConditionalFeedbackSection'));
export const LazyWritingRulesDryRunDrawer = lazy(() => import('./WritingRulesDryRunDrawer'));

export function useHasActiveStyleExemplars(projectPath?: string | null): boolean {
  const readActive = () => {
    const cached = projectPath ? getCachedStyleExemplars(projectPath) : undefined;
    return Boolean(cached && !cached.hiddenByTrack && isStyleExemplarLibraryActive(cached.library));
  };
  const [active, setActive] = useState(readActive);
  useEffect(() => {
    setActive(readActive());
    return subscribeStyleExemplarsCache(() => {
      setActive(readActive());
    });
  }, [projectPath]);
  return active;
}

export function resolveSaveStatusLabel(
  saving: boolean,
  saveError: boolean,
  t: (key: string) => string,
): string {
  if (saving) return t('writingRulesStudio.page.saving');
  return saveError
    ? t('writingRulesStudio.page.saveRetryBtn')
    : t('writingRulesStudio.page.saveNowBtn');
}

export function useWritingRulesSaveShortcuts(params: {
  isSandboxRef: MutableRefObject<boolean>;
  activeProjectPathRef: MutableRefObject<string | undefined>;
  debounceTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  dirtySeqRef: MutableRefObject<number>;
  savedSeqRef: MutableRefObject<number>;
  flushPendingSaveRef: MutableRefObject<(projectPath: string) => Promise<void>>;
}) {
  const {
    isSandboxRef,
    activeProjectPathRef,
    debounceTimerRef,
    dirtySeqRef,
    savedSeqRef,
    flushPendingSaveRef,
  } = params;
  useEffect(() => {
    const flushIfDirty = () => {
      if (isSandboxRef.current) return;
      const currentPath = activeProjectPathRef.current;
      if (currentPath && (debounceTimerRef.current || dirtySeqRef.current > savedSeqRef.current)) {
        void flushPendingSaveRef.current(currentPath).catch(() => undefined);
      }
    };
    const unregisterFlush = registerEditorContentFlush(flushIfDirty);
    const onGlobalSaveKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 's') return;
      flushIfDirty();
    };
    window.addEventListener('keydown', onGlobalSaveKey, true);
    return () => {
      unregisterFlush();
      window.removeEventListener('keydown', onGlobalSaveKey, true);
    };
  }, [
    activeProjectPathRef,
    debounceTimerRef,
    dirtySeqRef,
    flushPendingSaveRef,
    isSandboxRef,
    savedSeqRef,
  ]);
}

export const STUDIO_TABS = [
  'all',
  'fiveStage',
  'camera',
  'titles',
  'intimacy',
  'hindsight',
] as const;
export type StudioTab = (typeof STUDIO_TABS)[number];

const WRITING_RULES_TAB_EVENT = 'closure:writing-rules-tab';
const WRITING_RULES_TAB_WINDOW_KEY = '__CLOSURE_WRITING_RULES_TAB__';

export const isStudioTab = (value: unknown): value is StudioTab =>
  typeof value === 'string' && (STUDIO_TABS as readonly string[]).includes(value);

export function readPendingWritingRulesTab(consume: boolean): StudioTab | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & { [WRITING_RULES_TAB_WINDOW_KEY]?: unknown };
  const pending = win[WRITING_RULES_TAB_WINDOW_KEY];
  if (consume && pending !== undefined) delete win[WRITING_RULES_TAB_WINDOW_KEY];
  return isStudioTab(pending) ? pending : null;
}

export function useWritingRulesTabState() {
  const [activeTab, setActiveTab] = useState<StudioTab>(
    () => readPendingWritingRulesTab(false) ?? 'all',
  );
  useEffect(() => {
    const pending = readPendingWritingRulesTab(true);
    if (pending) setActiveTab(pending);
    const onTabIntent = (evt: Event) => {
      const requested = (evt as CustomEvent<{ tab?: unknown }>).detail?.tab;
      if (!isStudioTab(requested)) return;
      if (readPendingWritingRulesTab(false) === requested) readPendingWritingRulesTab(true);
      setActiveTab(requested);
    };
    window.addEventListener(WRITING_RULES_TAB_EVENT, onTabIntent);
    return () => window.removeEventListener(WRITING_RULES_TAB_EVENT, onTabIntent);
  }, []);
  return [activeTab, setActiveTab] as const;
}
