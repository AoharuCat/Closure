import { Button } from '../../shared/components/fluent';
import { promiseSceneAssociations } from './promiseUiModel';
import type { PromiseUiRow } from './promiseUiModel';
import type { PromiseText } from './promiseMessages';

/** Presentational slot only. SceneCard placement/geometry stays with Task5's serialized host integration. */
export function ForeshadowSceneMarkers({
  rows,
  sceneId,
  onSelect,
  t,
}: {
  rows: readonly PromiseUiRow[];
  sceneId: string;
  onSelect: (promiseId: string) => void;
  t: PromiseText;
}) {
  const links = promiseSceneAssociations(rows, sceneId);
  if (!links.length) return null;
  return (
    <div className="closure-foreshadow-markers" onClick={(event) => event.stopPropagation()}>
      {links.map((link) => (
        <Button
          key={`${link.type}:${link.id}`}
          size="small"
          appearance="subtle"
          aria-label={`${link.title} · ${t(link.type === 'actual' ? 'actualMarker' : link.local ? 'previewMarker' : 'planMarker')} · ${t(link.kind === 'payoff' ? 'payoffKind' : link.kind)}`}
          onClick={() => onSelect(link.promiseId)}
        >
          {t(link.type === 'actual' ? 'actualMarker' : link.local ? 'previewMarker' : 'planMarker')}
          {t('separator')}
          {link.title}
        </Button>
      ))}
    </div>
  );
}
