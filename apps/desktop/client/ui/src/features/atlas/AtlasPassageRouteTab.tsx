import { useEffect, useMemo, useState } from 'react';
import type {
  AtlasDelta,
  AtlasWorkspace,
  Condition,
  Connection,
  FiniteRouteQuery,
  JsonValue,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { makeAtlasCommand, ownValue, queryRoute } from '@closure/shared-contracts/atlas';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  makeStyles,
  shorthands,
  tokens,
} from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { AtlasWorkspaceHost } from './atlasWorkspaceHost';
import type { AtlasRouteResult } from './AtlasInspectorDrawer';

type PassageConditionMode = 'open' | 'conditional' | 'blocked' | 'secret';
type TravelUnitChoice = 'min' | 'h' | 'days' | 'km' | 'li';
type SpeedProfileId = 'recorded' | 'foot' | 'horse' | 'sword' | 'vehicle' | 'teleport';

const SPEED_KM_PER_HOUR: Partial<Record<SpeedProfileId, number>> = {
  foot: 4,
  horse: 25,
  sword: 180,
  vehicle: 60,
};

const PASSAGE_KINDS: readonly Connection['passageKind'][] = [
  'road',
  'path',
  'door',
  'stairs',
  'teleport',
  'portal',
];

const CONDITION_MODES: readonly PassageConditionMode[] = [
  'open',
  'conditional',
  'blocked',
  'secret',
];

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-sm)',
    minWidth: 0,
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-xs)',
    padding: 'var(--space-sm)',
    borderRadius: 'var(--radius-card)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--card-bg)',
    minWidth: 0,
  },
  cardHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-xs)',
    minWidth: 0,
  },
  cardTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-2xs)',
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: 'var(--on-surface)',
  },
  mutedText: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: '1.45',
    color: 'var(--on-surface-variant)',
    overflowWrap: 'anywhere',
  },
  capsuleGroup: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 'var(--space-2xs)',
  },
  passageRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-2xs)',
    padding: 'var(--space-xs) var(--space-sm)',
    borderRadius: 'var(--radius-sm)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--surface-container-low)',
    minWidth: 0,
  },
  passageRowSelected: {
    ...shorthands.borderColor('var(--accent)'),
    backgroundColor: 'var(--accent-soft)',
  },
  passageTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-xs)',
    minWidth: 0,
  },
  passageTitle: {
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: 'var(--on-surface)',
    overflowWrap: 'anywhere',
  },
  passageMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 'var(--space-2xs)',
    fontSize: tokens.fontSizeBase200,
    color: 'var(--on-surface-variant)',
  },
  condOpen: {
    color: 'var(--atlas-passage-open)',
    ...shorthands.borderColor('var(--atlas-passage-open)'),
  },
  condSecret: {
    color: 'var(--atlas-passage-secret)',
    ...shorthands.borderColor('var(--atlas-passage-secret)'),
  },
  condBlocked: {
    color: 'var(--atlas-passage-blocked)',
    ...shorthands.borderColor('var(--atlas-passage-blocked)'),
  },
  routeSummaryBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-xs)',
    padding: 'var(--space-xs) var(--space-sm)',
    borderRadius: 'var(--radius-sm)',
    ...shorthands.border('1px', 'solid', 'var(--atlas-route-highlight)'),
    backgroundColor: 'var(--surface-container-low)',
  },
  routeStopList: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px',
  },
  debugPre: {
    margin: 0,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    fontFamily: 'var(--font-mono)',
    fontSize: tokens.fontSizeBase200,
    color: 'var(--on-surface-variant)',
  },
});

export function classifyPassageCondition(condition: Condition | undefined): {
  mode: PassageConditionMode;
  note: string;
} {
  if (!condition) return { mode: 'open', note: '' };
  if (condition.kind === 'constant') {
    if (condition.value === 'true') return { mode: 'open', note: '' };
    if (condition.value === 'false') return { mode: 'blocked', note: '' };
    return { mode: 'conditional', note: '' };
  }
  if (condition.kind === 'predicate') {
    if (condition.key === 'secret_passage') {
      return {
        mode: 'secret',
        note: typeof condition.expected === 'string' ? condition.expected : '',
      };
    }
    return {
      mode: 'conditional',
      note:
        typeof condition.expected === 'string' && condition.expected !== 'required'
          ? condition.expected
          : '',
    };
  }
  return { mode: 'conditional', note: '' };
}

export function buildPassageCondition(mode: PassageConditionMode, note: string): Condition {
  const trimmed = note.trim();
  switch (mode) {
    case 'open':
      return { kind: 'constant', value: 'true' };
    case 'blocked':
      return { kind: 'constant', value: 'false' };
    case 'secret':
      return {
        kind: 'predicate',
        key: 'secret_passage',
        expected: trimmed || true,
      };
    case 'conditional':
      return {
        kind: 'predicate',
        key: 'access_requirement',
        expected: trimmed || 'required',
      };
  }
}

function quantityDistanceKm(conn: Connection): number | undefined {
  if (!conn.distance || !Number.isFinite(conn.distance.value) || conn.distance.value < 0)
    return undefined;
  const { value, unit } = conn.distance;
  if (unit === 'km') return value;
  if (unit === 'm') return value / 1000;
  if (unit === 'li') return value * 0.5;
  return undefined;
}

function quantityDurationMinutes(conn: Connection): number | undefined {
  if (!conn.duration || !Number.isFinite(conn.duration.value) || conn.duration.value < 0)
    return undefined;
  const { value, unit } = conn.duration;
  if (unit === 'min') return value;
  if (unit === 'h') return value * 60;
  if (unit === 's') return value / 60;
  if (unit === 'd' || unit === 'days') return value * 1440;
  return undefined;
}

type RouteT = (key: string, vars?: Record<string, string | number>) => string;

function formatDurationMinutes(minutes: number, t: RouteT): string {
  if (minutes < 60)
    return t('atlasDetail.passages.durationMinutes', { value: Math.max(1, Math.round(minutes)) });
  const hours = minutes / 60;
  if (hours < 24)
    return t('atlasDetail.passages.durationHours', {
      value: Number.isInteger(hours) ? String(hours) : hours.toFixed(1),
    });
  const days = hours / 24;
  return t('atlasDetail.passages.durationDays', {
    value: Number.isInteger(days) ? String(days) : days.toFixed(1),
  });
}

function formatConnectionEstimate(conn: Connection, t: RouteT, fallback: string): string {
  const mins = quantityDurationMinutes(conn);
  if (mins !== undefined) return formatDurationMinutes(mins, t);
  const km = quantityDistanceKm(conn);
  if (km !== undefined)
    return t('atlasDetail.passages.distanceKm', {
      value: Number.isInteger(km) ? String(km) : km.toFixed(1),
    });
  return fallback;
}

export interface AtlasPassageRouteTabProps {
  workspace: AtlasWorkspace;
  projectedWorkspace: AtlasWorkspace;
  selectedObject?: SpatialObject;
  selectedConnection?: Connection;
  routeResult?: AtlasRouteResult | null;
  onRouteResultChange?: (route: AtlasRouteResult | null) => void;
  asOfChapterOrdinal?: number;
  projectPath: string;
  host: AtlasWorkspaceHost;
  onSelectObject: (objectId: string | null) => void;
  onSelectConnection: (connectionId: string | null) => void;
  onWorkspaceUpdated?: (ws: AtlasWorkspace) => void;
}

export function AtlasPassageRouteTab({
  workspace,
  projectedWorkspace,
  selectedObject,
  selectedConnection,
  routeResult,
  onRouteResultChange,
  asOfChapterOrdinal,
  projectPath,
  host,
  onSelectObject,
  onSelectConnection,
  onWorkspaceUpdated,
}: AtlasPassageRouteTabProps) {
  const styles = useStyles();
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const navigateFromAtlas = useAppStore((s) => s.navigateFromAtlas);

  const anchorObject = useMemo(() => {
    if (selectedObject) return selectedObject;
    if (selectedConnection) {
      return ownValue(workspace.objects, selectedConnection.from.objectId);
    }
    return undefined;
  }, [selectedObject, selectedConnection, workspace.objects]);

  const objectName = (id: string) => {
    const obj = ownValue(projectedWorkspace.objects, id) ?? ownValue(workspace.objects, id);
    return obj ? (host.port.displayName?.(obj) ?? obj.title) : id;
  };

  const allAdoptedObjects = useMemo(
    () =>
      Object.values(workspace.objects).filter(
        (item) => item.adoption === 'adopted' || item.adoption === 'story_change',
      ),
    [workspace.objects],
  );

  // Direct passages connected to anchorObject (reading projectedWorkspace so as-of-T seal state is visible!)
  const directPassages = useMemo(() => {
    if (!anchorObject) return [];
    return Object.values(projectedWorkspace.connections).filter(
      (conn) =>
        conn.from.objectId === anchorObject.objectId ||
        (conn.destination.kind === 'object' && conn.destination.objectId === anchorObject.objectId),
    );
  }, [projectedWorkspace.connections, anchorObject]);

  // Passage editor state
  const [editingId, setEditingId] = useState<string | null>(
    selectedConnection?.connectionId ?? null,
  );
  const [destId, setDestId] = useState('');
  const [passageKind, setPassageKind] = useState<Connection['passageKind']>('road');
  const [direction, setDirection] = useState<Connection['direction']>('bidirectional');
  const [conditionMode, setConditionMode] = useState<PassageConditionMode>('open');
  const [conditionNote, setConditionNote] = useState('');
  const [estimateValue, setEstimateValue] = useState('');
  const [estimateUnit, setEstimateUnit] = useState<TravelUnitChoice>('h');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ intent: 'success' | 'warning'; text: string } | null>(
    null,
  );

  // Sync editor form when selectedConnection changes
  useEffect(() => {
    if (!selectedConnection) {
      setEditingId(null);
      return;
    }
    setEditingId(selectedConnection.connectionId);
    setDestId(
      selectedConnection.destination.kind === 'object'
        ? selectedConnection.destination.objectId
        : '',
    );
    setPassageKind(selectedConnection.passageKind);
    setDirection(selectedConnection.direction);
    const classified = classifyPassageCondition(selectedConnection.condition);
    setConditionMode(classified.mode);
    setConditionNote(classified.note);
    if (selectedConnection.duration) {
      setEstimateValue(String(selectedConnection.duration.value));
      setEstimateUnit(selectedConnection.duration.unit === 'min' ? 'min' : 'h');
    } else if (selectedConnection.distance) {
      setEstimateValue(String(selectedConnection.distance.value));
      setEstimateUnit(selectedConnection.distance.unit === 'li' ? 'li' : 'km');
    } else {
      setEstimateValue('');
    }
  }, [selectedConnection?.connectionId, selectedConnection?.version]);

  // Route planner state
  const [routeFromId, setRouteFromId] = useState(anchorObject?.objectId ?? '');
  const [routeToId, setRouteToId] = useState('');
  const [speedProfile, setSpeedProfile] = useState<SpeedProfileId>('recorded');
  const [routeBusy, setRouteBusy] = useState(false);
  const [routeEval, setRouteEval] = useState<{
    reachable: 'true' | 'false' | 'unknown';
    objectIds: string[];
    connectionIds: string[];
    hops: number;
    distanceKm?: number;
    durationSummary?: string;
    unresolvedDistance?: boolean;
    diagnostics: Array<{ code: string; message: string }>;
    rawResult?: JsonValue;
  } | null>(null);

  useEffect(() => {
    if (anchorObject && anchorObject.objectId !== routeFromId) {
      setRouteFromId(anchorObject.objectId);
      if (routeToId === anchorObject.objectId) setRouteToId('');
    }
  }, [anchorObject?.objectId]);

  const loadPassageIntoForm = (conn: Connection) => {
    onSelectConnection(conn.connectionId);
    setEditingId(conn.connectionId);
    setDestId(conn.destination.kind === 'object' ? conn.destination.objectId : '');
    setPassageKind(conn.passageKind);
    setDirection(conn.direction);
    const classified = classifyPassageCondition(conn.condition);
    setConditionMode(classified.mode);
    setConditionNote(classified.note);
    if (conn.duration) {
      setEstimateValue(String(conn.duration.value));
      setEstimateUnit(conn.duration.unit === 'min' ? 'min' : 'h');
    } else if (conn.distance) {
      setEstimateValue(String(conn.distance.value));
      setEstimateUnit(conn.distance.unit === 'li' ? 'li' : 'km');
    } else {
      setEstimateValue('');
    }
    setFeedback(null);
  };

  const resetPassageForm = () => {
    setEditingId(null);
    setDestId('');
    setPassageKind('road');
    setDirection('bidirectional');
    setConditionMode('open');
    setConditionNote('');
    setEstimateValue('');
    setEstimateUnit('h');
    onSelectConnection(null);
  };

  const commitDeltas = async (deltas: AtlasDelta[], onSuccess?: () => void) => {
    if (saving) return;
    setSaving(true);
    setFeedback(null);
    const abort = new AbortController();
    try {
      const command = makeAtlasCommand(
        workspace,
        {
          operationId: crypto.randomUUID(),
          projectId: workspace.projectId,
          actor: { id: 'author', kind: 'author' },
        },
        deltas,
        'design_revision',
      );
      const delivery = await host.port.edit(command, abort.signal);
      if (
        delivery.status === 'settled' &&
        (delivery.delivery.receipt.status === 'applied' ||
          delivery.delivery.receipt.status === 'no-op')
      ) {
        try {
          const fresh = await host.port.read(workspace.projectId, abort.signal);
          onWorkspaceUpdated?.(fresh);
        } catch {
          // Optional readback
        }
        setFeedback({ intent: 'success', text: t('atlasDetail.passages.savePassageSuccess') });
        onSuccess?.();
      } else {
        setFeedback({ intent: 'warning', text: t('atlasDetail.passages.saveError') });
      }
    } catch {
      setFeedback({ intent: 'warning', text: t('atlasDetail.passages.saveError') });
    } finally {
      setSaving(false);
    }
  };

  const handleSavePassage = () => {
    if (!anchorObject || !destId || destId === anchorObject.objectId) return;
    const existing = editingId ? ownValue(workspace.connections, editingId) : undefined;
    if (existing?.locks?.length) {
      setFeedback({ intent: 'warning', text: t('atlasDetail.evolution.submitLockedHint') });
      return;
    }
    const connectionId = existing?.connectionId ?? crypto.randomUUID();
    const parsedNum = estimateValue.trim() ? Number(estimateValue.trim()) : undefined;
    const validNum =
      parsedNum !== undefined && Number.isFinite(parsedNum) && parsedNum >= 0
        ? parsedNum
        : undefined;

    let distance = existing?.distance;
    let duration = existing?.duration;
    if (validNum !== undefined) {
      if (estimateUnit === 'min') {
        duration = { value: validNum, unit: 'min' };
        distance = undefined;
      } else if (estimateUnit === 'h') {
        duration = { value: validNum, unit: 'h' };
        distance = undefined;
      } else if (estimateUnit === 'days') {
        duration = { value: validNum * 24, unit: 'h' };
        distance = undefined;
      } else if (estimateUnit === 'km') {
        distance = { value: validNum, unit: 'km' };
        duration = undefined;
      } else if (estimateUnit === 'li') {
        distance = { value: Number((validNum * 0.5).toFixed(3)), unit: 'km' };
        duration = undefined;
      }
    } else {
      distance = undefined;
      duration = undefined;
    }

    const nextConnection: Connection = existing
      ? {
          ...existing,
          destination: { kind: 'object', objectId: destId },
          direction,
          passageKind,
          condition: buildPassageCondition(conditionMode, conditionNote),
          ...(distance ? { distance } : {}),
          ...(duration ? { duration } : {}),
          authored: true,
        }
      : {
          connectionId,
          version: 0,
          from: { objectId: anchorObject.objectId },
          destination: { kind: 'object', objectId: destId },
          direction,
          passageKind,
          condition: buildPassageCondition(conditionMode, conditionNote),
          ...(distance ? { distance } : {}),
          ...(duration ? { duration } : {}),
          sourceRefs: [],
          adoption: 'adopted',
          authored: true,
        };
    if (!distance) delete nextConnection.distance;
    if (!duration) delete nextConnection.duration;

    void commitDeltas(
      [{ op: 'put', collection: 'connections', id: connectionId, value: nextConnection }],
      () => {
        if (!existing) resetPassageForm();
      },
    );
  };

  const handleDeletePassage = (connId: string) => {
    const existing = ownValue(workspace.connections, connId);
    if (!existing || existing.locks?.length) return;
    void commitDeltas([{ op: 'remove', collection: 'connections', id: connId }], () => {
      if (editingId === connId) resetPassageForm();
    });
  };

  const handleRunRoute = async () => {
    if (!routeFromId || !routeToId || routeFromId === routeToId || routeBusy) return;
    setRouteBusy(true);
    try {
      // Build honest route evaluation on projectedWorkspace (respects as-of-T blockades & conditions)
      let rawResult: JsonValue | undefined;
      let objectIds: string[] = [];
      let connectionIds: string[] = [];
      let reachable: 'true' | 'false' | 'unknown' = 'unknown';
      let diagnostics: Array<{ code: string; message: string }> = [];

      const preferHostQuery = Boolean(host.port.query && projectedWorkspace === workspace);
      if (preferHostQuery && host.port.query) {
        try {
          const queryInput: FiniteRouteQuery = {
            fromObjectId: routeFromId,
            toObjectId: routeToId,
            metric: 'hops',
            unit: 'hop',
            searchKind: 'static',
          };
          const reply = await host.port.query(
            'route',
            { projectId: workspace.projectId },
            queryInput as unknown as JsonValue,
            new AbortController().signal,
          );
          rawResult = reply;
          if (reply && typeof reply === 'object' && !Array.isArray(reply)) {
            const rec = reply as Record<string, JsonValue>;
            if (
              rec.reachable === 'true' ||
              rec.reachable === 'false' ||
              rec.reachable === 'unknown'
            ) {
              reachable = rec.reachable;
            }
            if (Array.isArray(rec.objectIds)) {
              objectIds = rec.objectIds.filter((v): v is string => typeof v === 'string');
            }
            if (Array.isArray(rec.connectionIds)) {
              connectionIds = rec.connectionIds.filter((v): v is string => typeof v === 'string');
            }
            if (Array.isArray(rec.diagnostics)) {
              diagnostics = rec.diagnostics.flatMap((d) =>
                d &&
                typeof d === 'object' &&
                !Array.isArray(d) &&
                typeof d.code === 'string' &&
                typeof d.message === 'string'
                  ? [{ code: d.code, message: d.message }]
                  : [],
              );
            }
          }
        } catch {
          // Fall through to local deterministic queryRoute below
        }
      }

      if (objectIds.length === 0 && reachable === 'unknown') {
        const local = queryRoute(projectedWorkspace, {
          fromObjectId: routeFromId,
          toObjectId: routeToId,
          metric: 'hops',
          unit: 'hop',
          graphComplete: true,
          searchKind: 'static',
          qualify: () => 'true',
          context: {
            facts: { secret_passage: true },
          },
        });
        rawResult = local as unknown as JsonValue;
        reachable = local.reachable;
        objectIds = local.objectIds;
        connectionIds = local.connectionIds;
        diagnostics = local.diagnostics.map((d) => ({ code: d.code, message: d.message }));
      }

      const hops = connectionIds.length;
      let totalKm = 0;
      let allHaveKm = hops > 0;
      let totalDurationMins = 0;
      let allHaveDuration = hops > 0;
      let allTeleport = hops > 0;

      for (const cid of connectionIds) {
        const conn = ownValue(projectedWorkspace.connections, cid);
        if (!conn) {
          allHaveKm = false;
          allHaveDuration = false;
          allTeleport = false;
          continue;
        }
        const km = quantityDistanceKm(conn);
        if (km !== undefined) totalKm += km;
        else allHaveKm = false;

        const mins = quantityDurationMinutes(conn);
        if (mins !== undefined) totalDurationMins += mins;
        else allHaveDuration = false;

        if (conn.passageKind !== 'teleport') allTeleport = false;
      }

      let durationSummary: string | undefined;
      let unresolvedDistance = false;
      const modeLabel = t(`atlasDetail.passages.speedModes.${speedProfile}`);

      if (reachable === 'true' && hops > 0) {
        if (speedProfile === 'teleport' && allTeleport) {
          durationSummary = allHaveDuration
            ? formatDurationMinutes(totalDurationMins, t)
            : modeLabel;
        } else if (speedProfile === 'recorded') {
          if (allHaveDuration) {
            durationSummary = formatDurationMinutes(totalDurationMins, t);
          } else {
            durationSummary = t('atlasDetail.passages.routeHopsSummary', { hops });
            if (!allHaveKm) unresolvedDistance = true;
          }
        } else {
          const speedKmh = SPEED_KM_PER_HOUR[speedProfile];
          if (speedKmh && allHaveKm) {
            const estMinutes = (totalKm / speedKmh) * 60;
            durationSummary = t('atlasDetail.passages.routeDurationEstimated', {
              duration: formatDurationMinutes(estMinutes, t),
              mode: modeLabel,
            });
          } else if (allHaveDuration) {
            durationSummary = formatDurationMinutes(totalDurationMins, t);
          } else {
            unresolvedDistance = true;
            durationSummary = t('atlasDetail.passages.routeHopsSummary', { hops });
          }
        }
      }

      setRouteEval({
        reachable,
        objectIds,
        connectionIds,
        hops,
        ...(allHaveKm ? { distanceKm: Number(totalKm.toFixed(2)) } : {}),
        durationSummary,
        unresolvedDistance,
        diagnostics,
        rawResult,
      });

      if (reachable === 'true' && objectIds.length > 0) {
        onRouteResultChange?.({
          objectIds,
          connectionIds,
          label: `${objectName(routeFromId)} → ${objectName(routeToId)}`,
          durationSummary,
        });
      } else {
        onRouteResultChange?.(null);
      }
    } finally {
      setRouteBusy(false);
    }
  };

  const handleClearRoute = () => {
    setRouteEval(null);
    onRouteResultChange?.(null);
  };

  const handleSendToDeepInquiry = () => {
    const ownerMapId = Object.values(workspace.features).find(
      (f) => f.objectId === routeFromId || f.objectId === anchorObject?.objectId,
    )?.mapId;
    navigateFromAtlas(
      projectPath,
      {
        host: 'deepInquiry',
        scenarioId: 'spatial-tactics',
        ...(routeFromId ? { fromObjectId: routeFromId } : {}),
        ...(routeToId ? { toObjectId: routeToId } : {}),
        ...(routeResult?.objectIds?.length ? { objectIds: routeResult.objectIds } : {}),
        ...(ownerMapId ? { mapId: ownerMapId } : {}),
        ...(asOfChapterOrdinal !== undefined ? { asOfChapterOrdinal } : {}),
      },
      { sourceMapId: ownerMapId, sourceObjectId: anchorObject?.objectId },
    );
  };

  const conditionBadgeClass = (mode: PassageConditionMode) => {
    if (mode === 'open') return styles.condOpen;
    if (mode === 'secret') return styles.condSecret;
    if (mode === 'blocked') return styles.condBlocked;
    return undefined;
  };

  const destinationChoices = allAdoptedObjects.filter(
    (item) => item.objectId !== anchorObject?.objectId,
  );
  const routeEndChoices = allAdoptedObjects.filter((item) => item.objectId !== routeFromId);

  return (
    <div className={styles.root} data-atlas-tab="passages">
      {feedback && (
        <MessageBar intent={feedback.intent}>
          <MessageBarBody>{feedback.text}</MessageBarBody>
        </MessageBar>
      )}

      {/* Selected connection quick navigation banner */}
      {selectedConnection && (
        <section className={styles.card} data-selected-connection={selectedConnection.connectionId}>
          <p className={styles.passageTitle}>
            {t('atlasDetail.passages.selectedConnectionBanner', {
              from: objectName(selectedConnection.from.objectId),
              arrow: selectedConnection.direction === 'bidirectional' ? '↔' : '→',
              to:
                selectedConnection.destination.kind === 'object'
                  ? objectName(selectedConnection.destination.objectId)
                  : t('atlas.unknownDestination'),
            })}
          </p>
          <div className="atlas-actions">
            <Button
              size="small"
              appearance="subtle"
              onClick={() => onSelectObject(selectedConnection.from.objectId)}
            >
              {t('atlasDetail.passages.viewFromPlace')}
            </Button>
            {selectedConnection.destination.kind === 'object' && (
              <Button
                size="small"
                appearance="subtle"
                onClick={() =>
                  onSelectObject(
                    selectedConnection.destination.kind === 'object'
                      ? selectedConnection.destination.objectId
                      : null,
                  )
                }
              >
                {t('atlasDetail.passages.viewToPlace')}
              </Button>
            )}
          </div>
        </section>
      )}

      {/* Direct Passages List */}
      <section className={styles.card} aria-label={t('atlas.passageEditor.directPassages')}>
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="link" />
            {t('atlas.passageEditor.directPassages')}
          </h3>
          {editingId && (
            <Button size="small" appearance="subtle" onClick={resetPassageForm}>
              {t('atlasDetail.passages.cancelEdit')}
            </Button>
          )}
        </div>
        {directPassages.length === 0 ? (
          <p className={styles.mutedText}>{t('atlas.passageEditor.emptyPassages')}</p>
        ) : (
          directPassages.map((conn) => {
            const isOutgoing = anchorObject && conn.from.objectId === anchorObject.objectId;
            const peerId = isOutgoing
              ? conn.destination.kind === 'object'
                ? conn.destination.objectId
                : undefined
              : conn.from.objectId;
            const peerTitle = peerId ? objectName(peerId) : t('atlas.unknownDestination');
            const arrow = conn.direction === 'bidirectional' ? '↔' : isOutgoing ? '→' : '←';
            const cond = classifyPassageCondition(conn.condition);
            const active =
              editingId === conn.connectionId ||
              selectedConnection?.connectionId === conn.connectionId;
            return (
              <div
                key={conn.connectionId}
                className={
                  active ? `${styles.passageRow} ${styles.passageRowSelected}` : styles.passageRow
                }
                data-passage-id={conn.connectionId}
              >
                <div className={styles.passageTop}>
                  <span className={styles.passageTitle}>{`${arrow} ${peerTitle}`}</span>
                  <Badge
                    appearance="outline"
                    size="small"
                    className={conditionBadgeClass(cond.mode)}
                  >
                    {t(`atlas.passageEditor.conditions.${cond.mode}`)}
                  </Badge>
                </div>
                <div className={styles.passageMeta}>
                  <span>{t(`atlas.passageEditor.kinds.${conn.passageKind}`)}</span>
                  <span>·</span>
                  <span>
                    {formatConnectionEstimate(conn, t, t('atlasDetail.passages.estimateUnset'))}
                  </span>
                  {cond.note && (
                    <>
                      <span>·</span>
                      <span>{cond.note}</span>
                    </>
                  )}
                </div>
                <div className="atlas-actions">
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() => loadPassageIntoForm(conn)}
                  >
                    {t('atlas.passageEditor.editPassage')}
                  </Button>
                  {peerId && (
                    <Button size="small" appearance="subtle" onClick={() => onSelectObject(peerId)}>
                      {peerTitle}
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={saving || Boolean(conn.locks?.length)}
                    onClick={() => handleDeletePassage(conn.connectionId)}
                  >
                    {t('atlasDetail.passages.deletePassage')}
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </section>

      {/* Visual Passage Editor (ZERO Condition JSON!) */}
      {anchorObject && (
        <section
          className={styles.card}
          aria-label={
            editingId
              ? t('atlas.passageEditor.editPassage')
              : t('atlas.passageEditor.createPassage')
          }
        >
          <div className={styles.cardHead}>
            <h3 className={styles.cardTitle}>
              <FluentIcon name="edit" />
              {editingId
                ? t('atlas.passageEditor.editPassage')
                : t('atlas.passageEditor.createPassage')}
            </h3>
          </div>
          <Field label={t('atlas.passageEditor.destination')}>
            <Select
              size="small"
              value={destId}
              disabled={saving}
              onChange={(_, data) => setDestId(data.value)}
            >
              <option value="">{t('atlas.chooseDestination')}</option>
              {destinationChoices.map((obj) => (
                <option key={obj.objectId} value={obj.objectId}>
                  {objectName(obj.objectId)}
                </option>
              ))}
            </Select>
          </Field>
          <div className="atlas-fields">
            <Field label={t('atlas.passageEditor.kindLabel')}>
              <Select
                size="small"
                value={passageKind}
                disabled={saving}
                onChange={(_, data) => setPassageKind(data.value as Connection['passageKind'])}
              >
                {PASSAGE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {t(`atlas.passageEditor.kinds.${kind}`)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t('atlasDetail.passages.directionLabel')}>
              <Select
                size="small"
                value={direction}
                disabled={saving}
                onChange={(_, data) => setDirection(data.value as Connection['direction'])}
              >
                <option value="bidirectional">
                  {t('atlasDetail.passages.directionBidirectional')}
                </option>
                <option value="forward">{t('atlasDetail.passages.directionForward')}</option>
              </Select>
            </Field>
          </div>
          <Field label={t('atlas.passageEditor.conditionLabel')}>
            <SegmentedControl
              variant="compact"
              className={styles.capsuleGroup}
              aria-label={t('atlas.passageEditor.conditionLabel')}
              value={conditionMode}
              onChange={setConditionMode}
              options={CONDITION_MODES.map((mode) => ({
                value: mode,
                label: t(`atlas.passageEditor.conditions.${mode}`),
                buttonProps: { 'data-condition-capsule': mode },
              }))}
            />
          </Field>
          {(conditionMode === 'conditional' || conditionMode === 'secret') && (
            <Field label={t('atlasDetail.passages.conditionNoteLabel')}>
              <Input
                size="small"
                value={conditionNote}
                disabled={saving}
                placeholder={t('atlasDetail.passages.conditionNotePlaceholder')}
                onChange={(_, data) => setConditionNote(data.value)}
              />
            </Field>
          )}
          <div className="atlas-fields">
            <Field label={t('atlasDetail.passages.estimateValueLabel')}>
              <Input
                size="small"
                type="number"
                min={0}
                value={estimateValue}
                disabled={saving}
                placeholder={t('atlasDetail.passages.estimateValuePlaceholder')}
                onChange={(_, data) => setEstimateValue(data.value)}
              />
            </Field>
            <Field label={t('atlas.passageEditor.travelUnit')}>
              <Select
                size="small"
                value={estimateUnit}
                disabled={saving}
                onChange={(_, data) => setEstimateUnit(data.value as TravelUnitChoice)}
              >
                <option value="min">{t('atlas.passageEditor.units.minutes')}</option>
                <option value="h">{t('atlas.passageEditor.units.hours')}</option>
                <option value="days">{t('atlas.passageEditor.units.days')}</option>
                <option value="km">{t('atlas.passageEditor.units.km')}</option>
                <option value="li">{t('atlas.passageEditor.units.li')}</option>
              </Select>
            </Field>
          </div>
          <div className="atlas-actions">
            <Button
              size="small"
              appearance="primary"
              disabled={saving || !destId}
              data-passage-submit="true"
              onClick={handleSavePassage}
            >
              {editingId
                ? t('atlasDetail.passages.updateSelectedPassage')
                : t('atlasDetail.passages.addNewPassage')}
            </Button>
            {editingId && (
              <Button size="small" appearance="subtle" onClick={resetPassageForm}>
                {t('atlasDetail.passages.cancelEdit')}
              </Button>
            )}
          </div>
        </section>
      )}

      {/* Live Canvas Route Planner */}
      <section className={styles.card} aria-label={t('atlasDetail.passages.routeSectionTitle')}>
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="pin" />
            {t('atlasDetail.passages.routeSectionTitle')}
          </h3>
        </div>
        <Field label={t('atlasDetail.passages.routeStartLabel')}>
          <Select
            size="small"
            value={routeFromId}
            onChange={(_, data) => {
              setRouteFromId(data.value);
              if (routeToId === data.value) setRouteToId('');
            }}
          >
            <option value="">{t('atlas.chooseDestination')}</option>
            {allAdoptedObjects.map((obj) => (
              <option key={obj.objectId} value={obj.objectId}>
                {objectName(obj.objectId)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('atlasDetail.passages.routeEndLabel')}>
          <Select size="small" value={routeToId} onChange={(_, data) => setRouteToId(data.value)}>
            <option value="">{t('atlasDetail.passages.routeChooseEnd')}</option>
            {routeEndChoices.map((obj) => (
              <option key={obj.objectId} value={obj.objectId}>
                {objectName(obj.objectId)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('atlasDetail.passages.routeSpeedLabel')}>
          <Select
            size="small"
            value={speedProfile}
            onChange={(_, data) => setSpeedProfile(data.value as SpeedProfileId)}
          >
            {(['recorded', 'foot', 'horse', 'sword', 'vehicle', 'teleport'] as const).map(
              (mode) => (
                <option key={mode} value={mode}>
                  {t(`atlasDetail.passages.speedModes.${mode}`)}
                </option>
              ),
            )}
          </Select>
        </Field>
        <div className="atlas-actions">
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="play" />}
            disabled={!routeFromId || !routeToId || routeBusy}
            data-route-run="true"
            onClick={() => void handleRunRoute()}
          >
            {t('atlasDetail.passages.runRouteAction')}
          </Button>
          {(routeEval || routeResult) && (
            <Button
              size="small"
              appearance="subtle"
              data-route-clear="true"
              onClick={handleClearRoute}
            >
              {t('atlasDetail.passages.clearRouteAction')}
            </Button>
          )}
        </div>

        {routeEval && (
          <div
            className={styles.routeSummaryBox}
            role="region"
            aria-label={t('atlas.query.result')}
          >
            <p className={styles.passageTitle}>
              {routeEval.reachable === 'true'
                ? t('atlasDetail.passages.routeReachable')
                : routeEval.reachable === 'false'
                  ? t('atlasDetail.passages.routeUnreachable')
                  : t('atlasDetail.passages.routeUnknown')}
            </p>
            {routeEval.reachable === 'true' && (
              <>
                <p className={styles.mutedText}>
                  {t('atlasDetail.passages.routeHopsSummary', { hops: routeEval.hops })}
                  {routeEval.distanceKm !== undefined
                    ? ` · ${t('atlasDetail.passages.routeDistanceSummary', { distance: routeEval.distanceKm })}`
                    : ''}
                </p>
                {routeEval.durationSummary && (
                  <p className={styles.passageTitle}>{routeEval.durationSummary}</p>
                )}
                {routeEval.unresolvedDistance && (
                  <p className={styles.mutedText}>
                    {t('atlasDetail.passages.routeDurationUnresolved')}
                  </p>
                )}
                {routeEval.objectIds.length > 0 && (
                  <div
                    className={styles.routeStopList}
                    aria-label={t('atlasDetail.passages.routeStopsLabel')}
                  >
                    {routeEval.objectIds.map((stopId, idx) => (
                      <span key={`${stopId}:${idx}`} className={styles.routeStopList}>
                        {idx > 0 && <span className={styles.mutedText}>→</span>}
                        <Button
                          size="small"
                          appearance="subtle"
                          onClick={() => onSelectObject(stopId)}
                        >
                          {objectName(stopId)}
                        </Button>
                      </span>
                    ))}
                  </div>
                )}
              </>
            )}
            {routeEval.reachable === 'false' && (
              <p className={styles.mutedText}>{t('atlas.passageEditor.routeBlockedAtMoment')}</p>
            )}
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="sparkle" />}
              data-route-deep-inquiry="true"
              onClick={handleSendToDeepInquiry}
            >
              {t('atlasDetail.passages.routeSendInquiry')}
            </Button>
          </div>
        )}
      </section>

      {/* Collapsed-by-default read-only diagnostics */}
      <Collapsible
        className="atlas-collapsible"
        headerClassName="atlas-collapsible__header"
        bodyClassName="atlas-collapsible__body"
        header={t('atlasDetail.passages.advancedReadonlyTitle')}
      >
        {routeEval?.rawResult ? (
          <pre className={styles.debugPre}>{JSON.stringify(routeEval.rawResult, null, 2)}</pre>
        ) : (
          <p className={styles.mutedText}>{t('atlasDetail.passages.advancedNoDiagnostics')}</p>
        )}
      </Collapsible>
    </div>
  );
}
