import { useMemo, useState } from 'react';
import type { EpisodeOutline } from '@closure/shared-contracts/renderer';
import { Badge, Button, FluentIcon, Select } from '../../../shared/components/fluent';
import { PanelShell } from '../../../shared/components/panel';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import {
  layerRank,
  ONION_DEFAULTS,
  ONION_KEYS,
  readArcBeats,
  readCoreCharacters,
  readTolerantGrowthCurves,
  STAGNATION_THRESHOLD,
} from './arcsDecisionsModel';
import { StoryDecisionsSection } from './StoryDecisionsSection';

type ArcsSectionFilter = 'all' | 'arcs' | 'decisions';
type TierFilter = 'all' | 'S' | 'A';

export interface ArcsAndDecisionsPanelProps {
  allowAdult: boolean;
  resolvedLocale: string;
  onJumpToSettingCard?: (cardId: string) => void;
  onDecisionsCountChange?: (count: number) => void;
}

export function ArcsAndDecisionsPanel({
  allowAdult,
  resolvedLocale,
  onJumpToSettingCard,
  onDecisionsCountChange,
}: ArcsAndDecisionsPanelProps) {
  const { tOr } = useI18n(resolvedLocale);
  const rawAssetCards = useAppStore((s) => s.creativeFields.asset_cards);
  const rawGrowthCurve = useAppStore((s) => s.creativeFields.growth_curve);
  const rawArcRegistry = useAppStore((s) => s.creativeFields.arc_registry);
  const rawEpisodes = useAppStore((s) => s.creativeFields.episode_outlines);
  const novelChaptersLen = useAppStore((s) => s.novelChapters.length);

  const [sectionFilter, setSectionFilter] = useState<ArcsSectionFilter>('all');
  const [tierFilter, setTierFilter] = useState<TierFilter>('all');
  const [creatingAdr, setCreatingAdr] = useState(false);

  const episodes = useMemo<EpisodeOutline[]>(
    () => (Array.isArray(rawEpisodes) ? rawEpisodes : []),
    [rawEpisodes],
  );
  const coreChars = useMemo(
    () => readCoreCharacters(rawAssetCards, allowAdult),
    [rawAssetCards, allowAdult],
  );
  const curveByChar = useMemo(() => readTolerantGrowthCurves(rawGrowthCurve), [rawGrowthCurve]);
  const arcBeats = useMemo(() => readArcBeats(rawArcRegistry), [rawArcRegistry]);

  const currentOrdinal = useMemo(() => {
    let maxBeat = 0;
    for (const b of arcBeats) {
      if (typeof b.episodeIndex === 'number' && b.episodeIndex > maxBeat) maxBeat = b.episodeIndex;
    }
    return Math.max(novelChaptersLen - 1, maxBeat, 0);
  }, [arcBeats, novelChaptersLen]);

  const arcRows = useMemo(
    () =>
      coreChars
        .filter((c) => tierFilter === 'all' || c.tier === tierFilter)
        .map((char) => {
          const curve = curveByChar.get(char.id);
          const ref = `growth:${char.id}`;
          const beats = arcBeats.filter((b) => b.arcRef === ref);
          const closed = beats.some((b) => b.action === 'close');
          const lastIdx = beats.reduce(
            (m, b) => (typeof b.episodeIndex === 'number' ? Math.max(m, b.episodeIndex) : m),
            -1,
          );
          const gap = lastIdx >= 0 ? Math.max(0, currentOrdinal - lastIdx) : 0;
          const stagnant = !closed && lastIdx >= 0 && gap > STAGNATION_THRESHOLD;
          let maxLayer = 0;
          for (const tp of curve?.turning_points ?? []) {
            maxLayer = Math.max(maxLayer, layerRank(tp.revealLayer));
          }
          for (const b of beats) maxLayer = Math.max(maxLayer, layerRank(b.revealLayer));
          return {
            char,
            curve,
            beats,
            closed,
            stagnant,
            gap,
            onionLevel: maxLayer > 0 ? maxLayer : curve ? 1 : 0,
          };
        }),
    [coreChars, tierFilter, curveByChar, arcBeats, currentOrdinal],
  );

  const showArcs = sectionFilter === 'all' || sectionFilter === 'arcs';
  const showDecisions = sectionFilter === 'all' || sectionFilter === 'decisions';

  return (
    <PanelShell
      surface="layer"
      fill={false}
      className="pa-panel-stack"
      data-testid="arcs-decisions-panel"
    >
      <div className="pa-toolbar">
        <div className="pa-toolbar-group">
          <SegmentedControl<ArcsSectionFilter>
            size="sm"
            variant="pill"
            value={sectionFilter}
            onChange={setSectionFilter}
            aria-label={tOr('structure.v3.arcs.sectionAria', '弧光与决策筛选')}
            options={[
              { value: 'all', label: tOr('structure.v3.arcs.filterAll', '全部') },
              { value: 'arcs', label: tOr('structure.v3.arcs.filterArcs', '角色弧光') },
              { value: 'decisions', label: tOr('structure.v3.arcs.filterDecisions', '创作决策') },
            ]}
          />
          {showArcs && (
            <Select
              className="pa-filter-select"
              size="small"
              value={tierFilter}
              onChange={(_, d) => setTierFilter(d.value as TierFilter)}
              aria-label={tOr('structure.v3.arcs.tierFilterAria', '角色梯级筛选')}
            >
              <option value="all">{tOr('structure.v3.arcs.tierAll', 'S/A 全部核心角色')}</option>
              <option value="S">{tOr('structure.v3.arcs.tierS', '仅 S 级主角')}</option>
              <option value="A">{tOr('structure.v3.arcs.tierA', '仅 A 级核心')}</option>
            </Select>
          )}
        </div>
        {showDecisions && (
          <Button
            appearance="outline"
            size="small"
            icon={<FluentIcon name="add" />}
            onClick={() => setCreatingAdr((v) => !v)}
          >
            {tOr('structure.v3.adr.newDecision', '新建决策')}
          </Button>
        )}
      </div>

      {showArcs && (
        <div className="pa-section-card" data-testid="character-arcs-section">
          <div className="pa-section-head">
            <div className="pa-section-title-row">
              <FluentIcon name="people" />
              <span className="pa-section-title">
                {tOr('structure.v3.arcs.cardTitle', '全书 S/A 角色弧光与成长雷达')}
              </span>
              <Badge appearance="tint" size="small" className="pa-badge-sm pa-tabular">
                {arcRows.length}
              </Badge>
            </div>
            <span className="pa-section-meta">
              {tOr(
                'structure.v3.arcs.cardSubtitle',
                '监控五层剥洋葱进度、退步记录与超过 10 章无推进停滞',
              )}
            </span>
          </div>
          {arcRows.length === 0 ? (
            <div className="pa-empty-box">
              {tOr('structure.v3.arcs.empty', '暂无 S/A 级核心角色卡，请先在设定集标记角色梯级。')}
            </div>
          ) : (
            <div className="pa-arc-grid">
              {arcRows.map(({ char, curve, beats, closed, stagnant, gap, onionLevel }) => (
                <div key={char.id} className="pa-arc-card" data-testid={`arc-card-${char.id}`}>
                  <div className="pa-arc-head">
                    <div className="pa-toolbar-group">
                      <span className="pa-arc-name">{char.name}</span>
                      <Badge
                        appearance="tint"
                        color={char.tier === 'S' ? 'brand' : 'informative'}
                        size="small"
                        className="pa-badge-sm"
                      >
                        {char.tier}
                      </Badge>
                    </div>
                    {closed ? (
                      <Badge appearance="tint" color="success" size="small" className="pa-badge-sm">
                        {tOr('structure.v3.arcs.arcClosed', '已闭合')}
                      </Badge>
                    ) : stagnant ? (
                      <Badge
                        appearance="tint"
                        color="warning"
                        size="small"
                        className="pa-badge-sm pa-tabular"
                        data-testid={`arc-stagnant-${char.id}`}
                      >
                        {tOr('structure.v3.arcs.stagnantBadge', '超过 10 章无推进（{n} 章）', {
                          n: gap,
                        })}
                      </Badge>
                    ) : (
                      <span className="pa-section-meta pa-tabular">
                        {tOr('structure.v3.arcs.beatCount', '{n} 节拍', { n: beats.length })}
                      </span>
                    )}
                  </div>
                  <div className="pa-adr-meta">
                    {curve
                      ? `${curve.start_state || '—'} → ${curve.end_state || tOr('structure.v3.arcs.inProgress', '演化中')}`
                      : tOr('structure.v3.arcs.noCurveYet', '尚未配置成长曲线起点与终点')}
                  </div>
                  <div
                    className="pa-onion-bar"
                    aria-label={tOr('structure.v3.arcs.onionAria', '五层剥洋葱进度')}
                  >
                    {ONION_KEYS.map((k, idx) => (
                      <span
                        key={k}
                        className={`pa-onion-step${idx + 1 < onionLevel ? ' pa-onion-step--done' : idx + 1 === onionLevel ? ' pa-onion-step--curr' : ''}`}
                      >
                        {tOr(`structure.v3.arcs.onion.${k}`, ONION_DEFAULTS[k])}
                      </span>
                    ))}
                  </div>
                  {curve && curve.regressions.length > 0 && (
                    <div className="pa-regression-list" data-testid={`arc-regressions-${char.id}`}>
                      <strong>{tOr('structure.v3.arcs.regressionsLabel', '退步记录')}</strong>
                      {curve.regressions.map((reg, i) => (
                        <span key={`${char.id}-reg-${i}`}>{reg}</span>
                      ))}
                    </div>
                  )}
                  <div className="pa-editor-actions">
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="openInNew" />}
                      onClick={() => onJumpToSettingCard?.(char.id)}
                      data-testid={`arc-jump-card-${char.id}`}
                    >
                      {tOr('structure.v3.arcs.jumpSettingCard', '跳至设定卡')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {showDecisions && (
        <StoryDecisionsSection
          allowAdult={allowAdult}
          resolvedLocale={resolvedLocale}
          episodes={episodes}
          creatingAdr={creatingAdr}
          onCloseCreate={() => setCreatingAdr(false)}
          onDecisionsCountChange={onDecisionsCountChange}
        />
      )}
    </PanelShell>
  );
}
