import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { LocationRegular, MapRegular, OpenRegular } from '@fluentui/react-icons';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { CollapseMotion } from '../../../shared/components/motion';
import { StatusIndicator } from '../../../shared/components/feedback';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import {
  useAtlasEcosystemStore as useAtlasStore,
  selectScopedAtlasSnapshot as pickSnap,
} from '../../../shared/store/atlasEcosystemStore';
import {
  hasAtlasSyncConflictBridge as hasCfBridge,
  listAtlasSyncConflicts,
  type AtlasCharacterPlacement as ChP,
  type AtlasSnapshotNeighborSummary as NbS,
} from '../../../shared/api/atlasEcosystem';
import {
  hasAtlasQualifiedReadBridge as hasQBridge,
  queryQualifiedAtlasRoute as queryQRoute,
  type AtlasQualifiedRouteSummary,
} from '../../../shared/api/atlasQualifiedRead';
import { getDesktopNamespace } from '../../../shared/api/callDesktop';
import { isSandboxShowcaseMeta } from '../../tour/sandboxGuard';
import type { ChapterAlignedReferenceResult } from './useChapterAlignedReference';

const ConflictsDrawer = lazy(() =>
  import('../../atlas/AtlasSyncConflictsDrawer').then((m) => ({
    default: m.AtlasSyncConflictsDrawer,
  })),
);

export interface SpatialMiniRadarCardProps {
  chapterId?: string;
  chapterTitle?: string;
  reference: ChapterAlignedReferenceResult;
  isDemoSandbox?: boolean;
}

type Pt = [number, number];
type RStatus = NbS['passableStatus'];
type Role = ChP['role'];

const [W, H, CX, CY] = [280, 166, 140, 83];
const PAWN: Record<Role, string> = {
  protagonist: 'var(--atlas-pawn-protagonist)',
  ally: 'var(--atlas-pawn-ally)',
  rival: 'var(--atlas-pawn-rival)',
  neutral: 'var(--on-surface-variant)',
};
const STATUS_KEY: Record<RStatus, string> = {
  open: 'writingReferenceDrawer.spatialRadar.routeOpen',
  blocked: 'writingReferenceDrawer.spatialRadar.routeBlocked',
  secret: 'writingReferenceDrawer.spatialRadar.routeSecret',
  conditional: 'writingReferenceDrawer.spatialRadar.routeConditional',
  unknown: 'writingPage.directorRef.routeUncertain',
};
const ROLE_KEY: Record<Role, string> = {
  protagonist: 'writingReferenceDrawer.spatialRadar.roleProtagonist',
  ally: 'writingReferenceDrawer.spatialRadar.roleAlly',
  rival: 'writingReferenceDrawer.spatialRadar.roleRival',
  neutral: 'writingReferenceDrawer.spatialRadar.roleNeutral',
};
const LEGEND: ReadonlyArray<[string, string]> = [
  ['var(--atlas-passage-open)', 'writingReferenceDrawer.spatialRadar.routeOpen'],
  ['var(--atlas-passage-blocked)', 'writingReferenceDrawer.spatialRadar.routeBlocked'],
  ['var(--atlas-passage-secret)', 'writingReferenceDrawer.spatialRadar.routeSecret'],
];
const trunc = (s: string, n: number) =>
  s.trim().length <= n ? s.trim() : `${s.trim().slice(0, n - 1)}…`;
const isDmg = (st?: string, d?: string) =>
  Boolean(d?.trim() || (st && /destroy|damage|ruin|burn|fall|besieg|毁|损|废墟|陷落/i.test(st)));
const strokeOf = (s: RStatus) =>
  s === 'blocked'
    ? 'var(--atlas-passage-blocked)'
    : s === 'secret'
      ? 'var(--atlas-passage-secret)'
      : 'var(--atlas-passage-open)';
const dashOf = (s: RStatus) =>
  s === 'secret' ? '3 3' : s === 'blocked' ? '5 3' : s === 'conditional' ? '4 2' : undefined;
const layoutOf = (n: number): [Pt, Pt[]] =>
  n === 2
    ? [
        [CX, 40],
        [
          [58, 124],
          [222, 124],
        ],
      ]
    : n === 1
      ? [[84, CY], [[196, CY]]]
      : [
          [CX, CY],
          Array.from({ length: n }, (_, i) => [
            Math.round(CX + Math.cos((i / n) * Math.PI * 2 - Math.PI / 2) * 92),
            Math.round(CY + Math.sin((i / n) * Math.PI * 2 - Math.PI / 2) * 52),
          ]),
        ];
const edgePos = ([ax, ay]: Pt, [bx, by]: Pt, i: number, tot: number): Pt => {
  const [dx, dy] = [bx - ax, by - ay],
    len = Math.hypot(dx, dy) || 1,
    s = tot === 2 ? (i === 0 ? -1 : 1) : (ay + by) / 2 >= CY ? 1 : -1,
    off = tot === 2 ? 18 : 11;
  return [
    Math.round(Math.max(28, Math.min(W - 28, (ax + bx) / 2 - (dy / len) * off * s))),
    Math.round(Math.max(14, Math.min(H - 12, (ay + by) / 2 + (dx / len) * off * s))),
  ];
};

export function SpatialMiniRadarCard({
  chapterId,
  chapterTitle,
  reference,
  isDemoSandbox: demoProp,
}: SpatialMiniRadarCardProps) {
  const {
    resolvedLocale: locale,
    currentProject: project,
    focusWorldMap,
    setActivePage,
  } = useAppStore();
  const projectPath = project?.path ?? null;
  const isDemoSandbox = demoProp ?? isSandboxShowcaseMeta(project);
  const refreshSnap = useAtlasStore((s) => s.refreshAtlasSnapshot);
  const { t } = useI18n(locale);
  const tr = (k: string, v?: Record<string, string | number>) =>
    t(`writingReferenceDrawer.spatialRadar.${k}`, v);
  const td = (k: string, v?: Record<string, string | number>) =>
    t(`writingPage.directorRef.${k}`, v);
  const [expanded, setExpanded] = useState(false);
  const [cfOpen, setCfOpen] = useState(false);
  const [cfMounted, setCfMounted] = useState(false);
  const [cfCount, setCfCount] = useState(0);
  const [qRoute, setQRoute] = useState<AtlasQualifiedRouteSummary | null>(null);
  const bodyId = useId();
  const cfSeq = useRef(0);

  const rawOrd =
    reference.horizonMode === 'pre_chapter_baseline'
      ? reference.maxChapterOrdinal
      : (reference.chapterInfo?.mainlineOrdinal ?? reference.maxChapterOrdinal);
  const asOfChapterOrdinal = Number.isFinite(rawOrd) ? rawOrd : 1;
  const viewpoint: 'reader' | 'author' =
    reference.horizonMode === 'pre_chapter_baseline' ? 'reader' : 'author';
  const snap = useAtlasStore((s) => pickSnap(s, projectPath, { asOfChapterOrdinal, viewpoint }));
  const chDisp = reference.chapterInfo?.displayNumber ?? String(Math.max(1, asOfChapterOrdinal));

  useEffect(() => {
    if (projectPath && getDesktopNamespace('atlas') && snap === null) {
      void refreshSnap(projectPath, { asOfChapterOrdinal, viewpoint });
    }
  }, [projectPath, asOfChapterOrdinal, viewpoint, snap, refreshSnap]);

  useEffect(() => {
    const seq = ++cfSeq.current;
    if (!projectPath || !hasCfBridge()) return void setCfCount(0);
    let dead = false;
    void listAtlasSyncConflicts(projectPath, 'open').then(
      (r) => !dead && cfSeq.current === seq && setCfCount(Math.max(0, r?.openCount ?? 0)),
      () => !dead && cfSeq.current === seq && setCfCount(0),
    );
    return () => void (dead = true);
  }, [projectPath]);

  const active = useMemo(() => {
    if (!snap?.hasAtlas || !snap.locationBindings.length) return null;
    const bs = snap.locationBindings;
    const locs = reference.alignedPropsAndLocations
      .filter((i) => i.cardType === 'location')
      .sort((a, b) => Number(b.inText) - Number(a.inText));
    for (const loc of locs) {
      const hit = bs.find(
        (b) =>
          b.locationId === loc.id || b.title.trim().toLowerCase() === loc.name.trim().toLowerCase(),
      );
      if (hit) return hit;
    }
    const p = snap.characterPlacements.find((x) => x.role === 'protagonist');
    return (p && bs.find((b) => b.objectId === p.objectId)) || bs[0] || null;
  }, [snap, reference.alignedPropsAndLocations]);

  const neighbors = active?.neighbors ?? [];
  const visible = useMemo(() => neighbors.slice(0, 6), [neighbors]);
  const primaryId = visible[0]?.objectId ?? null;
  const nbIds = useMemo(() => new Set(neighbors.map((n) => n.objectId)), [neighbors]);

  useEffect(() => {
    if (!expanded || !projectPath || !active || !primaryId || !hasQBridge())
      return void setQRoute(null);
    const ac = new AbortController();
    void queryQRoute({
      projectPath,
      fromObjectId: active.objectId,
      toObjectId: primaryId,
      chapterId,
      horizonMode: viewpoint,
      metric: 'hops',
      unit: 'hop',
      signal: ac.signal,
    }).then((s) => !ac.signal.aborted && setQRoute(s));
    return () => ac.abort();
  }, [expanded, projectPath, active, primaryId, chapterId, viewpoint]);

  const openAtlas = () => {
    if (!projectPath) return void setActivePage('world_map');
    const opts = {
      asOfChapterOrdinal,
      horizonMode: viewpoint,
      returnOrigin: {
        page: 'writing' as const,
        label: chapterTitle?.trim() || t('writing.chip.chapter', { n: chDisp }),
        ...(chapterId && { contextId: chapterId }),
      },
    };
    const tgt = active
      ? {
          kind: 'object' as const,
          objectId: active.objectId,
          ...(active.mapId && { mapId: active.mapId }),
          ...(active.floorId && { floorId: active.floorId }),
        }
      : chapterId
        ? { kind: 'chapter-sandbox' as const, chapterId, chapterOrdinal: asOfChapterOrdinal }
        : { kind: 'time-slice' as const };
    focusWorldMap(projectPath, tgt, opts);
  };

  const drawer = cfMounted && projectPath && (
    <Suspense fallback={null}>
      <ConflictsDrawer
        open={cfOpen}
        onClose={() => setCfOpen(false)}
        projectPath={projectPath}
        locale={locale}
        isDemoSandbox={isDemoSandbox}
        onOpenCountChange={setCfCount}
      />
    </Suspense>
  );

  if (!snap?.hasAtlas) {
    return (
      <section
        className="writing-spatial-radar writing-spatial-radar--empty"
        data-testid="spatial-mini-radar"
        data-radar-state="empty"
        aria-label={tr('sectionTitle')}
      >
        <div className="writing-spatial-radar__empty-row">
          <MapRegular aria-hidden="true" className="writing-spatial-radar__icon" />
          <span className="writing-spatial-radar__empty-text">{tr('emptyGuide')}</span>
          <Button
            appearance="subtle"
            size="small"
            data-testid="spatial-mini-radar-empty-open"
            onClick={openAtlas}
          >
            {tr('emptyGuideAction')}
          </Button>
        </div>
        {drawer}
      </section>
    );
  }

  const activeId = active?.objectId;
  const hereChars = activeId ? snap.characterPlacements.filter((p) => p.objectId === activeId) : [];
  const hopChars = activeId ? snap.characterPlacements.filter((p) => nbIds.has(p.objectId)) : [];
  const alerts = activeId
    ? snap.collisionAlerts.filter((a) =>
        [a.characterAObjectId, a.characterBObjectId].some((id) => id === activeId || nbIds.has(id)),
      )
    : [];
  const damaged = active ? isDmg(active.storyState, active.damageSummary) : false;
  const blocked = neighbors.some((n) => n.passableStatus === 'blocked');
  const secret = active?.fogVisibility === 'secret_author_only';
  const [cPt, nPts] = layoutOf(visible.length);
  const summary = active
    ? tr('collapsedSummary', {
        chapter: chDisp,
        location: active.title,
        neighbors: active.neighborCount ?? neighbors.length,
      })
    : tr('collapsedSummaryNoLoc', { chapter: chDisp });
  const qLabel = qRoute
    ? qRoute.reachable === 'true'
      ? td('routeReachable', { hops: qRoute.hops ?? 1 })
      : td(qRoute.reachable === 'false' ? 'routeUnreachable' : 'routeUncertain')
    : '';
  const people = [
    ...hereChars.map((c) => ({ c, here: true })),
    ...hopChars.map((c) => ({ c, here: false })),
  ];

  const pillBg = 'var(--colorNeutralBackground1, var(--surface-container-lowest))';
  const rAttr = { x: 1, y: 1, width: W - 2, height: H - 2, rx: 6 };
  const ctr = { cx: cPt[0], cy: cPt[1], r: 18, strokeWidth: 2 };
  const drawPawns = (chars: ChP[], x: number, y: number, n: number, dx: number, dy: number) =>
    chars
      .slice(0, n)
      .map((ch, ci) => (
        <circle key={ch.characterId} cx={x + ci * dx} cy={y + dy} r={3.5} fill={PAWN[ch.role]} />
      ));
  const radarNodes = (
    <svg
      className="writing-spatial-radar__svg"
      viewBox={`0 0 ${W} ${H}`}
      width={W}
      height={H}
      role="img"
      data-testid="spatial-mini-radar-svg"
      data-layout={visible.length === 2 ? 'triangle' : 'radial'}
      aria-label={tr('svgAriaLabel', { location: active?.title ?? '' })}
    >
      <rect {...rAttr} fill="var(--atlas-canvas-bg)" stroke="var(--atlas-node-card-stroke)" />
      {visible.map((nb, i) => {
        const [px, py] = nPts[i];
        const sc = strokeOf(nb.passableStatus);
        const [lx, ly] = edgePos(cPt, [px, py], i, visible.length);
        const txt = trunc(
          nb.durationLabel || nb.distanceLabel || t(STATUS_KEY[nb.passableStatus]),
          6,
        );
        const pw = Math.max(32, txt.length * 10 + 10);
        const ln = { x1: cPt[0], y1: cPt[1], x2: px, y2: py, stroke: sc };
        const box = { x: lx - pw / 2, y: ly - 8, width: pw, height: 16, rx: 3 };
        const fill =
          nb.passableStatus === 'blocked'
            ? 'var(--atlas-passage-blocked)'
            : 'var(--on-surface-variant)';
        const lyTxt = py >= cPt[1] ? py + 24 : py - 16;
        return (
          <g key={nb.connectionId}>
            <line {...ln} strokeWidth={1.6} strokeDasharray={dashOf(nb.passableStatus)} />
            <g data-edge-label={nb.connectionId}>
              <rect {...box} fill={pillBg} stroke="var(--border-subtle)" strokeWidth={0.75} />
              <text x={lx} y={ly + 3.5} textAnchor="middle" fill={fill} fontSize={10}>
                {txt}
              </text>
            </g>
            <circle cx={px} cy={py} r={12} fill="var(--atlas-node-card-bg)" stroke={sc} />
            {drawPawns(
              hopChars.filter((c) => c.objectId === nb.objectId),
              px + 10,
              py,
              2,
              7,
              -9,
            )}
            <text x={px} y={lyTxt} textAnchor="middle" fill="var(--on-surface)" fontSize={11}>
              {trunc(nb.title, 6)}
            </text>
          </g>
        );
      })}
      <circle
        {...ctr}
        fill={damaged ? 'var(--atlas-damage-bg)' : 'var(--atlas-node-card-bg)'}
        stroke={damaged ? 'var(--atlas-damage-stroke)' : 'var(--accent)'}
      />
      {drawPawns(hereChars, cPt[0] - 8, cPt[1], 3, 8, -16)}
      <text
        x={cPt[0]}
        y={cPt[1] + 4}
        textAnchor="middle"
        fill="var(--on-surface)"
        fontSize={11}
        fontWeight={600}
      >
        {trunc(active?.title ?? '', 4)}
      </text>
    </svg>
  );

  return (
    <section
      className={`writing-spatial-radar${expanded ? ' is-expanded' : ''}`}
      data-testid="spatial-mini-radar"
      data-radar-state={expanded ? 'expanded' : 'collapsed'}
      aria-label={tr('sectionTitle')}
    >
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <button
          type="button"
          className="writing-spatial-radar__capsule"
          aria-expanded={expanded}
          aria-controls={expanded ? bodyId : undefined}
          aria-label={tr(expanded ? 'collapseAria' : 'expandAria')}
          data-testid="spatial-mini-radar-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          <LocationRegular aria-hidden="true" className="writing-spatial-radar__icon" />
          <span className="writing-spatial-radar__summary" title={summary}>
            {summary}
          </span>
          {(damaged || blocked) && (
            <span className="writing-spatial-radar__pill is-damage">
              {tr(damaged ? 'statusAlertDamaged' : 'statusAlertSealed')}
            </span>
          )}
          {!damaged && !blocked && secret && (
            <span className="writing-spatial-radar__pill is-secret">{tr('statusAlertSecret')}</span>
          )}
          <FluentIcon
            name="chevronRight"
            className={`writing-spatial-radar__chevron writing-chevron--right${expanded ? ' is-open' : ''}`}
          />
        </button>
        {cfCount > 0 && (
          <Button
            size="small"
            appearance="subtle"
            data-testid="spatial-mini-radar-conflicts-btn"
            aria-label={td('syncConflictsAria', { count: cfCount })}
            onClick={() => {
              setCfMounted(true);
              setCfOpen(true);
            }}
          >
            <Badge
              size="small"
              appearance="tint"
              color="warning"
              style={{ borderRadius: 'var(--radius-sm)' }}
            >
              {td('syncConflictsBadge', { count: cfCount })}
            </Badge>
          </Button>
        )}
      </div>
      <CollapseMotion visible={expanded}>
        <div id={bodyId} className="writing-collapse-host">
          <div className="writing-spatial-radar__body" data-testid="spatial-mini-radar-body">
            {active && (
              <div
                className="writing-spatial-radar__svg-wrap"
                style={{ flexDirection: 'column', alignItems: 'center', gap: 'var(--space-2xs)' }}
              >
                {radarNodes}
                <div
                  data-testid="spatial-mini-radar-legend"
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    justifyContent: 'center',
                    gap: '4px var(--space-xs)',
                  }}
                >
                  {LEGEND.map(([bg, k]) => (
                    <span
                      key={k}
                      className="writing-spatial-radar__meta"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    >
                      <span aria-hidden="true" style={{ width: 10, height: 2, background: bg }} />
                      {t(k)}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {qRoute && (
              <div
                data-testid="spatial-mini-radar-qualified"
                className="writing-spatial-radar__item"
              >
                <span className="writing-spatial-radar__meta">{td('routeCheckLabel')}</span>
                <span className="writing-ref-tag is-accent">{qLabel}</span>
              </div>
            )}
            <div className="writing-spatial-radar__block" data-testid="spatial-mini-radar-routes">
              <h5 className="writing-ref-subheading">{tr('retreatRoutesTitle')}</h5>
              {!neighbors.length ? (
                <p className="writing-ref-card-empty">{tr('retreatRoutesEmpty')}</p>
              ) : (
                <ul className="writing-spatial-radar__list">
                  {neighbors.map((nb) => (
                    <li key={nb.connectionId} className="writing-spatial-radar__item">
                      <span className="writing-spatial-radar__item-name">{nb.title}</span>
                      <span
                        className={`writing-spatial-radar__status is-${nb.passableStatus}`}
                        data-route-status={nb.passableStatus}
                      >
                        {t(STATUS_KEY[nb.passableStatus])}
                      </span>
                      {(nb.durationLabel || nb.distanceLabel) && (
                        <span className="writing-spatial-radar__meta">
                          {nb.durationLabel || nb.distanceLabel}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div
              className="writing-spatial-radar__block"
              data-testid="spatial-mini-radar-characters"
            >
              <h5 className="writing-ref-subheading">{tr('nearbyCharactersTitle')}</h5>
              {alerts.length > 0 && (
                <div className="writing-spatial-radar__alerts">
                  {alerts.slice(0, 2).map((a) => (
                    <p key={a.id} className="writing-spatial-radar__alert-line">
                      <StatusIndicator
                        status="warning"
                        visual="icon"
                        role="status"
                        className="writing-spatial-radar__alert-icon"
                      />
                      <span>
                        {tr('collisionAlertPrefix')}
                        {a.summary}
                      </span>
                    </p>
                  ))}
                </div>
              )}
              {!people.length ? (
                <p className="writing-ref-card-empty">{tr('nearbyCharactersEmpty')}</p>
              ) : (
                <ul className="writing-spatial-radar__list">
                  {people.map(({ c, here }) => (
                    <li
                      key={`${here ? 'h' : 'n'}-${c.characterId}`}
                      className="writing-spatial-radar__item"
                    >
                      <span
                        className={`writing-spatial-radar__dot is-${c.role}`}
                        aria-hidden="true"
                      />
                      <span className="writing-spatial-radar__item-name">{c.name}</span>
                      <span className="writing-spatial-radar__meta">
                        {here ? t(ROLE_KEY[c.role]) : `${c.locationTitle} · ${t(ROLE_KEY[c.role])}`}
                      </span>
                      <span className={`writing-ref-tag${here ? ' is-accent' : ''}`}>
                        {tr(here ? 'hereBadge' : 'oneHopBadge')}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="writing-spatial-radar__footer">
              <Button
                size="small"
                appearance="subtle"
                icon={<OpenRegular />}
                iconPosition="after"
                data-testid="spatial-mini-radar-open-atlas"
                onClick={openAtlas}
              >
                {tr('openInAtlasBtn')}
              </Button>
            </div>
          </div>
        </div>
      </CollapseMotion>
      {drawer}
    </section>
  );
}
