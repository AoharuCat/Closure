import { Button } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { useAppStore } from '../../shared/store/appStore';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * Shared read-only warning banner with one-click unlock when `episode_outlines` is locked.
 * When `showWhenSandbox` is true, falls back to the non-unlockable hint for showcase mode.
 */
export function EpisodeOutlinesLockBanner({
  showWhenSandbox = false,
  t,
}: {
  showWhenSandbox?: boolean;
  t: Translate;
}) {
  const storedLocked = useAppStore((s) => Boolean(s.fieldMetadata.episode_outlines?.locked));
  const isSandbox = useAppStore((s) => isSandboxShowcaseMeta(s.currentProject));
  const toggleFieldLock = useAppStore((s) => s.toggleFieldLock);
  const canUnlock = storedLocked && !isSandbox;
  if (!canUnlock && !(showWhenSandbox && isSandbox)) return null;
  return (
    <AlertBanner
      intent="warning"
      className="outline-ep-lockbar"
      role="status"
      data-episode-outlines-locked={canUnlock ? 'true' : undefined}
      extraActions={
        canUnlock ? (
          <Button size="small" onClick={() => toggleFieldLock('episode_outlines')}>
            {t('settingPage.locked.unlock')}
          </Button>
        ) : undefined
      }
    >
      {canUnlock ? t('settingPage.locked.episodeOutlinesBanner') : t('outline.episodesLockedHint')}
    </AlertBanner>
  );
}
