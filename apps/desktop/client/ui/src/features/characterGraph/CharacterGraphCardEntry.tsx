import { Button, FluentIcon } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';

/** Navigation carries the card locator; only the native graph host resolves its endpoint. */
export function CharacterGraphCardEntry({ assetCardId }: { assetCardId: string }) {
  const projectPath = useAppStore((state) => state.currentProject?.path);
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t } = useI18n(locale);
  return (
    <Button
      size="small"
      appearance="subtle"
      icon={<FluentIcon name="people" />}
      disabled={!projectPath}
      onClick={() => {
        const current = useAppStore.getState();
        if (projectPath && sameProjectPath(current.currentProject?.path, projectPath))
          current.openCharacterGraph(projectPath, assetCardId);
      }}
    >
      {t('characterGraph.openFromCard')}
    </Button>
  );
}
