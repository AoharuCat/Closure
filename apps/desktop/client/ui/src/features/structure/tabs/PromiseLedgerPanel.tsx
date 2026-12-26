import { useMemo, useState } from 'react';
import {
  resolveSceneChapterIndices,
  resolveSceneEpisodeIds,
  type EpisodeOutline,
  type PromiseEntry,
  type PromiseMilestone,
  type PromiseMilestoneBeat,
  type PromiseMilestoneTrack,
  type SceneGraph,
} from '@closure/shared-contracts/renderer';
import { Button, FluentIcon, Input, Select } from '../../../shared/components/fluent';
import { PanelShell } from '../../../shared/components/panel';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { randomUUID } from '../../../shared/util/id';
import { notifySandboxReadonly } from '../../tour/sandboxGuard';
import { PromiseGanttBoard, PromiseLedgerTable } from './PromiseGanttBoard';
import {
  PromiseCreateCard,
  PromiseDetailCard,
  type PromiseCreateDraft,
} from './PromiseLedgerEditor';
import {
  CAT_KEYS,
  CAT_META,
  computePromiseStatus,
  formatPromiseCustomTag,
  mergePromiseMilestones,
  normalizePromiseCat,
  readPromiseRegistry,
  resolvePromiseLocks,
  resolvePromiseScope,
  resolvePromiseVolume,
  type LedgerFormat,
  type ParsedPromiseRow,
  type StatusFilter,
} from './promiseLedgerModel';

export interface PromiseLedgerPanelProps {
  allowAdult: boolean;
  resolvedLocale: string;
  onSelectScene: (sceneId: string) => void;
}

export function PromiseLedgerPanel({
  allowAdult,
  resolvedLocale,
  onSelectScene,
}: PromiseLedgerPanelProps) {
  const { tOr } = useI18n(resolvedLocale);
  const rawReg = useAppStore((s) => s.creativeFields.promise_registry);
  const rawEps = useAppStore((s) => s.creativeFields.episode_outlines);
  const rawSg = useAppStore((s) => s.creativeFields.scene_graph);
  const isSandbox = useAppStore((s) => Boolean(s.currentProject?.isSandboxShowcase));
  const chaptersLen = useAppStore((s) => s.novelChapters.length);
  const updateField = useAppStore((s) => s.updateField);

  const [format, setFormat] = useState<LedgerFormat>('table');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [catFilter, setCatFilter] = useState('all');
  const [volFilter, setVolFilter] = useState('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const reg = useMemo(() => readPromiseRegistry(rawReg), [rawReg]);
  const eps = useMemo<EpisodeOutline[]>(() => (Array.isArray(rawEps) ? rawEps : []), [rawEps]);
  const scenes = useMemo(() => {
    const sg = rawSg as SceneGraph | undefined;
    return Array.isArray(sg?.nodes) ? sg.nodes : [];
  }, [rawSg]);

  const { epIdx, scCh, firstSc, volIds } = useMemo(() => {
    const eMap = new Map<string, number>();
    const sMap = new Map<string, number>();
    const fMap = new Map<string, string>();
    const vSet = new Set<string>();
    for (const ep of eps) {
      if (ep?.id) eMap.set(ep.id, ep.index);
      if (ep?.phase_ref) vSet.add(ep.phase_ref);
    }
    for (const n of scenes) {
      if (!n?.id) continue;
      const chs = resolveSceneChapterIndices(n, eps);
      if (chs.length > 0) sMap.set(n.id, chs[0]);
      for (const id of resolveSceneEpisodeIds(n, eps)) {
        if (!fMap.has(id)) fMap.set(id, n.id);
      }
    }
    for (const p of reg.promises) {
      if (!allowAdult && resolvePromiseScope(p) === 'adult_only') continue;
      const v = resolvePromiseVolume(p);
      if (v) vSet.add(v);
    }
    return { epIdx: eMap, scCh: sMap, firstSc: fMap, volIds: [...vSet] };
  }, [eps, scenes, reg.promises, allowAdult]);

  const curCh = Math.max(chaptersLen - 1, 0);

  const rows = useMemo<ParsedPromiseRow[]>(() => {
    return reg.promises
      .filter((p) => allowAdult || resolvePromiseScope(p) !== 'adult_only')
      .map((entry) => {
        const milestones = mergePromiseMilestones(reg, entry, epIdx, scCh);
        const { cat, tag } = normalizePromiseCat(entry.category, entry.customTag);
        return {
          entry,
          milestones,
          category: cat,
          customTag: tag,
          locked: resolvePromiseLocks(entry),
          volumeId: resolvePromiseVolume(entry),
          scope: resolvePromiseScope(entry),
          statusInfo: computePromiseStatus(entry, milestones, curCh),
        };
      });
  }, [reg, allowAdult, epIdx, scCh, curCh]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter !== 'all' && r.statusInfo.kind !== statusFilter) return false;
      if (catFilter !== 'all' && r.category !== catFilter) return false;
      if (volFilter !== 'all' && r.volumeId !== volFilter) return false;
      if (!q) return true;
      const displayTag = formatPromiseCustomTag(r.customTag, r.category, tOr) ?? '';
      const hay = `${r.entry.title} ${r.entry.summary} ${displayTag} ${CAT_META[r.category].label}`;
      return hay.toLowerCase().includes(q);
    });
  }, [rows, search, statusFilter, catFilter, volFilter, tOr]);

  const stats = useMemo(
    () =>
      rows.reduce((acc, r) => ({ ...acc, [r.statusInfo.kind]: acc[r.statusInfo.kind] + 1 }), {
        resolved: 0,
        active: 0,
        overdue: 0,
        unscheduled: 0,
      }),
    [rows],
  );

  const save = (promises: PromiseEntry[]) => {
    if (isSandbox) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    updateField('promise_registry', {
      ...reg,
      promises,
      version: reg.version + 1,
      updatedBy: 'user',
    });
  };
  const patch = (id: string, p: Partial<PromiseEntry>) =>
    save(
      reg.promises.map((x) =>
        x.id === id ? { ...x, ...p, updated_at: new Date().toISOString() } : x,
      ),
    );
  const toggleLock = (e: PromiseEntry, f: string) => {
    const cur = resolvePromiseLocks(e);
    patch(e.id, { lockedFields: cur.includes(f) ? cur.filter((x) => x !== f) : [...cur, f] });
  };
  const handleCreate = (draft: PromiseCreateDraft) => {
    const title = draft.title.trim();
    if (!title) return;
    const cad = Number.parseInt(draft.cadence, 10);
    const now = new Date().toISOString();
    const entry: PromiseEntry = {
      id: `promise-${randomUUID()}`,
      title,
      summary: draft.summary.trim() || title,
      status: 'open',
      statusOrigin: 'author',
      paused: false,
      importance: 0.6,
      category: draft.cat,
      tags: [],
      source_type: 'manual',
      related_asset_ids: [],
      related_promise_ids: [],
      autoFulfill: true,
      sourceRefs: [],
      milestones: [],
      ...(draft.tag.trim() ? { customTag: draft.tag.trim() } : {}),
      ...(draft.vol.trim() ? { volumeId: draft.vol.trim() } : {}),
      ...(Number.isFinite(cad) && cad > 0 ? { cadenceChapters: cad } : {}),
      ...(allowAdult ? { ratingScope: draft.scope } : {}),
      created_at: now,
      updated_at: now,
    };
    save([...reg.promises, entry]);
    setCreating(false);
    setSelectedId(entry.id);
  };
  const addMs = (
    e: PromiseEntry,
    form: {
      track: PromiseMilestoneTrack;
      beat: PromiseMilestoneBeat;
      epId: string;
      summary: string;
    },
  ) => {
    const ep = eps.find((x) => x.id === form.epId);
    const scId = form.epId ? firstSc.get(form.epId) : undefined;
    const ms: PromiseMilestone = {
      id: `ms-${randomUUID()}`,
      track: form.track,
      beat: form.beat,
      ...(form.epId ? { episodeId: form.epId } : {}),
      ...(scId ? { sceneId: scId } : {}),
      chapterIndex: ep ? ep.index : curCh,
      ...(form.summary.trim() ? { summary: form.summary.trim() } : {}),
      recordedAt: new Date().toISOString(),
    };
    patch(e.id, { milestones: [...(e.milestones ?? []), ms] });
  };
  const verifyMs = (e: PromiseEntry, t: PromiseMilestone) => {
    const base = e.milestones ?? [];
    const next = base.some((m) => m.id === t.id)
      ? base.map((m) => (m.id === t.id ? { ...m, track: 'manuscript_verified' as const } : m))
      : [
          ...base,
          {
            ...t,
            id: `ms-${randomUUID()}`,
            track: 'manuscript_verified' as const,
            recordedAt: new Date().toISOString(),
          },
        ];
    patch(e.id, { milestones: next });
  };
  const jump = (m: PromiseMilestone) => {
    const sc = m.sceneId ?? (m.episodeId ? firstSc.get(m.episodeId) : undefined);
    if (sc) onSelectScene(sc);
  };

  const sel = rows.find((r) => r.entry.id === selectedId) ?? null;
  const catLabel = (k: keyof typeof CAT_META) =>
    tOr(`structure.v3.promise.cat.${k}`, CAT_META[k].label);

  return (
    <PanelShell
      surface="layer"
      fill={false}
      className="pa-panel-stack"
      data-testid="promise-ledger-panel"
    >
      <div className="pa-toolbar">
        <div className="pa-toolbar-group">
          <SegmentedControl<LedgerFormat>
            size="sm"
            variant="pill"
            value={format}
            onChange={setFormat}
            aria-label={tOr('structure.v3.promise.viewModeAria', '伏笔展示模式')}
            options={[
              {
                value: 'table',
                label: tOr('structure.v3.promise.viewList', '列表'),
                icon: <FluentIcon name="table" />,
                testId: 'pa-ledger-mode-table',
              },
              {
                value: 'gantt',
                label: tOr('structure.v3.promise.viewGantt', '甘特图'),
                icon: <FluentIcon name="dataUsage" />,
                testId: 'pa-ledger-mode-gantt',
              },
            ]}
          />
          <Input
            className="pa-search-input"
            size="small"
            value={search}
            onChange={(_, d) => setSearch(d.value)}
            placeholder={tOr('structure.v3.promise.searchPlaceholder', '筛选伏笔标题/标签…')}
            contentBefore={<FluentIcon name="search" />}
            aria-label={tOr('structure.v3.promise.searchAria', '筛选伏笔')}
          />
          <Select
            className="pa-filter-select"
            size="small"
            value={catFilter}
            onChange={(_, d) => setCatFilter(d.value)}
            aria-label={tOr('structure.v3.promise.categoryFilterAria', '按分类筛选')}
          >
            <option value="all">{tOr('structure.v3.promise.allCategories', '全部分类')}</option>
            {CAT_KEYS.map((k) => (
              <option key={k} value={k}>
                {catLabel(k)}
              </option>
            ))}
          </Select>
          {volIds.length > 0 && (
            <Select
              className="pa-filter-select"
              size="small"
              value={volFilter}
              onChange={(_, d) => setVolFilter(d.value)}
              aria-label={tOr('structure.v3.promise.volumeFilterAria', '按卷筛选')}
            >
              <option value="all">{tOr('structure.v3.promise.allVolumes', '全部卷')}</option>
              {volIds.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </Select>
          )}
        </div>
        <Button
          appearance="outline"
          size="small"
          icon={<FluentIcon name="add" />}
          onClick={() => setCreating((v) => !v)}
        >
          {tOr('structure.v3.promise.newPromise', '新建伏笔')}
        </Button>
      </div>

      <div className="pa-calm-banner">
        <div className="pa-calm-left">
          <span className="pa-tabular">
            {tOr('structure.v3.promise.totalCount', '共 {count} 条伏笔', { count: rows.length })}
          </span>
          <div className="pa-stat-chips">
            {(['all', 'resolved', 'active', 'overdue', 'unscheduled'] as const).map((st) => {
              if (st === 'overdue' && stats.overdue === 0) return null;
              const lbl =
                st === 'all'
                  ? tOr('structure.v3.promise.statusAll', '全部')
                  : st === 'resolved'
                    ? tOr('structure.v3.promise.statusResolved', '已兑现 {count}', {
                        count: stats.resolved,
                      })
                    : st === 'active'
                      ? tOr('structure.v3.promise.statusActive', '推进中 {count}', {
                          count: stats.active,
                        })
                      : st === 'overdue'
                        ? tOr('structure.v3.promise.statusOverdue', '逾期 {count}', {
                            count: stats.overdue,
                          })
                        : tOr('structure.v3.promise.statusUnscheduled', '待安排 {count}', {
                            count: stats.unscheduled,
                          });
              return (
                <Button
                  key={st}
                  size="small"
                  appearance="outline"
                  aria-pressed={statusFilter === st}
                  className={`pa-stat-chip${statusFilter === st ? ' pa-stat-chip--active' : st === 'overdue' ? ' pa-stat-chip--alert' : ''}`}
                  onClick={() => setStatusFilter(statusFilter === st && st !== 'all' ? 'all' : st)}
                >
                  {lbl}
                </Button>
              );
            })}
          </div>
        </div>
        <div className="pa-track-legend">
          <span className="pa-legend-item">
            <span className="pa-legend-swatch pa-legend-swatch--planned" />
            {tOr('structure.v3.promise.trackPlanned', '计划')}
          </span>
          <span className="pa-legend-item">
            <span className="pa-legend-swatch pa-legend-swatch--claimed" />
            {tOr('structure.v3.promise.trackClaimed', '正文提及')}
          </span>
          <span className="pa-legend-item">
            <span className="pa-legend-swatch pa-legend-swatch--verified" />
            {tOr('structure.v3.promise.trackVerified', '已验兑现')}
          </span>
        </div>
      </div>

      {creating && (
        <PromiseCreateCard
          allowAdult={allowAdult}
          resolvedLocale={resolvedLocale}
          onCreate={handleCreate}
          onClose={() => setCreating(false)}
        />
      )}

      {format === 'table' ? (
        <PromiseLedgerTable
          rows={filtered}
          selectedId={selectedId}
          allowAdult={allowAdult}
          resolvedLocale={resolvedLocale}
          onSelect={setSelectedId}
          onJump={jump}
        />
      ) : (
        <PromiseGanttBoard
          rows={filtered}
          allRows={rows}
          currentChapter={curCh}
          resolvedLocale={resolvedLocale}
          onJump={jump}
        />
      )}

      {sel && (
        <PromiseDetailCard
          row={sel}
          allowAdult={allowAdult}
          resolvedLocale={resolvedLocale}
          episodes={eps}
          firstSceneByEp={firstSc}
          onClose={() => setSelectedId(null)}
          onPatch={patch}
          onToggleLock={toggleLock}
          onAddMilestone={addMs}
          onVerifyMilestone={verifyMs}
          onJump={jump}
        />
      )}

      <div className="pa-footer-note">
        <span>{tOr('structure.v3.promise.footerVersion', '统一伏笔账本')}</span>
        <span>
          {tOr(
            'structure.v3.promise.footerHint',
            '计划、正文提及与实证核验三轨分立，点击章节节点可定位对应场次',
          )}
        </span>
      </div>
    </PanelShell>
  );
}
