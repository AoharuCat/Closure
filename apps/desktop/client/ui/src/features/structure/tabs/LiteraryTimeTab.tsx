import { useMemo, useState, type ReactElement } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  resolveSceneChapterIndices,
  type InfoReleaseMap,
  type LiteraryTimeSpec,
  type SceneGraph,
  type SceneNode,
} from '@closure/shared-contracts/renderer';
import { Badge, Button, FluentIcon, Select, Switch } from '../../../shared/components/fluent';
import { EmptyState } from '../../../shared/components/shells';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { useStructureStore } from '../../../shared/store/structureStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../tour/sandboxGuard';
import { CalendarRulesDialog } from '../CalendarRulesDialog';
import { StoryTimeCanvas } from '../StoryTimeCanvas';
import {
  LiteraryTimeNodeCard,
  type LiteraryTierKind,
  type NormalizedNodeTime,
} from './LiteraryTimeNodeCard';

export interface LiteraryTimeTabProps {
  onSelectScene: (sceneId: string) => void;
}

const computeOrderKey = (
  tier: LiteraryTierKind,
  dayOffset: number | null,
  fallback: number,
): number => {
  if (tier === 1 && dayOffset !== null && Number.isFinite(dayOffset)) {
    return Math.round(dayOffset * 100);
  }
  return Number.isFinite(fallback) ? fallback : 0;
};

const normalizeNodeTime = (
  node: SceneNode,
  readingOrder: number,
  episodes: readonly { id: string; index: number }[],
): NormalizedNodeTime => {
  const lt = node.literaryTime;
  const hasCalendarRef = Boolean(node.timePlanRef?.planId || lt?.timePlanRef?.planId);
  const rawLabel = (lt?.rawLabel ?? node.storyTimeLabel ?? '').trim();
  const inferredTier: LiteraryTierKind = hasCalendarRef
    ? 3
    : lt?.tier === 1 || lt?.tier === 2 || lt?.tier === 3
      ? lt.tier
      : typeof lt?.dayOffset === 'number' || typeof node.storyTime === 'number'
        ? 1
        : 2;
  const dayOffset =
    typeof lt?.dayOffset === 'number' && Number.isFinite(lt.dayOffset)
      ? lt.dayOffset
      : typeof node.storyTime === 'number' && Number.isFinite(node.storyTime)
        ? node.storyTime
        : null;
  return {
    node,
    tier: inferredTier,
    rawLabel,
    anchorEvent: lt?.anchorEvent ?? '',
    dayOffset,
    timeOfDay: lt?.timeOfDay ?? '',
    orderKey:
      typeof lt?.orderKey === 'number' && Number.isFinite(lt.orderKey)
        ? lt.orderKey
        : computeOrderKey(inferredTier, dayOffset, readingOrder * 10),
    lockedByAuthor: lt?.lockedByAuthor === true,
    hasCalendarRef,
    chapterIndices: resolveSceneChapterIndices(node, episodes),
    readingOrder,
    storyOrder: 0,
  };
};

export function LiteraryTimeTab({ onSelectScene }: LiteraryTimeTabProps): ReactElement {
  const {
    draftGraph,
    committedGraph,
    fallbackGraph,
    rawEpisodes,
    rawCards,
    rawInfoMap,
    locale,
    project,
    saveSceneGraph,
  } = useAppStore(
    useShallow((s) => ({
      draftGraph: s.sceneGraphDraft?.graph,
      committedGraph: s.sceneGraphCommitted?.graph,
      fallbackGraph: s.creativeFields.scene_graph,
      rawEpisodes: s.creativeFields.episode_outlines,
      rawCards: s.creativeFields.asset_cards,
      rawInfoMap: s.creativeFields.info_release_map,
      locale: s.resolvedLocale,
      project: s.currentProject,
      saveSceneGraph: s.saveSceneGraph,
    })),
  );
  const selectedNodeId = useStructureStore((s) => s.selectedNodeId);
  const pending = useAppStore((s) => s.sceneGraphWritePending);
  const { t, tOr } = useI18n(locale);
  const isSandbox = isSandboxShowcaseMeta(project);

  const [calendarOpen, setCalendarOpen] = useState(false);
  const [showCalendarCanvas, setShowCalendarCanvas] = useState(false);
  const [showBoundary, setShowBoundary] = useState(true);
  const [lineFilter, setLineFilter] = useState('');
  const [characterFilter, setCharacterFilter] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const graph = (draftGraph ?? committedGraph ?? fallbackGraph) as SceneGraph | undefined;
  const episodes = useMemo(() => {
    if (!Array.isArray(rawEpisodes)) return [];
    return rawEpisodes
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((ep, i) => ({
        id: typeof ep.id === 'string' ? ep.id : `ep-${i + 1}`,
        index: typeof ep.index === 'number' && Number.isInteger(ep.index) ? ep.index : i,
      }));
  }, [rawEpisodes]);

  const cardNameById = useMemo(() => {
    const map = new Map<string, string>();
    if (!Array.isArray(rawCards)) return map;
    for (const c of rawCards) {
      if (c && typeof c === 'object' && 'id' in c && typeof c.id === 'string') {
        map.set(c.id, 'name' in c && typeof c.name === 'string' ? c.name : c.id);
      }
    }
    return map;
  }, [rawCards]);

  const infoEntries = useMemo(() => {
    const r = rawInfoMap as Partial<InfoReleaseMap> | undefined;
    return Array.isArray(r?.entries) ? r.entries : [];
  }, [rawInfoMap]);

  const allItems = useMemo(() => {
    if (!graph) return [];
    const base = graph.nodes.map((node, i) => ({
      item: normalizeNodeTime(node, i + 1, episodes),
      origIdx: i,
    }));
    // Compute readingOrder by chapter placement order (unscheduled at end) rather than raw array index.
    const byRead = [...base].sort((a, b) => {
      const chA = a.item.chapterIndices[0] ?? Number.MAX_SAFE_INTEGER;
      const chB = b.item.chapterIndices[0] ?? Number.MAX_SAFE_INTEGER;
      if (chA !== chB) return chA - chB;
      return a.origIdx - b.origIdx;
    });
    const withRead = byRead.map((entry, idx) => ({ ...entry.item, readingOrder: idx + 1 }));
    const sorted = [...withRead].sort(
      (a, b) => a.orderKey - b.orderKey || a.readingOrder - b.readingOrder,
    );
    return sorted.map((it, idx) => ({ ...it, storyOrder: idx + 1 }));
  }, [graph, episodes]);

  const characterIds = useMemo(
    () => [...new Set(allItems.flatMap((it) => it.node.assetRefs ?? []))],
    [allItems],
  );

  const filtered = useMemo(
    () =>
      allItems.filter(
        (it) =>
          (!lineFilter || it.node.lineTags.includes(lineFilter)) &&
          (!characterFilter || (it.node.assetRefs ?? []).includes(characterFilter)),
      ),
    [allItems, lineFilter, characterFilter],
  );

  const groups = useMemo(() => {
    const tier1ByDay = new Map<number, NormalizedNodeTime[]>();
    const tier2: NormalizedNodeTime[] = [];
    const tier3: NormalizedNodeTime[] = [];
    for (const it of filtered) {
      if (it.tier === 3) tier3.push(it);
      else if (it.tier === 1 && it.dayOffset !== null) {
        const bucket = tier1ByDay.get(it.dayOffset) ?? [];
        bucket.push(it);
        tier1ByDay.set(it.dayOffset, bucket);
      } else tier2.push(it);
    }
    const out: Array<{
      key: string;
      title: string;
      tier: LiteraryTierKind;
      items: NormalizedNodeTime[];
    }> = [];
    for (const day of [...tier1ByDay.keys()].sort((a, b) => a - b)) {
      out.push({
        key: `t1-${day}`,
        title:
          day === 0
            ? tOr('structure.v3.dayAnchorZero', '基准日（第 0 日）')
            : day > 0
              ? tOr('structure.v3.dayAnchorPos', '基准后第 {day} 日', { day })
              : tOr('structure.v3.dayAnchorNeg', '基准前第 {day} 日', { day: Math.abs(day) }),
        tier: 1,
        items: tier1ByDay.get(day)!,
      });
    }
    if (tier3.length > 0) {
      out.push({
        key: 'tier-3',
        title: tOr('structure.v3.tier3GroupTitle', '严格历法已绑定场景'),
        tier: 3,
        items: tier3,
      });
    }
    if (tier2.length > 0) {
      out.push({
        key: 'tier-2',
        title: tOr('structure.v3.tier2GroupTitle', '自由文学时序标签'),
        tier: 2,
        items: tier2,
      });
    }
    return out;
  }, [filtered, tOr]);

  const commitNodeTime = async (item: NormalizedNodeTime, patch: Partial<LiteraryTimeSpec>) => {
    if (isSandbox) {
      notifySandboxReadonly(locale);
      return;
    }
    if (!graph) return;
    const prev = item.node.literaryTime;
    const nextTier: LiteraryTierKind = patch.tier ?? (item.hasCalendarRef ? 3 : item.tier);
    const nextDayOffset =
      patch.dayOffset !== undefined ? patch.dayOffset : (item.dayOffset ?? undefined);
    const nextRawLabel = patch.rawLabel !== undefined ? patch.rawLabel : item.rawLabel;
    const nextSpec: LiteraryTimeSpec = {
      ...(prev ?? {}),
      tier: nextTier,
      rawLabel: nextRawLabel,
      orderKey: computeOrderKey(nextTier, nextDayOffset ?? null, item.orderKey),
      lockedByAuthor:
        patch.lockedByAuthor !== undefined ? patch.lockedByAuthor : item.lockedByAuthor,
    };
    if (patch.anchorEvent !== undefined) {
      if (patch.anchorEvent.trim()) nextSpec.anchorEvent = patch.anchorEvent.trim();
      else delete nextSpec.anchorEvent;
    }
    if (patch.timeOfDay !== undefined) {
      if (patch.timeOfDay.trim()) nextSpec.timeOfDay = patch.timeOfDay.trim();
      else delete nextSpec.timeOfDay;
    }
    if (nextTier === 1 && typeof nextDayOffset === 'number') {
      nextSpec.dayOffset = nextDayOffset;
    } else if (nextTier !== 1) {
      delete nextSpec.dayOffset;
      if (patch.tier !== undefined && patch.anchorEvent === undefined) {
        delete nextSpec.anchorEvent;
      }
    }
    delete nextSpec.timePlanRef;
    const nextGraph: SceneGraph = {
      ...graph,
      nodes: graph.nodes.map((n) => {
        if (n.id !== item.node.id) return n;
        const nextNode: SceneNode = { ...n, literaryTime: nextSpec };
        if (nextRawLabel) nextNode.storyTimeLabel = nextRawLabel;
        else if (patch.rawLabel !== undefined) delete nextNode.storyTimeLabel;
        return nextNode;
      }),
    };
    const ok = await saveSceneGraph(nextGraph);
    setSaveNotice(
      ok
        ? tOr('structure.v3.timeSaved', '已保存时序变更')
        : tOr('structure.v3.timeSaveFailed', '保存失败，请先刷新场景图'),
    );
  };

  const renderTierBadge = (tier: LiteraryTierKind) => {
    if (tier === 3) {
      return (
        <Badge size="small" appearance="filled" color="informative">
          {tOr('structure.v3.tier3Badge', '严格历法')}
        </Badge>
      );
    }
    if (tier === 1) {
      return (
        <Badge size="small" appearance="outline">
          {tOr('structure.v3.tier1Badge', '相对锚点')}
        </Badge>
      );
    }
    return (
      <Badge size="small" appearance="tint">
        {tOr('structure.v3.tier2Badge', '自由标签')}
      </Badge>
    );
  };

  if (!graph) {
    return (
      <div className="lit-time-root">
        <div className="lit-time-body">
          <EmptyState
            icon={<FluentIcon name="history" width={24} height={24} />}
            title={tOr('structure.v3.timeEmptyTitle', '尚未读取场景图')}
            description={t('structure.time.qualifiedRead')}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="lit-time-root" data-testid="literary-time-tab">
      <div className="lit-time-subbar">
        <div className="lit-time-subbar__left">
          <Select
            size="small"
            aria-label={t('structure.time.filterLine')}
            value={lineFilter}
            onChange={(e) => setLineFilter(e.target.value)}
          >
            <option value="">{t('structure.time.allLines')}</option>
            {graph.lines.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </Select>
          <Select
            size="small"
            aria-label={tOr('structure.v3.filterCharacterBoundary', '按角色认知边界筛选')}
            value={characterFilter}
            onChange={(e) => setCharacterFilter(e.target.value)}
          >
            <option value="">{tOr('structure.v3.allCharacters', '全部角色/要素')}</option>
            {characterIds.map((id) => (
              <option key={id} value={id}>
                {cardNameById.get(id) ?? id}
              </option>
            ))}
          </Select>
          <Switch
            checked={showBoundary}
            onChange={(_, d) => setShowBoundary(d.checked)}
            label={tOr('structure.v3.toggleBoundary', '认知边界')}
          />
          <Switch
            checked={showCalendarCanvas}
            onChange={(_, d) => setShowCalendarCanvas(d.checked)}
            label={tOr('structure.v3.toggleCalendarAxis', '历法时间轴')}
          />
        </div>
        <div className="lit-time-subbar__right">
          {saveNotice && <span className="infogap-row-text">{saveNotice}</span>}
          <Button
            size="small"
            appearance="outline"
            data-testid="open-calendar-rules-btn"
            icon={<FluentIcon name="settings" width={14} height={14} />}
            onClick={() => setCalendarOpen(true)}
          >
            {tOr('structure.v3.calendarRulesBtn', '历法规则')}
          </Button>
        </div>
      </div>

      <div className="lit-time-body">
        <div className="flow-wb-banner">
          <div className="flow-wb-banner__left">
            <FluentIcon name="history" width={14} height={14} />
            <span className="flow-wb-tabular">
              {tOr('structure.v3.timeSummary', '共 {count} 场 · 已按三阶文学时序归位 {groups} 组', {
                count: filtered.length,
                groups: groups.length,
              })}
            </span>
          </div>
          <span className="infogap-row-text">
            {tOr(
              'structure.v3.timeLockHint',
              '开启「作者锁定」后，AI 写章与整理不会改动本场时间描述。',
            )}
          </span>
        </div>

        {showCalendarCanvas && <StoryTimeCanvas />}

        {groups.length === 0 ? (
          <EmptyState
            icon={<FluentIcon name="history" width={24} height={24} />}
            title={t('structure.time.noMatches')}
          />
        ) : (
          <div className="lit-time-groups">
            {groups.map((grp) => {
              const sceneIds = new Set(grp.items.map((it) => it.node.id));
              const boundaryEntries = infoEntries.filter((e) => sceneIds.has(e.sceneRef));
              const reveals = [...new Set(boundaryEntries.flatMap((e) => e.reveal ?? []))];
              const hides = [...new Set(boundaryEntries.flatMap((e) => e.withhold ?? []))];

              return (
                <section key={grp.key} className="lit-time-group" data-time-group={grp.key}>
                  <div className="lit-time-group__hdr">
                    <span className="lit-time-group__pill">
                      <FluentIcon name="history" width={12} height={12} />
                      <span>{grp.title}</span>
                    </span>
                    {renderTierBadge(grp.tier)}
                    <span className="infogap-row-text flow-wb-tabular">
                      {tOr('structure.v3.sceneCount', '{count} 场', { count: grp.items.length })}
                    </span>
                    <span className="lit-time-group__rule" />
                  </div>

                  {showBoundary && (reveals.length > 0 || hides.length > 0) && (
                    <div className="lit-time-boundary-strip">
                      {reveals.length > 0 && (
                        <span>
                          <strong>{tOr('structure.v3.boundaryRevealed', '本段已公开：')}</strong>
                          {reveals.join(' · ')}
                        </span>
                      )}
                      {hides.length > 0 && (
                        <span>
                          <strong>{tOr('structure.v3.boundaryHidden', '本段仍保密：')}</strong>
                          {hides.join(' · ')}
                        </span>
                      )}
                    </div>
                  )}

                  <div className="lit-time-list">
                    {grp.items.map((it) => (
                      <LiteraryTimeNodeCard
                        key={it.node.id}
                        item={it}
                        isSelected={selectedNodeId === it.node.id}
                        isEditing={editingId === it.node.id}
                        pending={pending}
                        tOr={tOr}
                        onSelectScene={onSelectScene}
                        onToggleEdit={() =>
                          setEditingId(editingId === it.node.id ? null : it.node.id)
                        }
                        onCommit={commitNodeTime}
                      />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>

      <CalendarRulesDialog open={calendarOpen} onOpenChange={setCalendarOpen} />
    </div>
  );
}
