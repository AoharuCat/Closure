import { useCallback, useEffect, useState } from 'react';
import {
  shouldMuteAbstractStyleRules,
  type ProjectStyleExemplarLibrary,
  type StyleExemplarDensityTier,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../../shared/components/fluent';
import {
  getCachedStyleExemplars,
  loadProjectStyleExemplarLibrary,
  mutateStyleExemplars,
  subscribeStyleExemplarsCache,
} from '../../../shared/api/styleExemplarsApi';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeconStore } from '../../../shared/store/deconStore';
import { useToastStore } from '../../../shared/store/toastStore';
import { StyleExemplarLibraryPanel } from './StyleExemplarLibraryPanel';
import './styleExemplars.css';

export interface StyleExemplarSectionProps {
  projectPath: string;
  readOnly?: boolean;
  hideUnboundGuide?: boolean;
  onAbstractMutedChange?: (muted: boolean) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function StyleExemplarSection({
  projectPath,
  readOnly = false,
  hideUnboundGuide = false,
  onAbstractMutedChange,
  t,
}: StyleExemplarSectionProps) {
  const setActivePage = useAppStore((s) => s.setActivePage);
  const setDeconWizardOpen = useDeconStore((s) => s.setDeconWizardOpen);
  const showToast = useToastStore((s) => s.showToast);

  const [library, setLibrary] = useState<ProjectStyleExemplarLibrary | null>(
    () => getCachedStyleExemplars(projectPath)?.library ?? null,
  );
  const [hiddenByTrack, setHiddenByTrack] = useState<boolean>(
    () => getCachedStyleExemplars(projectPath)?.hiddenByTrack ?? false,
  );

  const refresh = useCallback(
    async (force = false) => {
      const res = await loadProjectStyleExemplarLibrary(projectPath, { force });
      if (res.ok) {
        setLibrary(res.library ?? null);
        setHiddenByTrack(res.hiddenByTrack === true);
      }
    },
    [projectPath],
  );

  useEffect(() => {
    void refresh(false);
    return subscribeStyleExemplarsCache(() => {
      const cached = getCachedStyleExemplars(projectPath);
      if (cached) {
        setLibrary(cached.library);
        setHiddenByTrack(cached.hiddenByTrack);
      } else {
        void refresh(true);
      }
    });
  }, [projectPath, refresh]);

  useEffect(() => {
    onAbstractMutedChange?.(!hiddenByTrack && shouldMuteAbstractStyleRules(library));
  }, [hiddenByTrack, library, onAbstractMutedChange]);

  const saveLibrary = async (next: ProjectStyleExemplarLibrary) => {
    if (readOnly) return;
    setLibrary(next);
    const res = await mutateStyleExemplars({
      action: 'save',
      projectPath,
      library: next,
    });
    if (!res.ok) {
      showToast(res.error ?? t('writingRulesStudio.exemplars.saveFailed'), 'error');
      await refresh(true);
      return;
    }
    if (res.library) setLibrary(res.library);
  };

  const openDeconLightweight = () => {
    setActivePage('decon');
    setDeconWizardOpen(true);
  };

  if (!library && !hiddenByTrack) {
    if (hideUnboundGuide) return null;
    return (
      <section className="wr-section" data-testid="style-exemplar-guide-card">
        <div className="se-compact-guide">
          <div className="se-compact-guide-body">
            <FluentIcon name="book" />
            <div className="se-compact-guide-text">
              <span className="se-compact-guide-title">
                {t('writingRulesStudio.exemplars.unboundTitle')}
              </span>
              <span className="se-compact-guide-desc">
                {t('writingRulesStudio.exemplars.unboundDesc')}
              </span>
            </div>
          </div>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="sparkle" />}
            disabled={readOnly}
            data-testid="exemplar-go-decon-btn"
            onClick={openDeconLightweight}
          >
            {t('writingRulesStudio.exemplars.unboundCta')}
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section className="wr-section" data-testid="style-exemplar-section">
      <div className="wr-section-header">
        <div>
          <h2 className="wr-section-title">{t('writingRulesStudio.exemplars.sectionTitle')}</h2>
          <p className="wr-section-desc">{t('writingRulesStudio.exemplars.sectionDesc')}</p>
        </div>
      </div>
      <StyleExemplarLibraryPanel
        mode="project"
        bookTitle={library?.source?.bookTitle ?? null}
        materialRef={library?.source?.materialRef}
        projectPath={projectPath}
        hiddenByTrack={hiddenByTrack}
        enabled={library?.enabled ?? false}
        muteAbstractStyleRules={library?.muteAbstractStyleRules ?? true}
        densityTier={library?.densityTier ?? 'deep'}
        customBudget={library?.customBudget}
        exemplars={library?.exemplars ?? []}
        prohibitions={library?.prohibitions ?? []}
        sourceProperNouns={library?.sourceProperNouns ?? []}
        readOnly={readOnly}
        onToggleEnabled={(nextEnabled) => {
          if (!library) return;
          void saveLibrary({
            ...library,
            enabled: nextEnabled,
            updatedAt: new Date().toISOString(),
          });
        }}
        onChangeDensityTier={(nextTier: StyleExemplarDensityTier) => {
          if (!library) return;
          void saveLibrary({
            ...library,
            densityTier: nextTier,
            updatedAt: new Date().toISOString(),
          });
        }}
        onChangeCustomBudget={(nextBudget) => {
          if (!library) return;
          void saveLibrary({
            ...library,
            customBudget: nextBudget,
            updatedAt: new Date().toISOString(),
          });
        }}
        onTogglePin={(id, nextPinned) => {
          if (!library) return;
          void saveLibrary({
            ...library,
            exemplars: library.exemplars.map((item) =>
              item.id === id ? { ...item, pinned: nextPinned } : item,
            ),
            updatedAt: new Date().toISOString(),
          });
        }}
        onExclude={(id) => {
          if (!library) return;
          void saveLibrary({
            ...library,
            exemplars: library.exemplars.map((item) =>
              item.id === id ? { ...item, excluded: true, pinned: false } : item,
            ),
            updatedAt: new Date().toISOString(),
          });
        }}
        onRestore={(id) => {
          if (!library) return;
          void saveLibrary({
            ...library,
            exemplars: library.exemplars.map((item) =>
              item.id === id ? { ...item, excluded: false } : item,
            ),
            updatedAt: new Date().toISOString(),
          });
        }}
        onChangeDeconPage={openDeconLightweight}
        onRefreshAfterPick={() => refresh(true)}
        t={t}
      />
    </section>
  );
}

export default StyleExemplarSection;
