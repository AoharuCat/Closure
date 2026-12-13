import { useEffect, useMemo } from 'react';
import type {
  AtlasWorkspace as AtlasWorkspaceType,
  Connection,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { ownValue } from '@closure/shared-contracts/atlas';
import { Badge, FluentIcon, makeStyles, shorthands, tokens } from '../../shared/components/fluent';
import {
  DETAIL_PANE_NON_BLANK_BASE,
  DetailPane,
  createDetailPaneStore,
  isBlankWithin,
  useRetainedItem,
  type DetailPaneTab,
} from '../../shared/components/detail-pane';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { AtlasWorkspaceHost } from './atlasWorkspaceHost';
import { AtlasOverviewTab } from './AtlasOverviewTab';
import { AtlasPassageRouteTab } from './AtlasPassageRouteTab';
import { AtlasEvolutionTab } from './AtlasEvolutionTab';

export type AtlasRouteResult = {
  objectIds: string[];
  connectionIds: string[];
  label?: string;
  durationSummary?: string;
};

export type AtlasInspectorDrawerProps = {
  open: boolean;
  onClose: () => void;
  workspace: AtlasWorkspaceType;
  projectedWorkspace?: AtlasWorkspaceType;
  selectedObjectId: string | null;
  selectedConnectionId: string | null;
  routeResult?: AtlasRouteResult | null;
  onRouteResultChange?: (route: AtlasRouteResult | null) => void;
  asOfChapterOrdinal?: number;
  horizonMode?: 'author' | 'reader' | 'character';
  viewpointId?: string;
  projectPath: string;
  host: AtlasWorkspaceHost;
  onSelectObject: (objectId: string | null) => void;
  onSelectConnection: (connectionId: string | null) => void;
  onWorkspaceUpdated?: (ws: AtlasWorkspaceType) => void;
  onEnterCornerAlign?: () => void;
};

export type AtlasInspectorTab = 'overview' | 'passages' | 'evolution';
export const ATLAS_INSPECTOR_TABS: readonly AtlasInspectorTab[] = [
  'overview',
  'passages',
  'evolution',
];

export const atlasInspectorPaneStore = createDetailPaneStore<AtlasInspectorTab>({
  tabs: ATLAS_INSPECTOR_TABS,
  defaultTab: 'overview',
  width: { default: 316, min: 280, max: 520 },
});

const ATLAS_NON_BLANK_SELECTOR = [
  'canvas',
  '.atlas-canvas',
  '.atlas-minimap',
  '.atlas-toolstrip',
  '.atlas-header',
  '.atlas-onboarding-guide',
  '[data-atlas-object]',
  ...DETAIL_PANE_NON_BLANK_BASE,
].join(', ');

export function isAtlasInspectorBlankTarget(target: Element | null): boolean {
  return isBlankWithin(target, '.atlas-editor, .atlas-workspace-shell', ATLAS_NON_BLANK_SELECTOR);
}

const useStyles = makeStyles({
  titleWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: 0,
  },
  titleText: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    fontWeight: tokens.fontWeightSemibold,
    lineHeight: '1.3',
    color: 'var(--on-surface)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  badgeRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px',
  },
  damageBadge: {
    backgroundColor: 'var(--atlas-damage-bg)',
    color: 'var(--atlas-damage-text)',
    ...shorthands.borderColor('var(--atlas-damage-stroke)'),
  },
  emptyState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    textAlign: 'center',
    gap: 'var(--space-xs)',
    padding: 'var(--space-2xl) var(--space-md)',
    borderRadius: 'var(--radius-card)',
    ...shorthands.border('1px', 'dashed', 'var(--border-subtle)'),
    backgroundColor: 'var(--surface-container-low)',
    color: 'var(--on-surface-variant)',
    fontSize: tokens.fontSizeBase200,
  },
  emptyTitle: {
    margin: 0,
    fontSize: tokens.fontSizeBase300,
    fontWeight: tokens.fontWeightSemibold,
    color: 'var(--on-surface)',
  },
  emptyHint: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: '1.5',
    color: 'var(--on-surface-variant)',
  },
});

type RetainedSelection = {
  object?: SpatialObject;
  connection?: Connection;
};

export function AtlasInspectorDrawer({
  open,
  onClose,
  workspace,
  projectedWorkspace,
  selectedObjectId,
  selectedConnectionId,
  routeResult,
  onRouteResultChange,
  asOfChapterOrdinal,
  horizonMode = 'author',
  projectPath,
  host,
  onSelectObject,
  onSelectConnection,
  onWorkspaceUpdated,
  onEnterCornerAlign,
}: AtlasInspectorDrawerProps) {
  const styles = useStyles();
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const { width, tab } = atlasInspectorPaneStore.useState();

  const effectiveWorkspace = projectedWorkspace ?? workspace;

  const currentObject = selectedObjectId
    ? (ownValue(workspace.objects, selectedObjectId) ??
      ownValue(effectiveWorkspace.objects, selectedObjectId))
    : undefined;
  const currentConnection = selectedConnectionId
    ? (ownValue(workspace.connections, selectedConnectionId) ??
      ownValue(effectiveWorkspace.connections, selectedConnectionId))
    : undefined;

  const activeSelection = useMemo<RetainedSelection | null>(() => {
    if (!open) return null;
    if (currentObject || currentConnection) {
      return { object: currentObject, connection: currentConnection };
    }
    return {};
  }, [open, currentObject, currentConnection]);

  const retained = useRetainedItem<RetainedSelection>(activeSelection);

  // If user clicked a connection without an object, switch to passages tab so they see passage details immediately.
  useEffect(() => {
    if (open && !currentObject && currentConnection && tab === 'overview') {
      atlasInspectorPaneStore.setTab('passages');
    }
  }, [open, currentObject, currentConnection, tab]);

  const displayObject = retained.display?.object;
  const displayConnection = retained.display?.connection;
  const projectedObject = displayObject
    ? (ownValue(effectiveWorkspace.objects, displayObject.objectId) ?? displayObject)
    : undefined;

  const tabs: ReadonlyArray<DetailPaneTab<AtlasInspectorTab>> = useMemo(
    () => [
      { value: 'overview', label: t('atlas.inspector.tabOverview') },
      { value: 'passages', label: t('atlas.inspector.tabPassages') },
      { value: 'evolution', label: t('atlas.inspector.tabEvolution') },
    ],
    [t],
  );

  // Build concise header title & meta line
  const headerTitle = useMemo(() => {
    if (displayObject) {
      const displayTitle =
        host.port.displayName?.(projectedObject ?? displayObject) ??
        projectedObject?.title ??
        displayObject.title;
      const rawStatus = projectedObject?.properties?.storyState;
      const statusKey =
        typeof rawStatus === 'string' &&
        [
          'intact',
          'damaged',
          'destroyed',
          'sealed',
          'occupied',
          'contested',
          'besieged',
          'fallen',
          'ruins',
          'controlled',
        ].includes(rawStatus)
          ? rawStatus
          : 'intact';
      const isAlertStatus =
        statusKey === 'damaged' ||
        statusKey === 'destroyed' ||
        statusKey === 'sealed' ||
        statusKey === 'fallen' ||
        statusKey === 'ruins';
      return (
        <div className={styles.titleWrap}>
          <h2 className={styles.titleText} title={displayTitle}>
            {displayTitle}
          </h2>
          <div className={styles.badgeRow}>
            <Badge appearance="tint" size="small">
              {t(`atlasDetail.drawer.kindLabels.${displayObject.kind}`)}
            </Badge>
            <Badge
              appearance={isAlertStatus ? 'outline' : 'tint'}
              size="small"
              className={isAlertStatus ? styles.damageBadge : undefined}
            >
              {t(`atlasDetail.drawer.statusLabels.${statusKey}`)}
            </Badge>
            {Boolean(displayObject.locks?.length) && (
              <Badge appearance="outline" size="small">
                {t('atlasDetail.drawer.lockedBadge')}
              </Badge>
            )}
          </div>
        </div>
      );
    }
    if (displayConnection) {
      return (
        <div className={styles.titleWrap}>
          <h2 className={styles.titleText}>{t('atlasDetail.drawer.connectionHeading')}</h2>
          <div className={styles.badgeRow}>
            <Badge appearance="tint" size="small">
              {t(`atlas.passageEditor.kinds.${displayConnection.passageKind}`)}
            </Badge>
          </div>
        </div>
      );
    }
    return (
      <div className={styles.titleWrap}>
        <h2 className={styles.titleText}>{t('atlasDetail.drawer.label')}</h2>
      </div>
    );
  }, [displayObject, displayConnection, projectedObject, host.port, styles, t]);

  const metaLine = useMemo(() => {
    const parts: string[] = [];
    if (displayObject) {
      const feat = Object.values(workspace.features).find(
        (f) => f.objectId === displayObject.objectId,
      );
      const mapTitle = feat ? ownValue(workspace.maps, feat.mapId)?.title : undefined;
      if (mapTitle) parts.push(mapTitle);
      const floorTitle = displayObject.floorId
        ? ownValue(workspace.floors, displayObject.floorId)?.title
        : undefined;
      if (floorTitle) parts.push(floorTitle);
    }
    parts.push(
      asOfChapterOrdinal !== undefined
        ? t('atlasDetail.drawer.chapterMoment', { chapter: asOfChapterOrdinal })
        : t('atlasDetail.drawer.baselineMoment'),
    );
    parts.push(
      horizonMode === 'reader'
        ? t('atlasDetail.drawer.horizonReader')
        : horizonMode === 'character'
          ? t('atlasDetail.drawer.horizonCharacter')
          : t('atlasDetail.drawer.horizonAuthor'),
    );
    return parts.join(' · ');
  }, [
    displayObject,
    workspace.features,
    workspace.maps,
    workspace.floors,
    asOfChapterOrdinal,
    horizonMode,
    t,
  ]);

  if (!retained.display) return null;

  const hasSelection = Boolean(displayObject || displayConnection);

  return (
    <DetailPane<AtlasInspectorTab>
      className="atlas-inspector-drawer"
      data-atlas-inspector-drawer="true"
      open={retained.open}
      onExited={retained.onExited}
      onClose={onClose}
      label={t('atlasDetail.drawer.label')}
      closeLabel={t('atlasDetail.drawer.close')}
      resizeLabel={t('atlasDetail.drawer.resize')}
      width={width}
      onResize={atlasInspectorPaneStore.resizeBy}
      isBlankTarget={isAtlasInspectorBlankTarget}
      title={headerTitle}
      meta={metaLine}
      tabs={hasSelection ? tabs : undefined}
      selectedTab={hasSelection ? tab : undefined}
      onTabSelect={atlasInspectorPaneStore.setTab}
      tabsLabel={t('atlasDetail.drawer.tabsLabel')}
    >
      {!hasSelection ? (
        <div className={styles.emptyState}>
          <FluentIcon name="pin" />
          <p className={styles.emptyTitle}>{t('atlasDetail.drawer.emptyTitle')}</p>
          <p className={styles.emptyHint}>{t('atlasDetail.drawer.emptyHint')}</p>
        </div>
      ) : tab === 'overview' && displayObject ? (
        <AtlasOverviewTab
          workspace={workspace}
          projectedWorkspace={effectiveWorkspace}
          object={displayObject}
          projectPath={projectPath}
          host={host}
          asOfChapterOrdinal={asOfChapterOrdinal}
          horizonMode={horizonMode}
          onSelectObject={onSelectObject}
          onWorkspaceUpdated={onWorkspaceUpdated}
        />
      ) : tab === 'passages' || (tab === 'overview' && !displayObject && displayConnection) ? (
        <AtlasPassageRouteTab
          workspace={workspace}
          projectedWorkspace={effectiveWorkspace}
          selectedObject={displayObject}
          selectedConnection={displayConnection}
          routeResult={routeResult}
          onRouteResultChange={onRouteResultChange}
          asOfChapterOrdinal={asOfChapterOrdinal}
          projectPath={projectPath}
          host={host}
          onSelectObject={onSelectObject}
          onSelectConnection={onSelectConnection}
          onWorkspaceUpdated={onWorkspaceUpdated}
        />
      ) : (
        <AtlasEvolutionTab
          workspace={workspace}
          projectedWorkspace={effectiveWorkspace}
          selectedObject={displayObject}
          selectedConnection={displayConnection}
          asOfChapterOrdinal={asOfChapterOrdinal}
          projectPath={projectPath}
          host={host}
          onWorkspaceUpdated={onWorkspaceUpdated}
          onEnterCornerAlign={onEnterCornerAlign}
        />
      )}
    </DetailPane>
  );
}
