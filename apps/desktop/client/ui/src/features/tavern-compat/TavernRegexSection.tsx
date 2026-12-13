import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernRegexScript,
  type TavernRegexSetAsset,
} from '@closure/shared-contracts';
import { tavernQueryPresetDetail, tavernQueryRegexDetail } from '../../shared/api/tavernCompatApi';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { useRetainedItem } from '../../shared/components/detail-pane';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { useTavernListDragReorder } from './useTavernListDragReorder';
import { countActiveRegexOverrides } from './tavernBindingOverrides';
import {
  createBlankRegexScript,
  groupRegexRows,
  type CombinedRegexRow,
  type RegexEditTarget,
} from './tavernRegexHelpers';
import { TavernRegexEditDrawer } from './TavernRegexEditDrawer';
import { TavernRegexList } from './TavernRegexList';
import { TavernRegexTester } from './TavernRegexTester';
import { useTavernRegexActions } from './useTavernRegexActions';

export interface TavernRegexSectionProps {
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  activePresetId: string | null;
  onDirtyChange?: (dirty: boolean) => void;
}

export function TavernRegexSection({
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  activePresetId,
  onDirtyChange,
}: TavernRegexSectionProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const regexSets = useTavernCompatStore((s) => s.regexSets);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const loadOverview = useTavernCompatStore((s) => s.loadOverview);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);

  const [loadedSets, setLoadedSets] = useState<TavernRegexSetAsset[]>([]);
  const loadedSetsRef = useRef<TavernRegexSetAsset[]>([]);
  loadedSetsRef.current = loadedSets;
  const [fallbackEmbeddedScripts, setFallbackEmbeddedScripts] = useState<TavernRegexScript[]>([]);
  const [activePresetRawExtensions, setActivePresetRawExtensions] = useState<
    Record<string, unknown> | undefined
  >(undefined);
  const [editTarget, setEditTarget] = useState<RegexEditTarget | null>(null);
  const [draft, setDraft] = useState<TavernRegexScript | null>(null);
  const [trimText, setTrimText] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { display: retainedTarget } = useRetainedItem<RegexEditTarget>(editTarget);

  useEffect(() => {
    let cancelled = false;
    void Promise.all(regexSets.map((s) => tavernQueryRegexDetail(s.id))).then((details) => {
      if (!cancelled) setLoadedSets(details.filter((d): d is TavernRegexSetAsset => Boolean(d)));
    });
    return () => {
      cancelled = true;
    };
  }, [regexSets]);

  useEffect(() => {
    if (!activePresetId) {
      setFallbackEmbeddedScripts([]);
      setActivePresetRawExtensions(undefined);
      return;
    }
    let cancelled = false;
    void tavernQueryPresetDetail(activePresetId).then((detail) => {
      if (!cancelled) {
        setFallbackEmbeddedScripts(detail?.embeddedRegexScripts ?? []);
        setActivePresetRawExtensions(detail?.rawExtensions);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activePresetId]);

  const standaloneSets = useMemo(
    () => loadedSets.filter((s) => s.sourceKind === 'standalone'),
    [loadedSets],
  );
  const embeddedSet = useMemo(
    () =>
      activePresetId
        ? (loadedSets.find(
            (s) => s.sourceKind === 'preset-embedded' && s.sourcePresetId === activePresetId,
          ) ?? null)
        : null,
    [activePresetId, loadedSets],
  );

  const rows = useMemo<CombinedRegexRow[]>(() => {
    const list: CombinedRegexRow[] = [];
    for (const set of standaloneSets) {
      for (const script of set.scripts) {
        list.push({
          key: `standalone:${set.id}:${script.id}`,
          source: 'standalone',
          regexSetId: set.id,
          script,
        });
      }
    }
    if (embeddedSet) {
      for (const script of embeddedSet.scripts) {
        list.push({
          key: `embedded:${embeddedSet.id}:${script.id}`,
          source: 'preset-embedded',
          regexSetId: embeddedSet.id,
          script,
        });
      }
    } else {
      for (const script of fallbackEmbeddedScripts) {
        list.push({ key: `embedded:fallback:${script.id}`, source: 'preset-embedded', script });
      }
    }
    return list;
  }, [embeddedSet, fallbackEmbeddedScripts, standaloneSets]);

  const standaloneRows = useMemo(() => rows.filter((r) => r.source === 'standalone'), [rows]);
  const trackConfig = useMemo(
    () => resolveTavernTrackConfig(projectBinding, track),
    [projectBinding, track],
  );
  const enabledRegexSetIds = useMemo(
    () => new Set(trackConfig.enabledRegexIds),
    [trackConfig.enabledRegexIds],
  );
  const regexDisabledOverrides = trackConfig.regexDisabledOverrides;
  const regexOverrideCount = useMemo(
    () => countActiveRegexOverrides(rows, projectPath, regexDisabledOverrides),
    [projectPath, regexDisabledOverrides, rows],
  );
  const regexGroups = useMemo(
    () =>
      groupRegexRows(
        rows,
        {
          embedded: t('tavernCompat.regex.sourceEmbedded'),
          standalone: t('tavernCompat.regex.sourceStandalone'),
        },
        activePresetRawExtensions,
      ),
    [activePresetRawExtensions, rows, t],
  );

  const drawerDirty = useMemo(() => {
    if (!editTarget || editTarget.readOnly || !draft) return false;
    return (
      trimText !== (editTarget.script.trimStrings ?? []).join('\n') ||
      JSON.stringify(draft) !== JSON.stringify(editTarget.script)
    );
  }, [draft, editTarget, trimText]);

  useEffect(() => {
    onDirtyChange?.(drawerDirty);
    return () => onDirtyChange?.(false);
  }, [drawerDirty, onDirtyChange]);

  const openEditor = useCallback((target: RegexEditTarget) => {
    setEditTarget(target);
    setDraft({ ...target.script });
    setTrimText((target.script.trimStrings ?? []).join('\n'));
    setFormError(null);
  }, []);

  const closeEditor = useCallback(() => {
    setEditTarget(null);
    setFormError(null);
  }, []);

  const {
    handleToggleRow,
    handleToggleGroup,
    handleResetRegexOverrides,
    handleReorderStandalone,
    handleImportRegex,
    handleSaveDrawer,
    handleDeleteRow,
  } = useTavernRegexActions({
    projectPath,
    track,
    isSandboxShowcase,
    loadedSetsRef,
    standaloneSets,
    standaloneRows,
    draft,
    editTarget,
    trimText,
    setLoadedSets,
    setSaving,
    setFormError,
    closeEditor,
    loadOverview,
    saveProjectBinding,
    t,
  });

  const drag = useTavernListDragReorder({
    itemCount: standaloneRows.length,
    disabled: isSandboxShowcase || saving,
    onReorder: handleReorderStandalone,
  });

  const activeDraft = draft ?? retainedTarget?.script ?? null;
  const drawerReadOnly = Boolean(retainedTarget?.readOnly || isSandboxShowcase);

  return (
    <section className="closure-stack" data-testid="tavern-regex-section">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        className="tavern-hidden-file-input"
        onChange={handleImportRegex}
      />
      <div className="closure-section-header">
        <div className="closure-row--tight">
          <h4 className="closure-section-title">{t('tavernCompat.regex.sectionTitle')}</h4>
          {regexOverrideCount > 0 ? (
            <Badge
              appearance="tint"
              color="brand"
              size="small"
              data-testid="tavern-regex-overrides-badge"
            >
              {t('tavernCompat.presets.overridesCount', { count: regexOverrideCount })}
            </Badge>
          ) : null}
        </div>
        <div className="closure-row--tight">
          {regexOverrideCount > 0 ? (
            <Button
              appearance="subtle"
              size="small"
              disabled={isSandboxShowcase || saving}
              data-testid="tavern-regex-reset-overrides-btn"
              onClick={() => void handleResetRegexOverrides()}
            >
              {t('tavernCompat.presets.resetOverridesBtn')}
            </Button>
          ) : null}
          <Button
            appearance="secondary"
            size="small"
            icon={<FluentIcon name="upload" />}
            disabled={isSandboxShowcase}
            onClick={() => fileInputRef.current?.click()}
          >
            {t('tavernCompat.regex.importRegexBtn')}
          </Button>
          <Button
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="add" />}
            disabled={isSandboxShowcase}
            onClick={() =>
              openEditor({
                regexSetId: standaloneSets[0]?.id ?? null,
                isNew: true,
                readOnly: false,
                script: createBlankRegexScript(),
              })
            }
          >
            {t('tavernCompat.regex.newRegexBtn')}
          </Button>
        </div>
      </div>

      <TavernRegexList
        rows={rows}
        regexGroups={regexGroups}
        standaloneRows={standaloneRows}
        projectPath={projectPath}
        enabledRegexSetIds={enabledRegexSetIds}
        regexDisabledOverrides={regexDisabledOverrides}
        isSandboxShowcase={isSandboxShowcase}
        saving={saving}
        drag={drag}
        onToggleRow={handleToggleRow}
        onToggleGroup={handleToggleGroup}
        onEditRow={openEditor}
        onDeleteRow={handleDeleteRow}
      />

      <TavernRegexTester
        rows={rows}
        projectPath={projectPath}
        enabledRegexSetIds={enabledRegexSetIds}
        regexDisabledOverrides={regexDisabledOverrides}
      />

      <TavernRegexEditDrawer
        open={Boolean(editTarget)}
        retainedTarget={retainedTarget}
        activeDraft={activeDraft}
        trimText={trimText}
        formError={formError}
        drawerReadOnly={drawerReadOnly}
        saving={saving}
        onDraftChange={setDraft}
        onTrimTextChange={setTrimText}
        onClose={closeEditor}
        onSave={handleSaveDrawer}
      />
    </section>
  );
}
