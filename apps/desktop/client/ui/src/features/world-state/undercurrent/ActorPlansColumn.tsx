import { useMemo, useState } from 'react';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  type ActorAgendaClock,
  type WorldSimV2OverrideAction,
  type WorldSimV2OverrideItemKind,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Input,
  ProgressBar,
  Tooltip,
} from '../../../shared/components/fluent';
import { EmptyState } from '../../../shared/components/EmptyState';
import { useDialogMotion } from '../../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../../shared/store/modalStackStore';
import type { Translate } from '../worldLabels';

export interface CandidateActorOption {
  id: string;
  name: string;
}

export interface ActorPlansColumnProps {
  actors: readonly ActorAgendaClock[];
  candidateActors: readonly CandidateActorOption[];
  lockedActorIds: ReadonlySet<string>;
  mutating: boolean;
  isSandboxShowcase: boolean;
  resolveEpisodeLabel: (episodeId?: string) => string | null;
  onOverrideItem: (input: {
    itemKind: WorldSimV2OverrideItemKind;
    itemId: string;
    action: WorldSimV2OverrideAction;
  }) => void;
  onPromoteActor: (actorId: string) => void;
  onFocusActorOnGraph: (actorId: string) => void;
  onOpenActorCard: (actorId: string) => void;
  t: Translate;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function sortByUrgency(actors: readonly ActorAgendaClock[]): ActorAgendaClock[] {
  return [...actors].sort((a, b) => {
    const sa =
      a.flipThreshold.currentPressure +
      (a.flipThreshold.triggered ? 120 : 0) +
      (a.tier === 'S' ? 10 : 0) -
      (a.authorOverride === 'ignored' ? 120 : 0);
    const sb =
      b.flipThreshold.currentPressure +
      (b.flipThreshold.triggered ? 120 : 0) +
      (b.tier === 'S' ? 10 : 0) -
      (b.authorOverride === 'ignored' ? 120 : 0);
    return sb - sa;
  });
}

export function ActorPlansColumn({
  actors,
  candidateActors,
  lockedActorIds,
  mutating,
  isSandboxShowcase,
  resolveEpisodeLabel,
  onOverrideItem,
  onPromoteActor,
  onFocusActorOnGraph,
  onOpenActorCard,
  t,
}: ActorPlansColumnProps) {
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [search, setSearch] = useState('');
  useModalStackRegistration('world-sim-promote-actor', promoteOpen, 'dialog', () =>
    setPromoteOpen(false),
  );
  const dialogMotion = useDialogMotion();

  const sortedActors = useMemo(() => sortByUrgency(actors), [actors]);
  const existingIds = useMemo(() => new Set(actors.map((a) => a.actorId)), [actors]);
  const promotable = useMemo(() => {
    const q = search.trim().toLowerCase();
    return candidateActors.filter(
      (c) => !existingIds.has(c.id) && (!q || c.name.toLowerCase().includes(q)),
    );
  }, [candidateActors, existingIds, search]);

  return (
    <section className="ws-scroll-pane ws-scroll-pane--bordered" data-ws-col="actors">
      <div className="ws-section-head">
        <h3 className="ws-section-title">
          <FluentIcon name="people" />
          {t('worldState.sim.sectionActorsTitle')}
        </h3>
        <div className="ws-section-head__right">
          <span className="ws-section-count">{actors.length}</span>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="add" />}
            disabled={mutating}
            data-world-sim-promote-open="true"
            onClick={() => setPromoteOpen(true)}
          >
            {t('worldSandbox.promoteActor')}
          </Button>
        </div>
      </div>

      {sortedActors.length === 0 ? (
        <EmptyState
          decorated={false}
          title={t('worldState.sim.sectionActorsTitle')}
          description={t('worldState.sim.actorsEmpty')}
          actions={
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="add" />}
              onClick={() => setPromoteOpen(true)}
            >
              {t('worldSandbox.promoteActor')}
            </Button>
          }
        />
      ) : (
        <div className="ws-actor-grid">
          {sortedActors.map((actor) => {
            const pct = clampPct(actor.flipThreshold.currentPressure);
            const isFlipped = actor.flipThreshold.triggered;
            const isNear = !isFlipped && pct >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD;
            const isLocked = lockedActorIds.has(actor.actorId);
            const isMuted =
              actor.authorOverride === 'deferred' || actor.authorOverride === 'ignored';
            const collisionEp = resolveEpisodeLabel(actor.nextCollisionEpisodeId);
            const doneSteps = actor.steps.filter(
              (s) => s.status === 'completed_offstage' || s.status === 'manifested_in_prose',
            ).length;
            return (
              <div
                key={actor.clockId}
                className={`ws-card${isFlipped ? ' ws-card--danger' : isNear ? ' ws-card--warn' : ''}`}
                data-world-sim-actor={actor.actorId}
              >
                <div className="ws-card__top">
                  <div className="ws-card__title ws-actor-title">
                    <Badge
                      shape="rounded"
                      appearance="tint"
                      color={actor.tier === 'S' ? 'brand' : 'informative'}
                      size="small"
                    >
                      {actor.tier}
                    </Badge>
                    <span>{actor.actorName}</span>
                    {isLocked && (
                      <Tooltip label={t('worldState.sim.actorLockedTip')}>
                        <FluentIcon name="shield" className="ws-actor-lock-icon" />
                      </Tooltip>
                    )}
                  </div>
                  <Badge
                    shape="rounded"
                    appearance="tint"
                    color={isFlipped ? 'danger' : isNear ? 'warning' : 'success'}
                    size="small"
                  >
                    {isFlipped
                      ? t('worldState.sim.actorStatusFlipped')
                      : isNear
                        ? t('worldState.sim.actorStatusNearFlip')
                        : t('worldSandbox.actorSafe')}
                  </Badge>
                </div>

                <div className="ws-card__meta">
                  <span>{t('worldState.sim.flipThreshold', { pct })}</span>
                  <span>
                    {t('worldState.sim.actorStepProgress', {
                      done: doneSteps,
                      total: actor.steps.length,
                    })}
                  </span>
                </div>
                <ProgressBar
                  value={pct / 100}
                  color={isFlipped ? 'error' : isNear ? 'warning' : 'brand'}
                  aria-label={t('worldState.sim.actorProgressAria', {
                    name: actor.actorName,
                    pct,
                  })}
                />

                <div className="ws-card__muted">
                  <strong>{t('worldSandbox.actorSurfacePrefix')}</strong>
                  {actor.publicStance}
                </div>
                <div className="ws-card__desc">
                  <strong>{t('worldSandbox.actorHiddenPrefix')}</strong>
                  {actor.privateScheme}
                </div>
                <div className="ws-card__meta">
                  <span>
                    {collisionEp
                      ? t('worldState.sim.nextCollisionAt', { episode: collisionEp })
                      : actor.nextCollisionHint || t('worldState.sim.nextCollisionUnknown')}
                  </span>
                </div>

                <div className="ws-card__actions">
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="people" />}
                    onClick={() => onFocusActorOnGraph(actor.actorId)}
                  >
                    {t('worldState.sim.focusOnGraph')}
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="book" />}
                    onClick={() => onOpenActorCard(actor.actorId)}
                  >
                    {t('worldState.sim.openActorCard')}
                  </Button>
                  {isMuted ? (
                    <Button
                      size="small"
                      appearance="subtle"
                      disabled={mutating}
                      onClick={() =>
                        onOverrideItem({
                          itemKind: 'actor_agenda',
                          itemId: actor.clockId,
                          action: 'restore',
                        })
                      }
                    >
                      {t('worldState.sim.restoreItem')}
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      appearance="subtle"
                      disabled={mutating}
                      onClick={() =>
                        onOverrideItem({
                          itemKind: 'actor_agenda',
                          itemId: actor.clockId,
                          action: 'defer',
                        })
                      }
                    >
                      {t('worldSandbox.actorDeferBtn')}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Dialog
        open={promoteOpen}
        onOpenChange={(_, data) => !data.open && setPromoteOpen(false)}
        {...dialogMotion}
      >
        <DialogSurface className="closure-global-dialog">
          <DialogBody>
            <DialogTitle>{t('worldSandbox.promoteActorTitle')}</DialogTitle>
            <DialogContent>
              <Input
                size="small"
                contentBefore={<FluentIcon name="search" />}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('worldSandbox.promoteActorSearch')}
              />
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 'var(--space-2xs)',
                  marginTop: 'var(--space-xs)',
                  maxHeight: '280px',
                  overflowY: 'auto',
                }}
              >
                {promotable.length === 0 ? (
                  <EmptyState decorated={false} title={t('worldSandbox.promoteActorEmpty')} />
                ) : (
                  promotable.map((cand) => (
                    <div key={cand.id} className="ws-card">
                      <div className="ws-card__top">
                        <span className="ws-card__title">{cand.name}</span>
                        <Button
                          size="small"
                          appearance="primary"
                          disabled={mutating || isSandboxShowcase}
                          onClick={() => {
                            onPromoteActor(cand.id);
                            setPromoteOpen(false);
                          }}
                        >
                          {t('worldSandbox.promoteActor')}
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setPromoteOpen(false)}>
                {t('worldState.back')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </section>
  );
}
