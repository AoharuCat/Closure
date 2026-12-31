import { Button } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Renders the scene_graph conflict/error draft recovery banner when save or read fails. */
function SceneGraphSaveRecoveryBanner({
  isSandboxShowcase,
  t,
}: {
  isSandboxShowcase: boolean;
  t: Translate;
}) {
  const error = useAppStore((s) => s.sceneGraphSaveError);
  const readError = useAppStore((s) => s.sceneGraphReadError);
  const retained = useAppStore((s) => s.hasPendingSceneGraph());
  const pending = useAppStore((s) => s.sceneGraphWritePending);
  const readback = useAppStore((s) => s.sceneGraphReadback);
  const selectedId = useStructureStore((s) => s.selectedNodeId);
  const chapterDraft = useAppStore((s) => s.sceneGraphChapterDraft);
  if (isSandboxShowcase || (!error && !readError)) return null;
  const currentScene = readback?.graph?.nodes.find((node) => node.id === selectedId);
  return (
    <AlertBanner
      role="alert"
      intent="error"
      data-scene-graph-save-banner="true"
      extraActions={
        <>
          <Button
            size="small"
            disabled={pending}
            onClick={() => {
              void useAppStore.getState().refreshSceneGraph();
            }}
          >
            {t('structure.save.readCurrent')}
          </Button>
          {retained && (
            <Button
              size="small"
              disabled={pending || !readback}
              onClick={() => {
                useAppStore.getState().discardSceneGraphDraft();
              }}
            >
              {t('structure.save.discard')}
            </Button>
          )}
        </>
      }
    >
      <span>
        {t(
          !error && readError
            ? 'structure.save.readFailed'
            : error === 'scene-graph-episodes-invalid'
              ? 'structure.save.invalidEpisodes'
              : error === 'scene-graph-write-result-unknown'
                ? 'structure.save.writeUnknown'
                : error === 'scene-graph-unqualified-proposal'
                  ? 'structure.save.unqualified'
                  : error?.includes('protected-state') || error?.includes('bound-scene-removal')
                    ? 'structure.save.unbind'
                    : 'structure.save.retained',
        )}
      </span>
      {error && readError && <span> {t('structure.save.readFailed')}</span>}
      {chapterDraft?.phase === 'structure-pending' && (
        <span> {t('structure.save.chapterPartial')}</span>
      )}
      {retained && readback && (
        <span>
          {' '}
          {t('structure.save.current', { count: readback.graph?.nodes.length ?? 0 })}
          {currentScene?.title
            ? ` ${t('structure.save.currentTitle', { title: currentScene.title })}`
            : ''}
        </span>
      )}
    </AlertBanner>
  );
}

/** Renders a read-only warning banner with one-click unlock when `scene_graph` is locked,
 * plus the retained conflict/error save-draft recovery banner. */
export function SceneGraphLockBanner({
  isSandboxShowcase,
  t,
}: {
  isSandboxShowcase: boolean;
  t: Translate;
}) {
  const locked = useAppStore((s) => Boolean(s.fieldMetadata.scene_graph?.locked));
  const toggleFieldLock = useAppStore((s) => s.toggleFieldLock);
  return (
    <>
      {locked && !isSandboxShowcase && (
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
      )}
      <SceneGraphSaveRecoveryBanner isSandboxShowcase={isSandboxShowcase} t={t} />
    </>
  );
}
