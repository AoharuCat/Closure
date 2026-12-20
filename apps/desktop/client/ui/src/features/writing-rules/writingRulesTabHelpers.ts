import { useEffect, useState } from 'react';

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
