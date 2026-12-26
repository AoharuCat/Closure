import { useMemo } from 'react';
import {
  BUILTIN_WORLD_SIM_PRESET_PACKS,
  resolveWorldSimPresetPackForGenres,
  type WorldSimAutonomyMode,
  type WorldSimGenrePresetPack,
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
} from '../../../shared/components/fluent';
import { useDialogMotion } from '../../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../../shared/store/modalStackStore';
import type { Translate } from '../worldLabels';

export interface StarterPackDialogProps {
  open: boolean;
  onClose: () => void;
  genreTags: readonly string[];
  busy: boolean;
  isSandboxShowcase: boolean;
  onApply: (pack: WorldSimGenrePresetPack, mode: WorldSimAutonomyMode) => void;
  t: Translate;
}

export function StarterPackDialog({
  open,
  onClose,
  genreTags,
  busy,
  isSandboxShowcase,
  onApply,
  t,
}: StarterPackDialogProps) {
  useModalStackRegistration('world-sim-starter-pack', open, 'dialog', onClose);
  const dialogMotion = useDialogMotion();

  const orderedPacks = useMemo(() => {
    const rec = resolveWorldSimPresetPackForGenres(genreTags);
    return [...BUILTIN_WORLD_SIM_PRESET_PACKS].sort((a, b) => {
      if (rec && a.presetId === rec.presetId) return -1;
      if (rec && b.presetId === rec.presetId) return 1;
      return 0;
    });
  }, [genreTags]);

  const recommendedId = useMemo(
    () => resolveWorldSimPresetPackForGenres(genreTags)?.presetId ?? null,
    [genreTags],
  );

  return (
    <Dialog open={open} onOpenChange={(_, data) => !data.open && onClose()} {...dialogMotion}>
      <DialogSurface className="closure-global-dialog">
        <DialogBody>
          <DialogTitle>{t('worldState.sim.starterPackTitle')}</DialogTitle>
          <DialogContent>
            <p className="ws-card__muted" style={{ marginTop: 0 }}>
              {t('worldState.sim.starterPackDesc')}
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
              {orderedPacks.map((pack) => {
                const isRec = pack.presetId === recommendedId;
                return (
                  <div
                    key={pack.presetId}
                    className="ws-card"
                    data-starter-pack-card={pack.presetId}
                  >
                    <div className="ws-card__top">
                      <div className="ws-card__title">{pack.name}</div>
                      {isRec && (
                        <Badge shape="rounded" appearance="tint" color="brand" size="small">
                          {t('worldState.sim.starterPackRecommendedBadge')}
                        </Badge>
                      )}
                    </div>
                    <div className="ws-card__muted">{pack.summary}</div>
                    <div className="ws-card__meta">
                      <span>
                        {t('worldState.sim.starterPackMeta', {
                          clocks: pack.factionClockTemplates.length,
                          actors: pack.actorAgendaTemplates.length,
                        })}
                      </span>
                    </div>
                    <div className="ws-card__actions">
                      <Button
                        size="small"
                        appearance={isRec ? 'primary' : 'secondary'}
                        disabled={busy || isSandboxShowcase}
                        onClick={() => onApply(pack, pack.recommendedAutonomyMode)}
                      >
                        {t('worldState.sim.starterPackBtn')}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              {t('worldState.back')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
