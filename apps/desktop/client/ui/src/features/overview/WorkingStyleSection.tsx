import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { POST_WRITE_DEPTH_AXES, type CreativePreferences } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Textarea } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';

/**
 * 工作方式卡——creative_preferences 五轴在总览页的细调与展示面板。
 * 新建项目弹窗负责预设档位粗调，进入项目后可在此按维度独立细调或补充自由备注。
 */
type AxisKey =
  | 'outline_depth'
  | 'arc_timing'
  | 'world_depth'
  | 'character_depth'
  | 'post_write_depth';

const AXES: Array<{
  key: AxisKey;
  labelKey: string;
  values: ReadonlyArray<string>;
  valueLabelKey: (value: string) => string;
  valueTitleKey: (value: string) => string;
}> = [
  {
    key: 'outline_depth',
    labelKey: 'overview.workingStyleOutlineDepth',
    values: ['skeleton', 'volume', 'chapter'] as const,
    valueLabelKey: (v) => `overview.workingStyleOutlineDepth_${v}`,
    valueTitleKey: (v) => `overview.workingStyleOutlineDepth_${v}_desc`,
  },
  {
    key: 'arc_timing',
    labelKey: 'overview.workingStyleArcTiming',
    values: ['upfront', 'as_you_go'] as const,
    valueLabelKey: (v) => `overview.workingStyleArcTiming_${v}`,
    valueTitleKey: (v) => `overview.workingStyleArcTiming_${v}_desc`,
  },
  {
    key: 'world_depth',
    labelKey: 'overview.workingStyleWorldDepth',
    values: ['shell', 'upfront'] as const,
    valueLabelKey: (v) => `overview.workingStyleWorldDepth_${v}`,
    valueTitleKey: (v) => `overview.workingStyleWorldDepth_${v}_desc`,
  },
  {
    key: 'character_depth',
    labelKey: 'overview.workingStyleCharacterDepth',
    values: ['framework', 'full'] as const,
    valueLabelKey: (v) => `overview.workingStyleCharacterDepth_${v}`,
    valueTitleKey: (v) => `overview.workingStyleCharacterDepth_${v}_desc`,
  },
  {
    key: 'post_write_depth',
    labelKey: 'overview.workingStylePostWriteDepth',
    values: POST_WRITE_DEPTH_AXES,
    valueLabelKey: (v) => `overview.workingStylePostWriteDepth_${v}`,
    valueTitleKey: (v) => `overview.workingStylePostWriteDepth_${v}_desc`,
  },
];

export function WorkingStyleSection() {
  const { prefs, updateField, projectDocumentHydrated, currentProject, resolvedLocale } =
    useAppStore(
      useShallow((s) => ({
        prefs: s.creativeFields.creative_preferences as CreativePreferences | undefined,
        updateField: s.updateField,
        projectDocumentHydrated: s.projectDocumentHydrated,
        currentProject: s.currentProject,
        resolvedLocale: s.resolvedLocale,
      })),
    );
  const { t } = useI18n(resolvedLocale);
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);

  const setAxis = (axis: AxisKey, value: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectDocumentHydrated) return;
    updateField('creative_preferences', { ...(prefs ?? {}), [axis]: value });
  };

  // note：本地缓冲 + blur 落盘（外部落盘回声对齐后覆盖本地态）。
  const [noteDraft, setNoteDraft] = useState(prefs?.note ?? '');
  const lastSyncedNoteRef = useRef(prefs?.note ?? '');
  useEffect(() => {
    if ((prefs?.note ?? '') !== lastSyncedNoteRef.current) {
      lastSyncedNoteRef.current = prefs?.note ?? '';
      setNoteDraft(prefs?.note ?? '');
    }
  }, [prefs?.note]);
  const commitNote = () => {
    if (isSandboxShowcase) {
      if (noteDraft !== (prefs?.note ?? '')) {
        setNoteDraft(prefs?.note ?? '');
        notifySandboxReadonly(resolvedLocale);
      }
      return;
    }
    if (!projectDocumentHydrated) return;
    const trimmed = noteDraft.trim();
    if (trimmed === (prefs?.note ?? '')) return;
    const next: CreativePreferences = { ...(prefs ?? {}) };
    if (trimmed) next.note = noteDraft;
    else delete next.note;
    updateField('creative_preferences', next);
    lastSyncedNoteRef.current = trimmed ? noteDraft : '';
  };

  return (
    <section className="overview-working-style closure-card">
      <h3 className="overview-section-title">{t('overview.workingStyleSection')}</h3>

      <div className="overview-working-style-grid">
        {AXES.map(({ key, labelKey, values, valueLabelKey, valueTitleKey }) => {
          const current = prefs?.[key] as string | undefined;
          return (
            <div key={key} className="overview-contract-group overview-working-style-axis">
              <span className="overview-contract-label">{t(labelKey)}</span>
              <SegmentedControl
                variant="pill"
                size="md"
                className="overview-working-style-seg"
                aria-label={t(labelKey)}
                value={current}
                onChange={(v) => {
                  setAxis(key, v);
                }}
                options={values.map((v) => ({
                  value: v,
                  label: t(valueLabelKey(v)),
                  title: t(valueTitleKey(v)),
                }))}
                trailing={
                  current === undefined ? (
                    <span className="overview-working-style-unset">
                      {t('overview.workingStyleUnset')}
                    </span>
                  ) : undefined
                }
              />
            </div>
          );
        })}
      </div>

      <div className="overview-contract-group">
        <span className="overview-contract-label">{t('overview.workingStyleNote')}</span>
        <Textarea
          className="overview-working-style-note"
          placeholder={t('overview.workingStyleNotePlaceholder')}
          value={noteDraft}
          onChange={(e) => {
            setNoteDraft(e.target.value);
          }}
          onBlur={commitNote}
          rows={2}
        />
      </div>
    </section>
  );
}
