import { Button, FluentIcon } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { WorldMapEntryTarget, WorldMapOpenOptions } from '../../shared/store/panelsSlice';
import { sameProjectPath } from '../../shared/store/projectRunBusy';

/** Entry locators carry no map, source or temporal authority. */
function AtlasEntry({
  target,
  labelKey,
  options,
}: {
  target: WorldMapEntryTarget;
  labelKey: string;
  options?: WorldMapOpenOptions;
}) {
  const projectPath = useAppStore((state) => state.currentProject?.path);
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t } = useI18n(locale);
  return (
    <Button
      size="small"
      appearance="subtle"
      icon={<FluentIcon name="pin" />}
      disabled={!projectPath}
      onClick={() => {
        const current = useAppStore.getState();
        if (projectPath && sameProjectPath(current.currentProject?.path, projectPath)) {
          if (options) current.openWorldMap(projectPath, target, options);
          else current.openWorldMap(projectPath, target);
        }
      }}
    >
      {t(labelKey)}
    </Button>
  );
}

export function AtlasCardEntry({
  assetCardId,
  options,
}: {
  assetCardId: string;
  options?: WorldMapOpenOptions;
}) {
  return (
    <AtlasEntry
      target={{ kind: 'location-card', assetCardId }}
      labelKey="atlas.openFromCard"
      options={options}
    />
  );
}

export function AtlasSceneEntry({
  actualsceneId,
  options,
}: {
  actualsceneId: string;
  options?: WorldMapOpenOptions;
}) {
  return (
    <AtlasEntry
      target={{ kind: 'scene', actualsceneId }}
      labelKey="atlas.openFromScene"
      options={options}
    />
  );
}
