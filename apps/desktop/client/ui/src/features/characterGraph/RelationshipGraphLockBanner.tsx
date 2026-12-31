import { Button } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { useAppStore } from '../../shared/store/appStore';
import type { GraphTranslator } from './uiTypes';

/** Renders a read-only warning banner with one-click unlock when `relationship_graph` is locked. */
export function RelationshipGraphLockBanner({
  demoReadOnly,
  t,
  rootT,
}: {
  demoReadOnly: boolean;
  t: GraphTranslator;
  rootT?: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const locked = useAppStore((s) => Boolean(s.fieldMetadata.relationship_graph?.locked));
  const toggleFieldLock = useAppStore((s) => s.toggleFieldLock);
  if (!locked || demoReadOnly) return null;
  return (
    <AlertBanner
      intent="warning"
      role="status"
      data-relationship-graph-locked="true"
      extraActions={
        <Button size="small" onClick={() => toggleFieldLock('relationship_graph')}>
          {rootT ? rootT('settingPage.locked.unlock') : t('unlock')}
        </Button>
      }
    >
      {rootT ? rootT('settingPage.locked.relationshipGraphBanner') : t('locked')}
    </AlertBanner>
  );
}
