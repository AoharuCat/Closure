import { useState } from 'react';
import { Badge, Button, FluentIcon, controlSize } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { ForwardForeshadowDialog } from './ForwardForeshadowDialog';
import type { TwistFairnessAudit } from './twistFairnessModel';

type TwistFairnessCardProps = {
  audit: TwistFairnessAudit;
  /** Optional handler to bind a disguiser character card onto the current twist scene. */
  onBindDisguiser?: (characterId: string) => void;
  readOnly?: boolean;
};

/**
 * Reusable `🎭 反转公平性三件套` card rendered inside `SceneDetailPane`,
 * `PromiseDetailPane`, and linked from `ValidationOverlay` twist fairness checks:
 *  1. Associated disguiser character (`⑥伪装人物` / `masqueradeIdentities`)
 *  2. Prior foreshadow count (`已埋 X / 需 ≥ 2 处`)
 *  3. `[+ 1 键向前补埋伏笔]` Fluent Dialog
 */
export function TwistFairnessCard({
  audit,
  onBindDisguiser,
  readOnly = false,
}: TwistFairnessCardProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const { t } = useI18n(resolvedLocale);
  const isSandboxShowcase = readOnly || isSandboxShowcaseMeta(currentProject);
  const [dialogOpen, setDialogOpen] = useState(false);

  if (!audit.isTwist) return null;

  const cleanTitle = t('sceneDetail.twistFairness.title').replace(/^🎭\s*/, '');
  const cleanPlantLabel = t('sceneDetail.twistFairness.plantButton')
    .replace(/^\+\s*/, '')
    .replace(/^1\s*键/, '一键');

  return (
    <section
      className={`twist-fairness-card${audit.isFair ? ' twist-fairness-card--fair' : ' twist-fairness-card--warn'}`}
      data-twist-fairness-card="true"
      data-twist-fair={audit.isFair ? 'true' : 'false'}
      data-twist-prior-count={audit.priorCount}
      aria-label={cleanTitle}
    >
      <div className="twist-fairness-card__header">
        <span className="twist-fairness-card__title">
          <FluentIcon name="sparkle" width={14} height={14} />
          <span>{cleanTitle}</span>
        </span>
        {audit.twistType && (
          <Badge appearance="tint" color="informative">
            {audit.twistType}
          </Badge>
        )}
      </div>

      {/* ① 关联伪装人物（⑥伪装人物 / masqueradeIdentities） */}
      <div className="twist-fairness-card__row" data-twist-section="disguisers">
        <span className="twist-fairness-card__label">
          {t('sceneDetail.twistFairness.disguiserLabel')}
        </span>
        <div className="twist-fairness-card__disguisers">
          {audit.disguisers.length > 0 ? (
            audit.disguisers.map((d) => (
              <span key={d.id} className="twist-fairness-card__pill" data-twist-disguiser-id={d.id}>
                <span>{d.name}</span>
                {d.masquerades.length > 0 && (
                  <span className="twist-fairness-card__mask">
                    {`(${d.masquerades.map((m) => m.codename).join(' / ')})`}
                  </span>
                )}
              </span>
            ))
          ) : (
            <span className="twist-fairness-card__empty">
              {t('sceneDetail.twistFairness.noDisguiserBound')}
            </span>
          )}
          {!isSandboxShowcase && onBindDisguiser && audit.unboundDisguisers.length > 0 && (
            <div className="twist-fairness-card__bind-row">
              {audit.unboundDisguisers.slice(0, 3).map((cand) => (
                <Button
                  key={cand.id}
                  size={controlSize.compact}
                  appearance="subtle"
                  data-action="bind-disguiser"
                  data-character-id={cand.id}
                  onClick={() => onBindDisguiser(cand.id)}
                >
                  {t('sceneDetail.twistFairness.bindDisguiser', { name: cand.name })}
                </Button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ② 前置伏笔计数（已埋 X / 需 ≥ 2 处） */}
      <div className="twist-fairness-card__row" data-twist-section="count">
        <span className="twist-fairness-card__label">
          {t('sceneDetail.twistFairness.priorCountLabel')}
        </span>
        <div className="twist-fairness-card__count-line">
          <span
            className={`twist-fairness-card__count-pill${audit.isFair ? ' twist-fairness-card__count-pill--fair' : ' twist-fairness-card__count-pill--warn'}`}
            data-twist-count-text="true"
          >
            {t('sceneDetail.twistFairness.priorCountText', {
              count: audit.priorCount,
              required: audit.minRequired,
            })}
          </span>
          {audit.priorHits.length > 0 && (
            <ul className="twist-fairness-card__hits">
              {audit.priorHits.map((hit) => (
                <li key={hit.id}>
                  {hit.chapterIndex !== undefined
                    ? `${t('structure.workbench.chapterColumn', { n: hit.chapterIndex + 1 })} · ${hit.title}`
                    : hit.title}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* ③ [+ 1 键向前补埋伏笔] */}
      <div className="twist-fairness-card__actions">
        <Button
          size={controlSize.compact}
          appearance={audit.isFair ? 'secondary' : 'primary'}
          icon={<FluentIcon name="add" />}
          data-action="open-forward-foreshadow"
          disabled={isSandboxShowcase}
          onClick={() => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(resolvedLocale);
              return;
            }
            setDialogOpen(true);
          }}
        >
          {cleanPlantLabel}
        </Button>
      </div>

      <ForwardForeshadowDialog open={dialogOpen} onOpenChange={setDialogOpen} audit={audit} />
    </section>
  );
}
