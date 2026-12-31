import { useState } from 'react';
import type {
  EpistemicAcquisitionTier,
  WorldEpistemicEntryDto,
  WorldEpistemicSummaryResult,
} from '@closure/shared-contracts';
import { AlertBanner } from '../../shared/components/feedback';
import { Badge, Button, FluentIcon, ToggleButton, Tooltip } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { humanizeWorldPath } from './worldLabels';
import {
  TIER_META,
  TIER_ORDER,
  findEpistemicEntryForPatch,
  formatEpistemicTierLabel,
  useWorldEpistemicSummary,
  type EpistemicBadgeInfo,
  type EpistemicTranslateOr,
} from './worldEpistemicModel';
import './world-epistemic.css';

export {
  findEpistemicEntryForPatch,
  formatEpistemicTierLabel,
  useWorldEpistemicSummary,
  type EpistemicBadgeInfo,
};

type Translate = (key: string, vars?: Record<string, string | number>) => string;

function CharacterJumpLabel({
  id,
  name,
  onJumpSubject,
}: {
  id: string;
  name: string;
  onJumpSubject?: (subjectId: string) => void;
}) {
  if (!onJumpSubject) return <strong>{name}</strong>;
  return (
    <Button
      size="small"
      appearance="transparent"
      className="world-epistemic-item__link"
      onClick={() => onJumpSubject(id)}
    >
      {name}
    </Button>
  );
}

export function EpistemicTierBadge({
  tier,
  isDefaultTier = false,
  conflictRumorCount = 0,
  tOr,
}: {
  tier: EpistemicAcquisitionTier;
  isDefaultTier?: boolean;
  conflictRumorCount?: number;
  tOr: EpistemicTranslateOr;
}) {
  const meta = TIER_META[tier];
  const label = tOr(meta.labelKey, meta.fallback);
  const tipParts = [tOr('worldState.epistemic.tierTooltip', '认知来源：{tier}', { tier: label })];
  if (isDefaultTier) {
    tipParts.push(tOr('worldState.epistemic.defaultTierNote', '未标注分级，暂按默认层级归类'));
  }
  if (conflictRumorCount > 0) {
    tipParts.push(
      tOr('worldState.epistemic.conflictCountNote', '存在 {count} 条冲突传闻', {
        count: conflictRumorCount,
      }),
    );
  }
  return (
    <Tooltip label={tipParts.join(' · ')}>
      <Badge
        shape="rounded"
        appearance="tint"
        color={meta.color}
        size="small"
        className="world-epistemic-tier-badge"
        data-world-epistemic-tier={tier}
      >
        {label}
        {conflictRumorCount > 0 ? ` · ${conflictRumorCount}` : ''}
      </Badge>
    </Tooltip>
  );
}

export function WorldEpistemicBanner({
  summary,
  onJumpSubject,
  resolveSubjectName,
  t,
  tOr,
}: {
  summary: WorldEpistemicSummaryResult | null;
  onJumpSubject?: (subjectId: string) => void;
  resolveSubjectName: (subjectId: string) => string | undefined;
  t: Translate;
  tOr: EpistemicTranslateOr;
}) {
  const [expanded, setExpanded] = useState(false);
  const conflictRumors = summary?.conflictRumors ?? [];
  const outdatedList = summary?.outdatedNpcAwareness ?? [];
  if (!summary || conflictRumors.length + outdatedList.length === 0) return null;

  return (
    <div className="world-epistemic-banner-wrap" data-world-epistemic-banner="true">
      <AlertBanner intent="warning" compact>
        <div className="world-epistemic-banner__head">
          <span className="world-epistemic-banner__counts">
            {tOr('worldState.epistemic.bannerTitle', '谣言冲突 {conflicts} · 过期认知 {outdated}', {
              conflicts: conflictRumors.length,
              outdated: outdatedList.length,
            })}
          </span>
          <Button
            size="small"
            appearance="subtle"
            className="world-epistemic-banner__toggle"
            aria-expanded={expanded}
            data-world-epistemic-banner-toggle="true"
            icon={<FluentIcon name={expanded ? 'chevronUp' : 'chevronDown'} />}
            iconPosition="after"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? tOr('worldState.epistemic.collapse', '收起')
              : tOr('worldState.epistemic.expandDetails', '展开明细')}
          </Button>
        </div>
        <CollapseMotion visible={expanded}>
          <div className="world-epistemic-details" data-world-epistemic-details="true">
            {conflictRumors.length > 0 && (
              <div className="world-epistemic-group">
                <div className="world-epistemic-group__title">
                  {tOr('worldState.epistemic.conflictGroupTitle', '谣言冲突 ({count})', {
                    count: conflictRumors.length,
                  })}
                </div>
                {conflictRumors.map((r) => (
                  <div
                    key={r.rumorId}
                    className="world-epistemic-item"
                    data-world-epistemic-conflict={r.rumorId}
                  >
                    <div className="world-epistemic-item__top">
                      <CharacterJumpLabel
                        id={r.characterId}
                        name={r.characterName}
                        onJumpSubject={onJumpSubject}
                      />
                      <EpistemicTierBadge tier={r.claimedTier} tOr={tOr} />
                      <span className="world-epistemic-item__path">
                        {humanizeWorldPath(r.factPath, t, resolveSubjectName)}
                      </span>
                    </div>
                    <div className="world-epistemic-item__diff">
                      {tOr('worldState.epistemic.knownTruthPrefix', '已知真相：')}
                      {r.knownTruthSummary}
                    </div>
                    <div className="world-epistemic-item__diff">
                      {tOr('worldState.epistemic.rumorClaimPrefix', '传闻说法：')}
                      {r.rumorClaimSummary}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {outdatedList.length > 0 && (
              <div className="world-epistemic-group">
                <div className="world-epistemic-group__title">
                  {tOr('worldState.epistemic.outdatedGroupTitle', '过期认知 ({count})', {
                    count: outdatedList.length,
                  })}
                </div>
                {outdatedList.map((item) => (
                  <div
                    key={`${item.characterId}:${item.staleFactId}:${item.currentFactId}`}
                    className="world-epistemic-item"
                    data-world-epistemic-outdated={item.staleFactId}
                  >
                    <div className="world-epistemic-item__top">
                      <CharacterJumpLabel
                        id={item.characterId}
                        name={item.characterName}
                        onJumpSubject={onJumpSubject}
                      />
                      <span className="world-epistemic-item__path">{item.predicate}</span>
                    </div>
                    <div className="world-epistemic-item__diff">
                      {tOr('worldState.epistemic.staleBeliefPrefix', '角色旧认知：')}
                      {item.staleBeliefValue}
                    </div>
                    <div className="world-epistemic-item__diff">
                      {tOr('worldState.epistemic.currentWorldPrefix', '当前事实：')}
                      {item.currentWorldValue}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </CollapseMotion>
      </AlertBanner>
    </div>
  );
}

export function WorldEpistemicTierStrip({
  summary,
  onJumpSubject,
  tOr,
}: {
  summary: WorldEpistemicSummaryResult | null;
  onJumpSubject?: (subjectId: string) => void;
  tOr: EpistemicTranslateOr;
}) {
  const [selectedTier, setSelectedTier] = useState<EpistemicAcquisitionTier | null>(null);
  if (!summary || summary.entries.length === 0) return null;
  const selectedEntries: readonly WorldEpistemicEntryDto[] = selectedTier
    ? (summary.entriesByTier[selectedTier] ?? [])
    : [];

  return (
    <div className="world-epistemic-strip" data-world-epistemic-strip="true">
      <div
        className="world-epistemic-strip__row"
        role="group"
        aria-label={tOr('worldState.epistemic.stripAria', '认知层级筛选')}
      >
        {TIER_ORDER.map((tier) => {
          const count = summary.tierCounts[tier] ?? 0;
          const active = selectedTier === tier;
          return (
            <ToggleButton
              key={tier}
              size="small"
              appearance="subtle"
              checked={active}
              className="world-epistemic-tier-chip"
              data-world-epistemic-filter-tier={tier}
              disabled={count === 0 && !active}
              onClick={() => setSelectedTier((cur) => (cur === tier ? null : tier))}
            >
              <span>{formatEpistemicTierLabel(tier, tOr)}</span>
              <span className="world-epistemic-tier-chip__count">{count}</span>
            </ToggleButton>
          );
        })}
      </div>
      {selectedTier !== null && selectedEntries.length > 0 && (
        <div className="world-epistemic-entries-list" data-world-epistemic-tier-list={selectedTier}>
          {selectedEntries.slice(0, 12).map((entry) => (
            <div
              key={`${entry.characterId}:${entry.factPath}`}
              className="world-epistemic-item"
              data-world-epistemic-entry={entry.factKey}
            >
              <div className="world-epistemic-item__top">
                <CharacterJumpLabel
                  id={entry.characterId}
                  name={entry.characterName}
                  onJumpSubject={onJumpSubject}
                />
                <EpistemicTierBadge
                  tier={entry.acquisitionTier}
                  isDefaultTier={entry.isDefaultTier}
                  conflictRumorCount={entry.conflictRumorCount}
                  tOr={tOr}
                />
              </div>
              <div className="world-epistemic-item__diff">
                {entry.factKey}: {entry.valuePreview}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
