import { Button } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { useAppStore } from '../../shared/store/appStore';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Renders a read-only warning banner with one-click unlock when `scene_graph` is locked. */
export function SceneGraphLockBanner({
  isSandboxShowcase,
  t,
}: {
  isSandboxShowcase: boolean;
  t: Translate;
}) {
  const locked = useAppStore((s) => Boolean(s.fieldMetadata.scene_graph?.locked));
  const toggleFieldLock = useAppStore((s) => s.toggleFieldLock);
  if (!locked || isSandboxShowcase) return null;
  return (
    <AlertBanner
      intent="warning"
      role="status"
      data-scene-graph-locked="true"
      extraActions={
        <Button size="small" onClick={() => toggleFieldLock('scene_graph')}>
          {t('settingPage.locked.unlock')}
        </Button>
      }
    >
      {t('settingPage.locked.sceneGraphBanner')}
    </AlertBanner>
  );
}
