import { useEffect, useMemo, useState } from 'react';
import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  Connection,
  JsonValue,
  NamespacedExtension,
  SpatialObject,
  StoryFieldChange,
  StoryPatch,
} from '@closure/shared-contracts/atlas';
import {
  applyStoryPatch,
  isStoryPatches,
  makeAtlasCommand,
  ownValue,
} from '@closure/shared-contracts/atlas';
import type { AtlasStoryEventPage } from '@closure/shared-contracts/contracts/atlas-workspace';
import type { AssetCard, EpisodeOutline } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Select,
  Textarea,
  ToggleButton,
  makeStyles,
  shorthands,
  tokens,
} from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { ContentTransition } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { AtlasWorkspaceHost } from './atlasWorkspaceHost';

export type EvolutionActionKind = 'damage' | 'seal' | 'territory' | 'reveal' | 'rename';
export type TerritoryControlStatus = 'controlled' | 'contested' | 'besieged' | 'fallen' | 'ruins';

export interface StructuredEvolutionRecord {
  id: string;
  action: EvolutionActionKind;
  chapterId?: string;
  chapterOrdinal?: number;
  chapterLabel?: string;
  storyTimeLabel?: string;
  reason: string;
  summary: string;
  descriptor: Record<string, JsonValue>;
  beforeSnapshot?: {
    title?: string;
    storyState?: JsonValue;
    sealReason?: JsonValue;
    controllingFactionId?: JsonValue;
    controllingFactionName?: JsonValue;
    controlStatus?: JsonValue;
    territoryColor?: JsonValue;
    fogVisibility?: JsonValue;
    appearanceNote?: JsonValue;
  };
  operationId?: string;
  revision?: number;
}

const EVOLUTION_ACTIONS: readonly EvolutionActionKind[] = [
  'damage',
  'seal',
  'territory',
  'reveal',
  'rename',
];

const CONTROL_STATUSES: readonly TerritoryControlStatus[] = [
  'controlled',
  'contested',
  'besieged',
  'fallen',
  'ruins',
];

const FACTION_COLOR_SLOTS = [0, 1, 2, 3, 4, 5] as const;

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
  swatchRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 'var(--space-2xs)',
    alignItems: 'center',
  },
  swatchDot: {
    display: 'inline-block',
    width: '12px',
    height: '12px',
    borderRadius: 'var(--radius-circle)',
    ...shorthands.borderWidth('2px'),
    ...shorthands.borderStyle('solid'),
    flexShrink: 0,
  },
  timelineItem: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-2xs)',
    padding: 'var(--space-xs) var(--space-sm)',
    borderRadius: 'var(--radius-sm)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--surface-container-low)',
    minWidth: 0,
  },
  timelineItemFuture: {
    opacity: 0.72,
    ...shorthands.borderStyle('dashed'),
  },
  timelineTop: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-2xs)',
  },
  timelineTitle: {
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: 'var(--on-surface)',
    overflowWrap: 'anywhere',
  },
  badgeDamage: {
    backgroundColor: 'var(--atlas-damage-bg)',
    color: 'var(--atlas-damage-text)',
    ...shorthands.borderColor('var(--atlas-damage-stroke)'),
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

function readEvolutionLog(object: SpatialObject | undefined): StructuredEvolutionRecord[] {
  const raw = object?.properties?.evolutionLog;
  if (!Array.isArray(raw)) return [];
  const out: StructuredEvolutionRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, JsonValue>;
    if (
      typeof rec.id !== 'string' ||
      typeof rec.action !== 'string' ||
      typeof rec.reason !== 'string'
    ) {
      continue;
    }
    const action = EVOLUTION_ACTIONS.includes(rec.action as EvolutionActionKind)
      ? (rec.action as EvolutionActionKind)
      : 'damage';
    out.push({
      id: rec.id,
      action,
      ...(typeof rec.chapterId === 'string' ? { chapterId: rec.chapterId } : {}),
      ...(typeof rec.chapterOrdinal === 'number' ? { chapterOrdinal: rec.chapterOrdinal } : {}),
      ...(typeof rec.chapterLabel === 'string' ? { chapterLabel: rec.chapterLabel } : {}),
      ...(typeof rec.storyTimeLabel === 'string' ? { storyTimeLabel: rec.storyTimeLabel } : {}),
      reason: rec.reason,
      summary: typeof rec.summary === 'string' ? rec.summary : rec.reason,
      descriptor:
        rec.descriptor && typeof rec.descriptor === 'object' && !Array.isArray(rec.descriptor)
          ? (rec.descriptor as Record<string, JsonValue>)
          : {},
      ...(rec.beforeSnapshot &&
      typeof rec.beforeSnapshot === 'object' &&
      !Array.isArray(rec.beforeSnapshot)
        ? { beforeSnapshot: rec.beforeSnapshot as StructuredEvolutionRecord['beforeSnapshot'] }
        : {}),
      ...(typeof rec.operationId === 'string' ? { operationId: rec.operationId } : {}),
      ...(typeof rec.revision === 'number' ? { revision: rec.revision } : {}),
    });
  }
  return out;
}

function makePropChange(
  props: Record<string, JsonValue>,
  key: string,
  after: JsonValue,
): StoryFieldChange | undefined {
  const hasBefore = Object.hasOwn(props, key);
  const before = hasBefore ? props[key] : undefined;
  if (hasBefore && JSON.stringify(before) === JSON.stringify(after)) return undefined;
  return { ...(hasBefore ? { before } : {}), after };
}

export interface AtlasEvolutionTabProps {
  workspace: AtlasWorkspace;
  projectedWorkspace: AtlasWorkspace;
  selectedObject?: SpatialObject;
  selectedConnection?: Connection;
  asOfChapterOrdinal?: number;
  projectPath: string;
  host: AtlasWorkspaceHost;
  onWorkspaceUpdated?: (ws: AtlasWorkspace) => void;
  onEnterCornerAlign?: () => void;
}

export function AtlasEvolutionTab({
  workspace,
  projectedWorkspace,
  selectedObject,
  selectedConnection,
  asOfChapterOrdinal,
  projectPath,
  host,
  onWorkspaceUpdated,
  onEnterCornerAlign,
}: AtlasEvolutionTabProps) {
  const styles = useStyles();
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const creativeFields = useAppStore((s) => s.creativeFields);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const navigateFromAtlas = useAppStore((s) => s.navigateFromAtlas);
  const selectChapter = useAppStore((s) => s.selectChapter);

  const activeCollection: 'objects' | 'connections' | null = selectedObject
    ? 'objects'
    : selectedConnection
      ? 'connections'
      : null;
  const activeEntity = selectedObject ?? selectedConnection;
  const isLocked = Boolean(activeEntity?.locks?.length);
  const lockReason =
    activeEntity?.locks?.[0]?.reason || t('atlasDetail.evolution.lockDefaultReason');

  // Faction organization cards
  const organizationCards = useMemo(() => {
    const raw = creativeFields.asset_cards;
    if (!Array.isArray(raw)) return [];
    return (raw as AssetCard[]).filter(
      (c): c is Extract<AssetCard, { type: 'organization' }> =>
        Boolean(c) &&
        typeof c === 'object' &&
        c.type === 'organization' &&
        typeof c.id === 'string',
    );
  }, [creativeFields.asset_cards]);

  // Chapter list from novelChapters + episode_outlines
  const chapterOptions = useMemo(() => {
    const options: Array<{ key: string; chapterId?: string; ordinal: number; label: string }> = [];
    const seenOrdinals = new Set<number>();
    novelChapters.forEach((ch, idx) => {
      const ordinal = idx + 1;
      seenOrdinals.add(ordinal);
      const title = ch.title?.trim() ? ` · ${ch.title.trim()}` : '';
      options.push({
        key: ch.id,
        chapterId: ch.id,
        ordinal,
        label: `${t('atlasDetail.drawer.chapterMoment', { chapter: ordinal })}${title}`,
      });
    });
    const episodes = Array.isArray(creativeFields.episode_outlines)
      ? (creativeFields.episode_outlines as EpisodeOutline[])
      : [];
    for (const ep of episodes) {
      if (seenOrdinals.has(ep.index)) continue;
      seenOrdinals.add(ep.index);
      options.push({
        key: ep.id,
        chapterId: ep.id,
        ordinal: ep.index,
        label: `${t('atlasDetail.drawer.chapterMoment', { chapter: ep.index })} · ${ep.title}`,
      });
    }
    return options.sort((a, b) => a.ordinal - b.ordinal);
  }, [novelChapters, creativeFields.episode_outlines, t]);

  // Wizard state (ZERO JSON!)
  const [actionKind, setActionKind] = useState<EvolutionActionKind>(
    selectedConnection && !selectedObject ? 'seal' : 'damage',
  );
  const [damageMode, setDamageMode] = useState<'damaged' | 'destroyed'>('destroyed');
  const [factionCardId, setFactionCardId] = useState('');
  const [customFactionName, setCustomFactionName] = useState('');
  const [controlStatus, setControlStatus] = useState<TerritoryControlStatus>('controlled');
  const [territoryColorSlot, setTerritoryColorSlot] = useState<string>(
    typeof selectedObject?.properties?.territoryColor === 'string'
      ? selectedObject.properties.territoryColor
      : '',
  );
  const [renameTitle, setRenameTitle] = useState(selectedObject?.title ?? '');
  const [appearanceNote, setAppearanceNote] = useState('');
  const [selectedChapterKey, setSelectedChapterKey] = useState('');
  const [manualChapterOrdinal, setManualChapterOrdinal] = useState(
    asOfChapterOrdinal !== undefined ? String(asOfChapterOrdinal) : '',
  );
  const [storyTimeLabel, setStoryTimeLabel] = useState('');
  const [reason, setReason] = useState('');
  const [acceptedEvents, setAcceptedEvents] = useState<AtlasStoryEventPage['items']>([]);
  const [selectedEventIdx, setSelectedEventIdx] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ intent: 'success' | 'warning'; text: string } | null>(
    null,
  );

  useEffect(() => {
    setRenameTitle(selectedObject?.title ?? '');
    setTerritoryColorSlot(
      typeof selectedObject?.properties?.territoryColor === 'string'
        ? selectedObject.properties.territoryColor
        : '',
    );
    if (selectedConnection && !selectedObject) {
      setActionKind('seal');
    }
    setFeedback(null);
    setAcceptedEvents([]);
    setSelectedEventIdx('');
  }, [selectedObject?.objectId, selectedConnection?.connectionId]);

  useEffect(() => {
    if (asOfChapterOrdinal !== undefined) {
      setManualChapterOrdinal(String(asOfChapterOrdinal));
      const matched = chapterOptions.find((opt) => opt.ordinal === asOfChapterOrdinal);
      if (matched) setSelectedChapterKey(matched.key);
    }
  }, [asOfChapterOrdinal, chapterOptions]);

  // Optionally load verified accepted events in background if host supports bindingTargets + storyEvents
  useEffect(() => {
    if (!selectedObject?.locationId || !host.port.bindingTargets || !host.port.storyEvents) return;
    const abort = new AbortController();
    void host.port
      .bindingTargets({ search: '' }, abort.signal)
      .then((catalog) => {
        if (abort.signal.aborted) return;
        const member = catalog.items.find(
          (item) => item.kind === 'location' && item.id === selectedObject.locationId,
        );
        if (!member || !host.port.storyEvents) return;
        return host.port.storyEvents(
          {
            targets: [
              {
                collection: 'objects',
                id: selectedObject.objectId,
                version: selectedObject.version,
                locationObjectId: selectedObject.objectId,
                locationId: member.id,
                locationRef: member.ref,
              },
            ],
            horizon: { kind: 'whole-book-author-plan' },
            limit: 16,
          },
          abort.signal,
        );
      })
      .then((page) => {
        if (abort.signal.aborted || !page) return;
        setAcceptedEvents(page.items);
      })
      .catch(() => {
        // Optional enrichment; wizard works without external event catalog.
      });
    return () => abort.abort();
  }, [selectedObject?.objectId, selectedObject?.version, selectedObject?.locationId, host.port]);

  const commitCommand = async (
    deltas: AtlasDelta[],
    actorId: string,
    successText: string,
  ): Promise<boolean> => {
    const abort = new AbortController();
    const command = makeAtlasCommand(
      workspace,
      {
        operationId: crypto.randomUUID(),
        projectId: workspace.projectId,
        actor: { id: actorId, kind: 'author' },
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
      setFeedback({ intent: 'success', text: successText });
      return true;
    }
    setFeedback({ intent: 'warning', text: t('atlasDetail.evolution.submitError') });
    return false;
  };

  const handleUnlock = async () => {
    if (!activeEntity || !activeCollection || !isLocked || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const ownerId = activeEntity.locks?.[0]?.ownerId || 'author';
      const unlocked = { ...activeEntity };
      delete unlocked.locks;
      const delta: AtlasDelta =
        activeCollection === 'objects'
          ? {
              op: 'put',
              collection: 'objects',
              id: (activeEntity as SpatialObject).objectId,
              value: unlocked as SpatialObject,
            }
          : {
              op: 'put',
              collection: 'connections',
              id: (activeEntity as Connection).connectionId,
              value: unlocked as Connection,
            };
      await commitCommand([delta], ownerId, t('atlas.applied'));
    } finally {
      setBusy(false);
    }
  };

  const handleLock = async () => {
    if (!activeEntity || !activeCollection || isLocked || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const lockedEntity = {
        ...activeEntity,
        locks: [{ ownerId: 'author', reason: t('atlasDetail.evolution.lockDefaultReason') }],
      };
      const delta: AtlasDelta =
        activeCollection === 'objects'
          ? {
              op: 'put',
              collection: 'objects',
              id: (activeEntity as SpatialObject).objectId,
              value: lockedEntity as SpatialObject,
            }
          : {
              op: 'put',
              collection: 'connections',
              id: (activeEntity as Connection).connectionId,
              value: lockedEntity as Connection,
            };
      await commitCommand([delta], 'author', t('atlas.applied'));
    } finally {
      setBusy(false);
    }
  };

  const handleQuickFactionTint = async (slot: string) => {
    if (!selectedObject || isLocked || busy) return;
    setTerritoryColorSlot(slot);
    setBusy(true);
    setFeedback(null);
    try {
      const nextProps: Record<string, JsonValue> = { ...(selectedObject.properties ?? {}) };
      if (slot) nextProps.territoryColor = slot;
      else delete nextProps.territoryColor;
      const updated: SpatialObject = {
        ...selectedObject,
        properties: nextProps,
        authored: true,
      };
      await commitCommand(
        [{ op: 'put', collection: 'objects', id: selectedObject.objectId, value: updated }],
        'author',
        t('atlas.applied'),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitEvolution = async () => {
    if (!activeEntity || !activeCollection || isLocked || busy) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason) return;

    const chosenChapter = chapterOptions.find((opt) => opt.key === selectedChapterKey);
    const parsedManual = manualChapterOrdinal.trim()
      ? Number(manualChapterOrdinal.trim())
      : undefined;
    const chapterOrdinal =
      chosenChapter?.ordinal ??
      (parsedManual !== undefined && Number.isInteger(parsedManual) && parsedManual > 0
        ? parsedManual
        : asOfChapterOrdinal);
    const chapterId = chosenChapter?.chapterId;
    const chapterLabel =
      chosenChapter?.label ??
      (chapterOrdinal !== undefined
        ? t('atlasDetail.drawer.chapterMoment', { chapter: chapterOrdinal })
        : undefined);

    const pickedEvent =
      selectedEventIdx !== '' ? acceptedEvents[Number(selectedEventIdx)] : undefined;

    setBusy(true);
    setFeedback(null);

    try {
      // Connection evolution (seal/collapse)
      if (activeCollection === 'connections' && selectedConnection) {
        const sealedCondition = { kind: 'constant' as const, value: 'false' as const };
        const descriptor: Record<string, JsonValue> = {
          kind: 'destroy_or_seal',
          targetCollection: 'connections',
          targetId: selectedConnection.connectionId,
          expectedVersion: selectedConnection.version,
          mode: 'seal',
          reason: trimmedReason,
          afterCondition: sealedCondition,
        };
        if (pickedEvent && host.port.executeStory) {
          const patch: StoryPatch = {
            collection: 'connections',
            id: selectedConnection.connectionId,
            version: selectedConnection.version,
            fields: {
              condition: {
                ...(selectedConnection.condition !== undefined
                  ? { before: selectedConnection.condition as unknown as JsonValue }
                  : {}),
                after: sealedCondition as unknown as JsonValue,
              },
            },
          };
          const command: AtlasCommand = {
            operationId: crypto.randomUUID(),
            projectId: workspace.projectId,
            baseRevision: workspace.revision,
            actor: { id: 'author', kind: 'author' },
            intent: 'story_change',
            preconditions: [],
            deltas: [],
            storyPatches: [patch],
            ...pickedEvent.commandMetadata,
          };
          const delivery = await host.port.executeStory(
            { command, selection: pickedEvent.selection },
            new AbortController().signal,
          );
          if (delivery.status === 'settled' && delivery.delivery.receipt.status === 'applied') {
            try {
              const fresh = await host.port.read(workspace.projectId, new AbortController().signal);
              onWorkspaceUpdated?.(fresh);
            } catch {
              // Optional
            }
            setReason('');
            setFeedback({ intent: 'success', text: t('atlasDetail.evolution.submitSuccess') });
          } else {
            setFeedback({ intent: 'warning', text: t('atlasDetail.evolution.submitError') });
          }
          return;
        }
        const updatedConn: Connection = {
          ...selectedConnection,
          condition: sealedCondition,
          authored: true,
        };
        const ok = await commitCommand(
          [
            {
              op: 'put',
              collection: 'connections',
              id: selectedConnection.connectionId,
              value: updatedConn,
            },
          ],
          'author',
          `${t('atlasDetail.evolution.submitSuccess')} (${String(descriptor.kind)})`,
        );
        if (ok) setReason('');
        return;
      }

      if (!selectedObject) return;

      const prevProps = selectedObject.properties ?? {};
      const nextProps: Record<string, JsonValue> = { ...prevProps };
      let nextTitle = selectedObject.title;
      let nextExtensions = selectedObject.extensions;
      let descriptor: Record<string, JsonValue>;
      let actionSummary = '';
      const propChanges: Record<string, StoryFieldChange> = {};
      const fieldChanges: Record<string, StoryFieldChange> = {};

      if (actionKind === 'damage') {
        const nextState = damageMode;
        nextProps.storyState = nextState;
        nextProps.sealReason = trimmedReason;
        descriptor =
          nextState === 'destroyed'
            ? {
                kind: 'destroy_or_seal',
                targetCollection: 'objects',
                targetId: selectedObject.objectId,
                expectedVersion: selectedObject.version,
                mode: 'destroy',
                reason: trimmedReason,
              }
            : {
                kind: 'update_object_state',
                objectId: selectedObject.objectId,
                expectedVersion: selectedObject.version,
                state: 'damaged',
                properties: { sealReason: { after: trimmedReason } },
              };
        const c1 = makePropChange(prevProps, 'storyState', nextState);
        if (c1) propChanges.storyState = c1;
        const c2 = makePropChange(prevProps, 'sealReason', trimmedReason);
        if (c2) propChanges.sealReason = c2;
        actionSummary = t(`atlasDetail.evolution.actions.damage`);
      } else if (actionKind === 'seal') {
        nextProps.storyState = 'sealed';
        nextProps.sealReason = trimmedReason;
        descriptor = {
          kind: 'destroy_or_seal',
          targetCollection: 'objects',
          targetId: selectedObject.objectId,
          expectedVersion: selectedObject.version,
          mode: 'seal',
          reason: trimmedReason,
        };
        const c1 = makePropChange(prevProps, 'storyState', 'sealed');
        if (c1) propChanges.storyState = c1;
        const c2 = makePropChange(prevProps, 'sealReason', trimmedReason);
        if (c2) propChanges.sealReason = c2;
        actionSummary = t('atlasDetail.evolution.actions.seal');
      } else if (actionKind === 'territory') {
        const chosenFaction = organizationCards.find((c) => c.id === factionCardId);
        const resolvedFactionName = chosenFaction?.name ?? customFactionName.trim();
        const resolvedFactionId = chosenFaction?.id ?? (resolvedFactionName || 'faction-custom');
        nextProps.controllingFactionId = resolvedFactionId;
        if (resolvedFactionName) nextProps.controllingFactionName = resolvedFactionName;
        nextProps.controlStatus = controlStatus;
        nextProps.storyState = controlStatus === 'ruins' ? 'destroyed' : 'occupied';
        if (territoryColorSlot) nextProps.territoryColor = territoryColorSlot;
        descriptor = {
          kind: 'update_territory_control',
          objectId: selectedObject.objectId,
          expectedVersion: selectedObject.version,
          controllingFactionId: resolvedFactionId,
          controlStatus,
          ...(territoryColorSlot ? { territoryColor: territoryColorSlot } : {}),
          reason: trimmedReason,
        };
        const c1 = makePropChange(prevProps, 'controllingFactionId', resolvedFactionId);
        if (c1) propChanges.controllingFactionId = c1;
        const c2 = makePropChange(prevProps, 'controlStatus', controlStatus);
        if (c2) propChanges.controlStatus = c2;
        const c3 = makePropChange(prevProps, 'storyState', nextProps.storyState);
        if (c3) propChanges.storyState = c3;
        actionSummary = resolvedFactionName
          ? `${t('atlasDetail.evolution.actions.territory')} · ${resolvedFactionName}`
          : t('atlasDetail.evolution.actions.territory');
      } else if (actionKind === 'reveal') {
        nextProps.fogVisibility = 'known';
        nextProps.fogRevealed = true;
        const existingFog = (selectedObject.extensions ?? []).find(
          (e) => e.namespace === 'closure:spatial-fog' && e.schemaVersion === 1,
        );
        const prevFogPayload =
          existingFog?.payload &&
          typeof existingFog.payload === 'object' &&
          !Array.isArray(existingFog.payload)
            ? (existingFog.payload as Record<string, JsonValue>)
            : {};
        const nextFogExt: NamespacedExtension = {
          namespace: 'closure:spatial-fog',
          schemaVersion: 1,
          payload: {
            ...prevFogPayload,
            defaultVisibility: 'known',
            ...(chapterId ? { readerUnlockedAtEpisodeId: chapterId } : {}),
          },
        };
        nextExtensions = [
          ...(selectedObject.extensions ?? []).filter(
            (e) => !(e.namespace === 'closure:spatial-fog' && e.schemaVersion === 1),
          ),
          nextFogExt,
        ];
        descriptor = {
          kind: 'update_object_state',
          objectId: selectedObject.objectId,
          expectedVersion: selectedObject.version,
          properties: {
            fogVisibility: { after: 'known' },
            fogRevealed: { after: true },
          },
        };
        const c1 = makePropChange(prevProps, 'fogVisibility', 'known');
        if (c1) propChanges.fogVisibility = c1;
        const c2 = makePropChange(prevProps, 'fogRevealed', true);
        if (c2) propChanges.fogRevealed = c2;
        actionSummary = t('atlasDetail.evolution.actions.reveal');
      } else {
        // rename / reskin
        const cleanedTitle = renameTitle.trim();
        if (cleanedTitle && cleanedTitle !== selectedObject.title) {
          nextTitle = cleanedTitle;
          fieldChanges.title = { before: selectedObject.title, after: cleanedTitle };
        }
        if (appearanceNote.trim()) {
          nextProps.appearanceNote = appearanceNote.trim();
          const c1 = makePropChange(prevProps, 'appearanceNote', appearanceNote.trim());
          if (c1) propChanges.appearanceNote = c1;
        }
        descriptor = {
          kind: 'update_object_state',
          objectId: selectedObject.objectId,
          expectedVersion: selectedObject.version,
          ...(cleanedTitle && cleanedTitle !== selectedObject.title
            ? { title: { before: selectedObject.title, after: cleanedTitle } }
            : {}),
          ...(appearanceNote.trim()
            ? { properties: { appearanceNote: { after: appearanceNote.trim() } } }
            : {}),
        };
        actionSummary =
          cleanedTitle && cleanedTitle !== selectedObject.title
            ? `${t('atlasDetail.evolution.actions.rename')} · ${cleanedTitle}`
            : t('atlasDetail.evolution.actions.rename');
      }

      // Lane A: Verified accepted story event -> executeStory with validated StoryPatch
      if (pickedEvent && host.port.executeStory) {
        const patch: StoryPatch = {
          collection: 'objects',
          id: selectedObject.objectId,
          version: selectedObject.version,
          fields: fieldChanges,
          ...(Object.keys(propChanges).length > 0 ? { properties: propChanges } : {}),
        };
        if (isStoryPatches([patch]) && applyStoryPatch(selectedObject, patch)) {
          const command: AtlasCommand = {
            operationId: crypto.randomUUID(),
            projectId: workspace.projectId,
            baseRevision: workspace.revision,
            actor: { id: 'author', kind: 'author' },
            intent: 'story_change',
            preconditions: [],
            deltas: [],
            storyPatches: [patch],
            ...pickedEvent.commandMetadata,
          };
          const delivery = await host.port.executeStory(
            { command, selection: pickedEvent.selection },
            new AbortController().signal,
          );
          if (delivery.status === 'settled' && delivery.delivery.receipt.status === 'applied') {
            try {
              const fresh = await host.port.read(workspace.projectId, new AbortController().signal);
              onWorkspaceUpdated?.(fresh);
            } catch {
              // Optional
            }
            setReason('');
            setAppearanceNote('');
            setFeedback({ intent: 'success', text: t('atlasDetail.evolution.submitSuccess') });
            return;
          }
          setFeedback({ intent: 'warning', text: t('atlasDetail.evolution.submitError') });
          return;
        }
      }

      // Lane B: Direct structured author evolution record on the workspace
      const existingLog = readEvolutionLog(selectedObject);
      const recordEntry: StructuredEvolutionRecord = {
        id: crypto.randomUUID(),
        action: actionKind,
        ...(chapterId ? { chapterId } : {}),
        ...(chapterOrdinal !== undefined ? { chapterOrdinal } : {}),
        ...(chapterLabel ? { chapterLabel } : {}),
        ...(storyTimeLabel.trim() ? { storyTimeLabel: storyTimeLabel.trim() } : {}),
        reason: trimmedReason,
        summary: actionSummary,
        descriptor,
        beforeSnapshot: {
          title: selectedObject.title,
          ...(Object.hasOwn(prevProps, 'storyState') ? { storyState: prevProps.storyState } : {}),
          ...(Object.hasOwn(prevProps, 'sealReason') ? { sealReason: prevProps.sealReason } : {}),
          ...(Object.hasOwn(prevProps, 'controllingFactionId')
            ? { controllingFactionId: prevProps.controllingFactionId }
            : {}),
          ...(Object.hasOwn(prevProps, 'controllingFactionName')
            ? { controllingFactionName: prevProps.controllingFactionName }
            : {}),
          ...(Object.hasOwn(prevProps, 'controlStatus')
            ? { controlStatus: prevProps.controlStatus }
            : {}),
          ...(Object.hasOwn(prevProps, 'territoryColor')
            ? { territoryColor: prevProps.territoryColor }
            : {}),
          ...(Object.hasOwn(prevProps, 'fogVisibility')
            ? { fogVisibility: prevProps.fogVisibility }
            : {}),
          ...(Object.hasOwn(prevProps, 'appearanceNote')
            ? { appearanceNote: prevProps.appearanceNote }
            : {}),
        },
        revision: workspace.revision + 1,
      };
      nextProps.evolutionLog = [...existingLog, recordEntry] as unknown as JsonValue;

      const updatedObject: SpatialObject = {
        ...selectedObject,
        title: nextTitle,
        properties: nextProps,
        ...(nextExtensions ? { extensions: nextExtensions } : {}),
        authored: true,
      };
      const ok = await commitCommand(
        [{ op: 'put', collection: 'objects', id: selectedObject.objectId, value: updatedObject }],
        'author',
        t('atlasDetail.evolution.submitSuccess'),
      );
      if (ok) {
        setReason('');
        setAppearanceNote('');
      }
    } finally {
      setBusy(false);
    }
  };

  // Build unified as-of-T timeline for active object/connection
  const timelineEntries = useMemo(() => {
    const entries: StructuredEvolutionRecord[] = [];
    const seenIds = new Set<string>();

    // 1. Structured evolutionLog on object
    const projectedObj = selectedObject
      ? (ownValue(projectedWorkspace.objects, selectedObject.objectId) ?? selectedObject)
      : undefined;
    for (const item of readEvolutionLog(projectedObj ?? selectedObject)) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      entries.push(item);
    }

    // 2. Native storyPatches in workspace.history touching active entity
    const targetId = selectedObject?.objectId ?? selectedConnection?.connectionId;
    const undoneOps = new Set(workspace.history.filter((h) => h.undoOf).map((h) => h.undoOf!));
    if (targetId) {
      for (const h of workspace.history) {
        if (h.undoOf || undoneOps.has(h.operationId)) continue;
        const matchingPatches = (h.storyPatches ?? []).filter((p) => p.id === targetId);
        if (matchingPatches.length === 0) continue;
        const id = `history:${h.operationId}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const chapterRef = h.sourceScope?.[0]?.id;
        const firstPatch = matchingPatches[0]!;
        const stateAfter = firstPatch.properties?.storyState?.after;
        const action: EvolutionActionKind =
          stateAfter === 'destroyed' || stateAfter === 'damaged'
            ? 'damage'
            : stateAfter === 'sealed' || firstPatch.fields.condition
              ? 'seal'
              : firstPatch.properties?.controllingFactionId
                ? 'territory'
                : firstPatch.properties?.fogRevealed
                  ? 'reveal'
                  : 'rename';
        const reasonText =
          typeof firstPatch.properties?.sealReason?.after === 'string'
            ? firstPatch.properties.sealReason.after
            : t(`atlasDetail.evolution.actions.${action}`);
        entries.push({
          id,
          action,
          ...(chapterRef ? { chapterId: chapterRef } : {}),
          reason: reasonText,
          summary: t(`atlasDetail.evolution.actions.${action}`),
          descriptor: { operationId: h.operationId },
          operationId: h.operationId,
          revision: h.revision,
        });
      }
    }

    return entries.sort((a, b) => (a.chapterOrdinal ?? 0) - (b.chapterOrdinal ?? 0));
  }, [selectedObject, selectedConnection, projectedWorkspace.objects, workspace.history, t]);

  const handleJumpChapter = (entry: StructuredEvolutionRecord) => {
    const targetChapterId =
      entry.chapterId ??
      (entry.chapterOrdinal !== undefined
        ? novelChapters[entry.chapterOrdinal - 1]?.id
        : undefined);
    if (targetChapterId) selectChapter(targetChapterId);
    navigateFromAtlas(
      projectPath,
      {
        host: 'writing',
        ...(targetChapterId ? { chapterId: targetChapterId } : {}),
        ...(entry.chapterOrdinal !== undefined ? { chapterOrdinal: entry.chapterOrdinal } : {}),
        ...(selectedObject?.locationId ? { locationCardId: selectedObject.locationId } : {}),
        ...(selectedObject ? { objectId: selectedObject.objectId } : {}),
      },
      { sourceObjectId: selectedObject?.objectId },
    );
  };

  const handleRollbackEntry = async (entry: StructuredEvolutionRecord) => {
    if (busy || isLocked) return;
    setBusy(true);
    setFeedback(null);
    const abort = new AbortController();
    try {
      // If backed by a native history operation, call host.port.undo
      if (entry.operationId) {
        const delivery = await host.port.undo(
          entry.operationId,
          {
            operationId: crypto.randomUUID(),
            projectId: workspace.projectId,
            baseRevision: workspace.revision,
            actor: { id: 'author', kind: 'author' },
            intent: 'design_revision',
            preconditions: [],
          },
          abort.signal,
        );
        if (delivery.status === 'settled' && delivery.delivery.receipt.status === 'applied') {
          try {
            const fresh = await host.port.read(workspace.projectId, abort.signal);
            onWorkspaceUpdated?.(fresh);
          } catch {
            // Optional
          }
          setFeedback({ intent: 'success', text: t('atlasDetail.evolution.timelineRolledBack') });
          return;
        }
      }

      // Otherwise remove from evolutionLog and restore beforeSnapshot
      if (!selectedObject) return;
      const remaining = readEvolutionLog(selectedObject).filter((item) => item.id !== entry.id);
      const nextProps: Record<string, JsonValue> = { ...(selectedObject.properties ?? {}) };
      nextProps.evolutionLog = remaining as unknown as JsonValue;
      const snap = entry.beforeSnapshot;
      if (snap) {
        const restoreKey = (
          key: keyof NonNullable<StructuredEvolutionRecord['beforeSnapshot']>,
        ) => {
          if (key === 'title') return;
          if (snap[key] !== undefined) nextProps[key] = snap[key]!;
          else delete nextProps[key];
        };
        restoreKey('storyState');
        restoreKey('sealReason');
        restoreKey('controllingFactionId');
        restoreKey('controllingFactionName');
        restoreKey('controlStatus');
        restoreKey('territoryColor');
        restoreKey('fogVisibility');
        restoreKey('appearanceNote');
      }
      const updatedObject: SpatialObject = {
        ...selectedObject,
        title: snap?.title ?? selectedObject.title,
        properties: nextProps,
        authored: true,
      };
      await commitCommand(
        [{ op: 'put', collection: 'objects', id: selectedObject.objectId, value: updatedObject }],
        'author',
        t('atlasDetail.evolution.timelineRolledBack'),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.root} data-atlas-tab="evolution">
      {feedback && (
        <MessageBar intent={feedback.intent}>
          <MessageBarBody>{feedback.text}</MessageBarBody>
        </MessageBar>
      )}

      {/* AuthorLock guidance & one-click unlock */}
      {isLocked && (
        <MessageBar intent="warning" layout="multiline" data-author-lock-banner="true">
          <MessageBarBody>
            {t('atlasDetail.evolution.lockActiveNotice', { reason: lockReason })}
          </MessageBarBody>
          <MessageBarActions>
            <Button
              size="small"
              appearance="primary"
              disabled={busy}
              data-author-lock-unlock="true"
              onClick={() => void handleUnlock()}
            >
              {t('atlasDetail.evolution.unlockAction')}
            </Button>
          </MessageBarActions>
        </MessageBar>
      )}

      {/* Appearance, faction tint & base image alignment */}
      <section className={styles.card} aria-label={t('atlasDetail.evolution.appearanceTitle')}>
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="sparkle" />
            {t('atlasDetail.evolution.appearanceTitle')}
          </h3>
          {!isLocked && activeEntity && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="shield" />}
              disabled={busy}
              onClick={() => void handleLock()}
            >
              {t('atlasDetail.evolution.lockAction')}
            </Button>
          )}
        </div>
        {selectedObject && (
          <Field label={t('atlasDetail.evolution.factionColorLabel')}>
            <div className={styles.swatchRow}>
              <ToggleButton
                size="small"
                appearance={territoryColorSlot === '' ? 'primary' : 'subtle'}
                checked={territoryColorSlot === ''}
                disabled={busy || isLocked}
                onClick={() => void handleQuickFactionTint('')}
              >
                {t('atlasDetail.evolution.factionColorAuto')}
              </ToggleButton>
              {FACTION_COLOR_SLOTS.map((idx) => {
                const slotKey = `faction-${idx}`;
                return (
                  <ToggleButton
                    key={slotKey}
                    size="small"
                    appearance={territoryColorSlot === slotKey ? 'primary' : 'subtle'}
                    checked={territoryColorSlot === slotKey}
                    disabled={busy || isLocked}
                    aria-label={t('atlasDetail.evolution.factionColorSlot', { index: idx + 1 })}
                    onClick={() => void handleQuickFactionTint(slotKey)}
                  >
                    <span
                      className={styles.swatchDot}
                      style={{
                        backgroundColor: `var(--atlas-faction-${idx}-fill)`,
                        borderColor: `var(--atlas-faction-${idx}-stroke)`,
                      }}
                    />
                  </ToggleButton>
                );
              })}
            </div>
          </Field>
        )}
        {onEnterCornerAlign && (
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="image" />}
            data-enter-corner-align="true"
            onClick={onEnterCornerAlign}
          >
            {t('atlasDetail.evolution.cornerAlignAction')}
          </Button>
        )}
      </section>

      {/* Zero-JSON Story Evolution Wizard */}
      <section className={styles.card} aria-label={t('atlasDetail.evolution.wizardTitle')}>
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="history" />
            {t('atlasDetail.evolution.wizardTitle')}
          </h3>
        </div>
        <p className={styles.mutedText}>{t('atlasDetail.evolution.wizardIntro')}</p>

        {/* Step 1: 5 action capsules */}
        <Field label={t('atlasDetail.evolution.actionTypeLabel')}>
          <SegmentedControl
            variant="compact"
            className={styles.capsuleGroup}
            aria-label={t('atlasDetail.evolution.actionTypeLabel')}
            value={actionKind}
            onChange={setActionKind}
            options={EVOLUTION_ACTIONS.map((kind) => ({
              value: kind,
              label: t(`atlasDetail.evolution.actions.${kind}`),
              disabled: (activeCollection === 'connections' && kind !== 'seal') || busy,
              buttonProps: { 'data-evolution-action': kind },
            }))}
          />
        </Field>

        {/* Action-specific structured controls */}
        <ContentTransition transitionKey={actionKind}>
          {actionKind === 'damage' && (
            <Field label={t('atlasDetail.evolution.damageSeverityLabel')}>
              <div className={styles.capsuleGroup}>
                <ToggleButton
                  size="small"
                  appearance={damageMode === 'damaged' ? 'primary' : 'subtle'}
                  checked={damageMode === 'damaged'}
                  onClick={() => setDamageMode('damaged')}
                >
                  {t('atlasDetail.evolution.damageDamaged')}
                </ToggleButton>
                <ToggleButton
                  size="small"
                  appearance={damageMode === 'destroyed' ? 'primary' : 'subtle'}
                  checked={damageMode === 'destroyed'}
                  onClick={() => setDamageMode('destroyed')}
                >
                  {t('atlasDetail.evolution.damageDestroyed')}
                </ToggleButton>
              </div>
            </Field>
          )}

          {actionKind === 'territory' && (
            <>
              <Field label={t('atlasDetail.evolution.territoryFactionLabel')}>
                <Select
                  size="small"
                  value={factionCardId}
                  disabled={busy}
                  onChange={(_, data) => setFactionCardId(data.value)}
                >
                  <option value="">{t('atlasDetail.evolution.territoryFactionChoose')}</option>
                  {organizationCards.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))}
                </Select>
              </Field>
              {!factionCardId && (
                <Field label={t('atlasDetail.evolution.territoryFactionCustom')}>
                  <Input
                    size="small"
                    value={customFactionName}
                    disabled={busy}
                    onChange={(_, data) => setCustomFactionName(data.value)}
                  />
                </Field>
              )}
              <Field label={t('atlasDetail.evolution.territoryStatusLabel')}>
                <Select
                  size="small"
                  value={controlStatus}
                  disabled={busy}
                  onChange={(_, data) => setControlStatus(data.value as TerritoryControlStatus)}
                >
                  {CONTROL_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {t(`atlasDetail.drawer.statusLabels.${st}`)}
                    </option>
                  ))}
                </Select>
              </Field>
            </>
          )}

          {actionKind === 'reveal' && (
            <p className={styles.mutedText}>{t('atlasDetail.evolution.revealFacadeNote')}</p>
          )}

          {actionKind === 'rename' && (
            <>
              <Field label={t('atlasDetail.evolution.renameNextTitleLabel')}>
                <Input
                  size="small"
                  value={renameTitle}
                  disabled={busy}
                  placeholder={t('atlasDetail.evolution.renameNextTitlePlaceholder')}
                  onChange={(_, data) => setRenameTitle(data.value)}
                />
              </Field>
              <Field label={t('atlasDetail.evolution.renameLookNoteLabel')}>
                <Input
                  size="small"
                  value={appearanceNote}
                  disabled={busy}
                  placeholder={t('atlasDetail.evolution.renameLookNotePlaceholder')}
                  onChange={(_, data) => setAppearanceNote(data.value)}
                />
              </Field>
            </>
          )}
        </ContentTransition>

        {/* Step 2: Chapter & Story Time binding */}
        <Field label={t('atlasDetail.evolution.chapterBindingLabel')}>
          <Select
            size="small"
            value={selectedChapterKey}
            disabled={busy}
            onChange={(_, data) => {
              setSelectedChapterKey(data.value);
              const found = chapterOptions.find((opt) => opt.key === data.value);
              if (found) setManualChapterOrdinal(String(found.ordinal));
            }}
          >
            <option value="">{t('atlasDetail.evolution.chapterChoose')}</option>
            {chapterOptions.map((opt) => (
              <option key={opt.key} value={opt.key}>
                {opt.label}
              </option>
            ))}
          </Select>
        </Field>
        <div className="atlas-fields">
          <Field label={t('atlasDetail.evolution.chapterManualLabel')}>
            <Input
              size="small"
              type="number"
              min={1}
              value={manualChapterOrdinal}
              disabled={busy}
              onChange={(_, data) => setManualChapterOrdinal(data.value)}
            />
          </Field>
          <Field label={t('atlasDetail.evolution.storyTimeLabel')}>
            <Input
              size="small"
              value={storyTimeLabel}
              disabled={busy}
              placeholder={t('atlasDetail.evolution.storyTimePlaceholder')}
              onChange={(_, data) => setStoryTimeLabel(data.value)}
            />
          </Field>
        </div>

        {acceptedEvents.length > 0 && (
          <Field label={t('atlasDetail.evolution.acceptedEventLabel')}>
            <Select
              size="small"
              value={selectedEventIdx}
              disabled={busy}
              onChange={(_, data) => setSelectedEventIdx(data.value)}
            >
              <option value="">{t('atlasDetail.evolution.acceptedEventNone')}</option>
              {acceptedEvents.map((ev, idx) => (
                <option key={idx} value={String(idx)}>
                  {`${ev.selection.event.episodeId} · ${ev.selection.point}`}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {/* Step 3: Plain-language reason */}
        <Field label={t('atlasDetail.evolution.reasonLabel')}>
          <Textarea
            size="small"
            resize="vertical"
            value={reason}
            disabled={busy}
            placeholder={
              actionKind === 'seal'
                ? t('atlasDetail.evolution.sealTargetPlaceholder')
                : t('atlasDetail.evolution.reasonPlaceholder')
            }
            onChange={(_, data) => setReason(data.value)}
          />
        </Field>

        {isLocked && (
          <p className={styles.mutedText}>{t('atlasDetail.evolution.submitLockedHint')}</p>
        )}
        <div className="atlas-actions">
          <Button
            size="small"
            appearance="primary"
            disabled={busy || isLocked || !reason.trim()}
            data-evolution-submit="true"
            onClick={() => void handleSubmitEvolution()}
          >
            {busy ? t('atlasDetail.evolution.submitting') : t('atlasDetail.evolution.submitAction')}
          </Button>
        </div>
      </section>

      {/* Current as-of-T Evolution Timeline */}
      <section className={styles.card} aria-label={t('atlasDetail.evolution.timelineTitle')}>
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="history" />
            {t('atlasDetail.evolution.timelineTitle')}
          </h3>
        </div>
        {timelineEntries.length === 0 ? (
          <p className={styles.mutedText}>{t('atlasDetail.evolution.timelineEmpty')}</p>
        ) : (
          timelineEntries.map((entry) => {
            const isFuture =
              asOfChapterOrdinal !== undefined &&
              entry.chapterOrdinal !== undefined &&
              entry.chapterOrdinal > asOfChapterOrdinal;
            return (
              <div
                key={entry.id}
                className={
                  isFuture
                    ? `${styles.timelineItem} ${styles.timelineItemFuture}`
                    : styles.timelineItem
                }
                data-evolution-entry={entry.id}
              >
                <div className={styles.timelineTop}>
                  <span className={styles.timelineTitle}>
                    {entry.chapterLabel
                      ? `${entry.chapterLabel} · ${entry.summary}`
                      : entry.summary}
                  </span>
                  <Badge
                    appearance="outline"
                    size="small"
                    className={
                      entry.action === 'damage' || entry.action === 'seal'
                        ? styles.badgeDamage
                        : undefined
                    }
                  >
                    {isFuture
                      ? t('atlasDetail.evolution.timelineFutureBadge')
                      : t('atlasDetail.evolution.timelineActiveBadge')}
                  </Badge>
                </div>
                <p className={styles.mutedText}>{entry.reason}</p>
                {entry.storyTimeLabel && <p className={styles.mutedText}>{entry.storyTimeLabel}</p>}
                <div className="atlas-actions">
                  {(entry.chapterId || entry.chapterOrdinal !== undefined) && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="openInNew" />}
                      data-evolution-jump={entry.id}
                      onClick={() => handleJumpChapter(entry)}
                    >
                      {t('atlasDetail.evolution.timelineJumpChapter')}
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="undo" />}
                    disabled={busy || isLocked}
                    data-evolution-rollback={entry.id}
                    onClick={() => void handleRollbackEntry(entry)}
                  >
                    {t('atlasDetail.evolution.timelineRollback')}
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </section>

      {/* Collapsed-by-default read-only debug section */}
      <Collapsible
        className="atlas-collapsible"
        headerClassName="atlas-collapsible__header"
        bodyClassName="atlas-collapsible__body"
        header={t('atlasDetail.evolution.advancedDebugTitle')}
      >
        <p className={styles.mutedText}>
          {t('atlasDetail.evolution.revisionSummary', { revision: workspace.revision })}
        </p>
        {activeEntity && (
          <pre className={styles.debugPre}>{JSON.stringify(activeEntity, null, 2)}</pre>
        )}
      </Collapsible>
    </div>
  );
}
