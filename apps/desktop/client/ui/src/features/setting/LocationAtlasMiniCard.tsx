import { useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { MapRegular, SparkleRegular } from '@fluentui/react-icons';
import type { AssetCard } from '@closure/shared-contracts';
import type {
  AtlasCharacterPlacement,
  AtlasSnapshotLocationBinding,
  AtlasTerritoryOverlay,
} from '../../shared/api/atlasEcosystem';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

export interface LocationAtlasMiniCardProps {
  card: AssetCard;
  projectPath?: string;
  readOnly?: boolean;
}

type MiniSvgPoint = {
  id: string;
  x: number;
  y: number;
  status: 'open' | 'conditional' | 'blocked' | 'secret' | 'unknown';
};

const SVG_W = 112;
const SVG_H = 64;
const CENTER_X = 56;
const CENTER_Y = 32;

function computeNeighborCoords(binding: AtlasSnapshotLocationBinding): MiniSvgPoint[] {
  const neighbors = (binding.neighbors ?? []).slice(0, 6);
  if (neighbors.length === 0) return [];
  const origin = binding.position;
  return neighbors.map((nb, index) => {
    let angle = (index / neighbors.length) * Math.PI * 2 - Math.PI / 2;
    if (origin && nb.position) {
      const dx = nb.position.x - origin.x;
      const dy = nb.position.y - origin.y;
      if (Math.hypot(dx, dy) > 1e-4) {
        angle = Math.atan2(dy, dx);
      }
    }
    const x = Math.round(CENTER_X + Math.cos(angle) * 34);
    const y = Math.round(CENTER_Y + Math.sin(angle) * 19);
    return {
      id: nb.connectionId || nb.objectId,
      x: Math.max(10, Math.min(SVG_W - 10, x)),
      y: Math.max(10, Math.min(SVG_H - 10, y)),
      status: nb.passableStatus,
    };
  });
}

function resolveLocationStateInfo(
  binding: AtlasSnapshotLocationBinding,
  t: (key: string) => string,
): { label: string; tone: 'normal' | 'damage' | 'fog' } {
  if (binding.fogVisibility === 'secret_author_only') {
    return { label: t('settingPage.atlasMini.stateSecret'), tone: 'fog' };
  }
  const st = (binding.storyState ?? '').toLowerCase();
  if (st.includes('destroy') || st.includes('ruin')) {
    return { label: t('settingPage.atlasMini.stateDestroyed'), tone: 'damage' };
  }
  if (st.includes('seal') || st.includes('block')) {
    return { label: t('settingPage.atlasMini.stateSealed'), tone: 'damage' };
  }
  if (st.includes('damage') || Boolean(binding.damageSummary)) {
    return { label: t('settingPage.atlasMini.stateDamaged'), tone: 'damage' };
  }
  return { label: t('settingPage.atlasMini.stateIntact'), tone: 'normal' };
}

function LocationThumbnailSvg({
  binding,
  title,
  ariaLabel,
}: {
  binding: AtlasSnapshotLocationBinding | null;
  title: string;
  ariaLabel: string;
}) {
  const neighborPoints = useMemo(() => (binding ? computeNeighborCoords(binding) : []), [binding]);

  return (
    <svg
      className="card-atlas-mini__svg"
      width={SVG_W}
      height={SVG_H}
      viewBox={`0 0 ${SVG_W} ${SVG_H}`}
      role="img"
      aria-label={ariaLabel}
      data-atlas-mini-svg={binding ? 'mapped' : 'unmapped'}
    >
      <title>{title}</title>
      <rect
        x="0.5"
        y="0.5"
        width={SVG_W - 1}
        height={SVG_H - 1}
        rx="6"
        className="card-atlas-mini__svg-bg"
      />
      <line x1="28" y1="1" x2="28" y2={SVG_H - 1} className="card-atlas-mini__svg-grid" />
      <line x1="56" y1="1" x2="56" y2={SVG_H - 1} className="card-atlas-mini__svg-grid" />
      <line x1="84" y1="1" x2="84" y2={SVG_H - 1} className="card-atlas-mini__svg-grid" />
      <line x1="1" y1="32" x2={SVG_W - 1} y2="32" className="card-atlas-mini__svg-grid" />

      {binding ? (
        <>
          {neighborPoints.map((pt) => (
            <line
              key={`edge-${pt.id}`}
              x1={CENTER_X}
              y1={CENTER_Y}
              x2={pt.x}
              y2={pt.y}
              className={`card-atlas-mini__svg-edge card-atlas-mini__svg-edge--${pt.status}`}
            />
          ))}
          {neighborPoints.map((pt) => (
            <circle
              key={`node-${pt.id}`}
              cx={pt.x}
              cy={pt.y}
              r="3.5"
              className="card-atlas-mini__svg-neighbor"
            />
          ))}
          <circle
            cx={CENTER_X}
            cy={CENTER_Y}
            r="9"
            className={
              binding.fogVisibility === 'secret_author_only' || binding.fogVisibility === 'rumored'
                ? 'card-atlas-mini__svg-halo card-atlas-mini__svg-halo--fog'
                : binding.damageSummary ||
                    binding.storyState === 'destroyed' ||
                    binding.storyState === 'damaged'
                  ? 'card-atlas-mini__svg-halo card-atlas-mini__svg-halo--damage'
                  : 'card-atlas-mini__svg-halo'
            }
          />
          <circle cx={CENTER_X} cy={CENTER_Y} r="4.5" className="card-atlas-mini__svg-center" />
        </>
      ) : (
        <>
          <rect
            x="16"
            y="12"
            width="80"
            height="40"
            rx="5"
            className="card-atlas-mini__svg-placeholder"
          />
          <circle
            cx={CENTER_X}
            cy={CENTER_Y}
            r="4"
            className="card-atlas-mini__svg-placeholder-dot"
          />
        </>
      )}
    </svg>
  );
}

export function LocationAtlasMiniCard({
  card,
  projectPath: propProjectPath,
  readOnly = false,
}: LocationAtlasMiniCardProps) {
  const { storeProjectPath, resolvedLocale, openWorldMap, focusWorldMap, navigateFromAtlas } =
    useAppStore(
      useShallow((s) => ({
        storeProjectPath: s.currentProject?.path,
        resolvedLocale: s.resolvedLocale,
        openWorldMap: s.openWorldMap,
        focusWorldMap: s.focusWorldMap,
        navigateFromAtlas: s.navigateFromAtlas,
      })),
    );
  const {
    atlasSnapshot,
    atlasSnapshotProjectPath,
    atlasSnapshotLoading,
    atlasBootstrapBusy,
    refreshAtlasSnapshot,
    bootstrapAtlasNodes,
  } = useAtlasEcosystemStore(
    useShallow((s) => ({
      atlasSnapshot: s.atlasSnapshot,
      atlasSnapshotProjectPath: s.atlasSnapshotProjectPath,
      atlasSnapshotLoading: s.atlasSnapshotLoading,
      atlasBootstrapBusy: s.atlasBootstrapBusy,
      refreshAtlasSnapshot: s.refreshAtlasSnapshot,
      bootstrapAtlasNodes: s.bootstrapAtlasNodes,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const effectiveProjectPath = propProjectPath ?? storeProjectPath;

  useEffect(() => {
    if (!effectiveProjectPath) return;
    if (typeof window === 'undefined' || !getDesktopNamespace('atlas')) return;
    if (atlasSnapshotLoading) return;
    if (atlasSnapshot !== null && sameProjectPath(atlasSnapshotProjectPath, effectiveProjectPath))
      return;
    void refreshAtlasSnapshot(effectiveProjectPath);
  }, [
    effectiveProjectPath,
    atlasSnapshot,
    atlasSnapshotProjectPath,
    atlasSnapshotLoading,
    refreshAtlasSnapshot,
  ]);

  const locationBinding = useMemo<AtlasSnapshotLocationBinding | null>(() => {
    if (card.type !== 'location' || !atlasSnapshot?.hasAtlas) return null;
    return (
      atlasSnapshot.locationBindings.find((b) => b.locationId === card.id) ??
      atlasSnapshot.locationBindings.find((b) => b.title.trim() === card.name.trim()) ??
      null
    );
  }, [card.id, card.name, card.type, atlasSnapshot]);

  const characterPlacement = useMemo<AtlasCharacterPlacement | null>(() => {
    if (card.type !== 'character' || !atlasSnapshot?.hasAtlas) return null;
    return (
      atlasSnapshot.characterPlacements.find(
        (p) => p.sourceCardId === card.id || p.characterId === card.id,
      ) ??
      atlasSnapshot.characterPlacements.find((p) => p.name.trim() === card.name.trim()) ??
      null
    );
  }, [card.id, card.name, card.type, atlasSnapshot]);

  const factionTerritories = useMemo<AtlasTerritoryOverlay[]>(() => {
    if (card.type !== 'organization' || !atlasSnapshot?.hasAtlas) return [];
    return atlasSnapshot.territoryOverlays.filter(
      (ov) =>
        ov.controllingFactionId === card.id ||
        (typeof ov.factionName === 'string' && ov.factionName.trim() === card.name.trim()),
    );
  }, [card.id, card.name, card.type, atlasSnapshot]);

  if (card.type === 'character') {
    if (!characterPlacement) return null;
    const trailCount = characterPlacement.trailObjectIds.length;
    return (
      <div
        className="card-atlas-strip"
        data-atlas-mini-card="character"
        data-atlas-mini-card-id={card.id}
        aria-label={t('settingPage.atlasMini.cardAria')}
      >
        <div className="card-atlas-strip__copy">
          <span className="card-atlas-strip__primary">
            <FluentIcon name="pin" width={12} height={12} />{' '}
            {t('settingPage.atlasMini.characterLocation', {
              location: characterPlacement.locationTitle,
            })}
          </span>
          {trailCount > 0 && (
            <span className="card-atlas-strip__meta">
              {t('settingPage.atlasMini.characterTrailCount', { count: trailCount })}
            </span>
          )}
        </div>
        <Button
          size="small"
          appearance="subtle"
          icon={<MapRegular />}
          disabled={!effectiveProjectPath}
          data-atlas-mini-character-trail={card.id}
          onClick={() => {
            if (!effectiveProjectPath) return;
            const current = useAppStore.getState();
            if (!sameProjectPath(current.currentProject?.path, effectiveProjectPath)) return;
            focusWorldMap(
              effectiveProjectPath,
              { kind: 'character-trail', assetCardId: card.id },
              {
                ...(characterPlacement.chapterOrdinal !== undefined
                  ? { asOfChapterOrdinal: characterPlacement.chapterOrdinal }
                  : {}),
                returnOrigin: { page: 'setting', label: t('settingPage.title') },
              },
            );
          }}
        >
          {t('settingPage.atlasMini.characterTrailBtn')}
        </Button>
      </div>
    );
  }

  if (card.type === 'organization') {
    if (factionTerritories.length === 0) return null;
    const previewNames = factionTerritories
      .slice(0, 2)
      .map((ov) => ov.title)
      .join(' · ');
    return (
      <div
        className="card-atlas-strip"
        data-atlas-mini-card="organization"
        data-atlas-mini-card-id={card.id}
        aria-label={t('settingPage.atlasMini.cardAria')}
      >
        <div className="card-atlas-strip__copy">
          <span className="card-atlas-strip__primary">
            <FluentIcon name="globe" width={12} height={12} />{' '}
            {t('settingPage.atlasMini.factionTerritory', { count: factionTerritories.length })}
          </span>
          {previewNames && <span className="card-atlas-strip__meta">{previewNames}</span>}
        </div>
        <Button
          size="small"
          appearance="subtle"
          icon={<MapRegular />}
          disabled={!effectiveProjectPath}
          data-atlas-mini-faction-territory={card.id}
          onClick={() => {
            if (!effectiveProjectPath) return;
            const current = useAppStore.getState();
            if (!sameProjectPath(current.currentProject?.path, effectiveProjectPath)) return;
            focusWorldMap(
              effectiveProjectPath,
              { kind: 'faction-territory', assetCardId: card.id },
              { returnOrigin: { page: 'setting', label: t('settingPage.title') } },
            );
          }}
        >
          {t('settingPage.atlasMini.factionTerritoryBtn')}
        </Button>
      </div>
    );
  }

  if (card.type !== 'location') return null;

  const stateInfo = locationBinding ? resolveLocationStateInfo(locationBinding, t) : null;
  const mapLabel = locationBinding
    ? t('settingPage.atlasMini.mapName', {
        name: locationBinding.mapTitle || t('settingPage.atlasMini.defaultMapName'),
      })
    : t('settingPage.atlasMini.unmappedTitle');

  const handleLocateOnMap = () => {
    if (!effectiveProjectPath) return;
    const current = useAppStore.getState();
    if (!sameProjectPath(current.currentProject?.path, effectiveProjectPath)) return;
    if (locationBinding) {
      focusWorldMap(
        effectiveProjectPath,
        {
          kind: 'location-card',
          assetCardId: card.id,
          ...(locationBinding.mapId ? { mapId: locationBinding.mapId } : {}),
        },
        { returnOrigin: { page: 'setting', label: t('settingPage.title') } },
      );
      return;
    }
    openWorldMap(effectiveProjectPath, { kind: 'location-card', assetCardId: card.id });
  };

  const handleBootstrap = async () => {
    if (!effectiveProjectPath || readOnly || atlasBootstrapBusy) return;
    const result = await bootstrapAtlasNodes(effectiveProjectPath, {
      mode: 'topology',
      includeIds: [card.id],
    });
    if (result.ok) {
      showToast(t('settingPage.atlasMini.bootstrapSuccess', { name: card.name }), 'success');
    } else {
      showToast(
        t('settingPage.atlasMini.bootstrapFailed', { reason: result.message || '' }),
        'error',
      );
    }
  };

  const handleGenerateLandmarkArt = () => {
    if (!effectiveProjectPath) return;
    const current = useAppStore.getState();
    if (!sameProjectPath(current.currentProject?.path, effectiveProjectPath)) return;
    navigateFromAtlas(
      effectiveProjectPath,
      {
        host: 'imageStudio',
        locationCardId: card.id,
        ...(locationBinding?.objectId ? { objectId: locationBinding.objectId } : {}),
        objectTitle: card.name,
        ...(stateInfo ? { storyStateSummary: stateInfo.label } : {}),
        intent: 'generate-landmark',
      },
      {
        ...(locationBinding?.mapId ? { sourceMapId: locationBinding.mapId } : {}),
        ...(locationBinding?.objectId ? { sourceObjectId: locationBinding.objectId } : {}),
      },
    );
  };

  return (
    <div
      className="card-atlas-mini"
      data-atlas-mini-card="location"
      data-atlas-mini-card-id={card.id}
      data-atlas-mini-mapped={locationBinding ? 'true' : 'false'}
      aria-label={t('settingPage.atlasMini.cardAria')}
    >
      <LocationThumbnailSvg
        binding={locationBinding}
        title={card.name}
        ariaLabel={t('settingPage.atlasMini.svgAria', { name: card.name })}
      />
      <div className="card-atlas-mini__info">
        <div className="card-atlas-mini__head">
          <span className="card-atlas-mini__map">{mapLabel}</span>
          {stateInfo && (
            <span
              className={`card-atlas-mini__state card-atlas-mini__state--${stateInfo.tone}`}
              data-atlas-mini-state={stateInfo.tone}
            >
              {stateInfo.label}
            </span>
          )}
        </div>
        {locationBinding ? (
          <div className="card-atlas-mini__meta">
            <span>
              {t('settingPage.atlasMini.neighborsCount', {
                count: locationBinding.neighborCount,
              })}
            </span>
            {locationBinding.sceneIds.length > 0 && (
              <span>
                {t('settingPage.atlasMini.scenesCount', {
                  count: locationBinding.sceneIds.length,
                })}
              </span>
            )}
          </div>
        ) : (
          <p className="card-atlas-mini__hint">{t('settingPage.atlasMini.unmappedHint')}</p>
        )}
      </div>
      <div className="card-atlas-mini__actions">
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="pin" />}
          disabled={!effectiveProjectPath}
          data-atlas-mini-locate={card.id}
          onClick={handleLocateOnMap}
        >
          {t('atlas.openFromCard')}
        </Button>
        {!locationBinding && !readOnly && effectiveProjectPath && (
          <Button
            size="small"
            appearance="outline"
            icon={<SparkleRegular />}
            disabled={atlasBootstrapBusy}
            data-atlas-mini-bootstrap={card.id}
            onClick={() => {
              void handleBootstrap();
            }}
          >
            {atlasBootstrapBusy
              ? t('settingPage.atlasMini.bootstrapping')
              : t('settingPage.atlasMini.bootstrapBtn')}
          </Button>
        )}
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="image" />}
          disabled={!effectiveProjectPath}
          title={t('settingPage.atlasMini.generateConceptArtHint')}
          data-atlas-mini-generate-art={card.id}
          onClick={handleGenerateLandmarkArt}
        >
          {t('settingPage.atlasMini.generateConceptArt')}
        </Button>
      </div>
    </div>
  );
}
