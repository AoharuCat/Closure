import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  InfoReleaseEntry,
  InfoReleaseMap,
  ManipulationMode,
  SceneGraph,
} from '@closure/shared-contracts/renderer';
import { Button, FluentIcon, Select, Switch } from '../../../shared/components/fluent';
import { PanelShell } from '../../../shared/components/panel';
import { EmptyState } from '../../../shared/components/shells';
import { fetchWorldOverview, fetchWorldSubjectDetail } from '../../../shared/api/worldState';
import { getDesktopNamespace } from '../../../shared/api/callDesktop';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../tour/sandboxGuard';
import {
  INFO_MODES,
  InfoReleaseEntryCard,
  sanitizeAnchorRef,
  type AnchorOption,
} from './InfoReleaseEntryCard';

export interface InfoReleaseMatrixPanelProps {
  onSelectScene: (sceneId: string) => void;
}

const INFO_MODE_FALLBACKS: Readonly<Record<ManipulationMode, string>> = {
  protagonist_advantage: '爽感预期',
  reveal_first: '信息前置',
  sustain_unknown: '悬疑未知',
  method_foreseen: '方法预期',
  omniscient_coincidence: '全知巧合',
  subjective_mislead: '主观误导',
};

const asInfoMap = (raw: unknown): InfoReleaseMap => {
  if (raw && typeof raw === 'object' && Array.isArray((raw as InfoReleaseMap).entries)) {
    const r = raw as Partial<InfoReleaseMap>;
    return {
      entries: [...(r.entries ?? [])],
      version: typeof r.version === 'number' ? r.version : 0,
      updatedBy:
        r.updatedBy === 'user' || r.updatedBy === 'agent' || r.updatedBy === 'sync'
          ? r.updatedBy
          : 'user',
    };
  }
  return { entries: [], version: 0, updatedBy: 'user' };
};

interface CognitiveEvidenceItem {
  id: string;
  subjectName: string;
  storyTime: number;
  summary: string;
  path: string;
}

export function InfoReleaseMatrixPanel({
  onSelectScene,
}: InfoReleaseMatrixPanelProps): ReactElement {
  const { rawMap, rawEpisodes, rawSceneGraph, locale, project, updateField, saveSceneGraph } =
    useAppStore(
      useShallow((s) => ({
        rawMap: s.creativeFields.info_release_map,
        rawEpisodes: s.creativeFields.episode_outlines,
        rawSceneGraph: s.creativeFields.scene_graph,
        locale: s.resolvedLocale,
        project: s.currentProject,
        updateField: s.updateField,
        saveSceneGraph: s.saveSceneGraph,
      })),
    );
  const { tOr } = useI18n(locale);
  const isSandbox = isSandboxShowcaseMeta(project);

  const [modeFilter, setModeFilter] = useState<'all' | ManipulationMode>('all');
  const [showAuditRail, setShowAuditRail] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [cognitiveItems, setCognitiveItems] = useState<CognitiveEvidenceItem[]>([]);
  const [cognitiveLoading, setCognitiveLoading] = useState(false);
  const seqRef = useRef(0);

  const infoMap = useMemo(() => asInfoMap(rawMap), [rawMap]);
  const sceneGraph = useMemo(
    () =>
      rawSceneGraph && typeof rawSceneGraph === 'object'
        ? (rawSceneGraph as SceneGraph)
        : undefined,
    [rawSceneGraph],
  );
  const episodes = useMemo(() => {
    if (!Array.isArray(rawEpisodes)) return [];
    return rawEpisodes
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((ep, i) => ({
        id: typeof ep.id === 'string' && ep.id.trim() ? ep.id : `ep-${i + 1}`,
        index: typeof ep.index === 'number' && Number.isInteger(ep.index) ? ep.index : i,
        title: typeof ep.title === 'string' ? ep.title : '',
      }))
      .sort((a, b) => a.index - b.index);
  }, [rawEpisodes]);

  const anchorOptions = useMemo(() => {
    const scenes: AnchorOption[] = (sceneGraph?.nodes ?? []).map((n) => ({
      value: n.id,
      label: tOr('structure.v3.anchorSceneOption', '场景：{title}', { title: n.title ?? n.id }),
      episodeId: n.episodeId,
    }));
    const chapters: AnchorOption[] = episodes.map((ep) => ({
      value: `chapter-plan:${ep.id}`,
      label: tOr('structure.v3.anchorChapterOption', '第 {num} 章计划：{title}', {
        num: ep.index + 1,
        title: ep.title || ep.id,
      }),
      episodeId: ep.id,
    }));
    return { scenes, chapters, all: [...scenes, ...chapters] };
  }, [sceneGraph, episodes, tOr]);

  const sceneById = useMemo(
    () => new Map((sceneGraph?.nodes ?? []).map((n) => [n.id, n])),
    [sceneGraph],
  );
  const sceneEpisodeById = useMemo(
    () => new Map((sceneGraph?.nodes ?? []).map((n) => [n.id, n.episodeId])),
    [sceneGraph],
  );

  // Read-only five-axis `cognitive` track contrast loader (dual-track isolated).
  useEffect(() => {
    const projectId = project?.projectId;
    if (!showAuditRail || !projectId || !getDesktopNamespace('world')?.worldOverview) {
      setCognitiveItems([]);
      return;
    }
    const seq = ++seqRef.current;
    setCognitiveLoading(true);
    void (async () => {
      try {
        const overview = await fetchWorldOverview(projectId);
        if (seq !== seqRef.current) return;
        const cogSubjects = overview.subjects
          .filter((s) => s.axes.includes('cognitive'))
          .slice(0, 6);
        const collected: CognitiveEvidenceItem[] = [];
        for (const subj of cogSubjects) {
          const detail = await fetchWorldSubjectDetail(projectId, subj.id);
          if (seq !== seqRef.current) return;
          for (const patch of detail.patches) {
            if (patch.axis !== 'cognitive') continue;
            collected.push({
              id: patch.id,
              subjectName: subj.name ?? subj.id,
              storyTime: patch.storyTime,
              path: patch.path,
              summary:
                patch.summary ||
                (typeof patch.value === 'string' ? patch.value : JSON.stringify(patch.value ?? '')),
            });
          }
        }
        collected.sort((a, b) => b.storyTime - a.storyTime);
        setCognitiveItems(collected.slice(0, 18));
      } catch {
        if (seq === seqRef.current) setCognitiveItems([]);
      } finally {
        if (seq === seqRef.current) setCognitiveLoading(false);
      }
    })();
  }, [project?.projectId, showAuditRail]);

  const guardWrite = (): boolean => {
    if (!isSandbox) return true;
    notifySandboxReadonly(locale);
    return false;
  };

  const commitEntry = (nextEntry: InfoReleaseEntry) => {
    if (!guardWrite()) return;
    const safeEntry: InfoReleaseEntry = {
      ...nextEntry,
      sceneRef: sanitizeAnchorRef(nextEntry.sceneRef),
    };
    const idx = infoMap.entries.findIndex((e) => e.id === safeEntry.id);
    const entries = [...infoMap.entries];
    if (idx >= 0) entries[idx] = safeEntry;
    else entries.push(safeEntry);
    updateField('info_release_map', { ...infoMap, entries, updatedBy: 'user' });

    if (sceneGraph && sceneById.has(safeEntry.sceneRef)) {
      const nextNodes = sceneGraph.nodes.map((node) => {
        if (node.id !== safeEntry.sceneRef) return node;
        return {
          ...node,
          craftBlueprint: {
            ...(node.craftBlueprint ?? {}),
            infoGapHook: {
              ...(safeEntry.reveal?.length ? { readerKnows: safeEntry.reveal.join('；') } : {}),
              ...(safeEntry.withhold?.length
                ? { characterBlinds: safeEntry.withhold.join('；') }
                : {}),
              ...(safeEntry.dramaticIrony?.length
                ? { dramaticIrony: safeEntry.dramaticIrony.join('；') }
                : {}),
            },
          },
        };
      });
      void saveSceneGraph({ ...sceneGraph, nodes: nextNodes });
    }
  };

  const removeEntry = (entryId: string) => {
    if (!guardWrite()) return;
    updateField('info_release_map', {
      ...infoMap,
      entries: infoMap.entries.filter((e) => e.id !== entryId),
      updatedBy: 'user',
    });
    if (editingId === entryId) setEditingId(null);
  };

  const handleAddEntry = () => {
    if (!guardWrite()) return;
    const defaultAnchor =
      anchorOptions.scenes[0]?.value ?? anchorOptions.chapters[0]?.value ?? 'chapter-plan:ep-1';
    const nextId = `info-${Date.now().toString(36)}`;
    commitEntry({
      id: nextId,
      sceneRef: defaultAnchor,
      ...(defaultAnchor.startsWith('chapter-plan:')
        ? { episodeId: defaultAnchor.slice('chapter-plan:'.length) }
        : {}),
      directive: { mode: 'protagonist_advantage', actions: ['dramatic_irony'] },
    });
    setEditingId(nextId);
  };

  const modeLabel = (m: ManipulationMode) =>
    tOr(`outlinePage.v3.infoGap.${m}`, INFO_MODE_FALLBACKS[m]);

  const visibleEntries = useMemo(
    () =>
      infoMap.entries.filter((e) =>
        modeFilter === 'all' ? true : e.directive?.mode === modeFilter,
      ),
    [infoMap.entries, modeFilter],
  );

  return (
    <PanelShell
      surface="layer"
      className="infogap-panel-shell"
      aria-label={tOr('structure.v3.subTabInfoGap', '信息差矩阵')}
    >
      <div className="flow-wb-body" data-testid="info-release-matrix-panel">
        <div className="flow-wb-banner">
          <div className="flow-wb-banner__left">
            <FluentIcon name="eye" width={14} height={14} />
            <span className="flow-wb-tabular">
              {tOr('structure.v3.infoGapSummary', '共 {count} 条信息差计划', {
                count: infoMap.entries.length,
              })}
            </span>
            <Select
              size="small"
              aria-label={tOr('structure.v3.filterInfoMode', '按信息差模式筛选')}
              value={modeFilter}
              onChange={(e) => setModeFilter(e.target.value as 'all' | ManipulationMode)}
            >
              <option value="all">{tOr('structure.v3.allModes', '全部模式')}</option>
              {INFO_MODES.map((m) => (
                <option key={m} value={m}>
                  {modeLabel(m)}
                </option>
              ))}
            </Select>
          </div>
          <div className="flow-wb-banner__legend">
            <Switch
              checked={showAuditRail}
              onChange={(_, d) => setShowAuditRail(d.checked)}
              label={tOr('structure.v3.toggleCognitiveRail', '实证认知对比')}
            />
            <Button
              size="small"
              appearance="outline"
              data-testid="infogap-add-btn"
              icon={<FluentIcon name="add" width={14} height={14} />}
              onClick={handleAddEntry}
            >
              {tOr('structure.v3.addInfoEntry', '新增信息差')}
            </Button>
          </div>
        </div>

        <div className={`infogap-layout${showAuditRail ? '' : ' infogap-layout--single'}`}>
          <div className="infogap-list">
            {visibleEntries.length === 0 ? (
              <EmptyState
                icon={<FluentIcon name="eye" width={24} height={24} />}
                title={tOr('structure.v3.infoGapEmptyTitle', '暂无信息差条目')}
                description={tOr(
                  'structure.v3.infoGapEmptyDesc',
                  '点击右上角「新增信息差」，按读者、主角、他者三方知情差规划伏笔透露与保密红线。',
                )}
              />
            ) : (
              visibleEntries.map((entry) => {
                const safeRef = sanitizeAnchorRef(entry.sceneRef);
                const isSceneAnchor = sceneById.has(safeRef);
                return (
                  <InfoReleaseEntryCard
                    key={entry.id}
                    entry={entry}
                    isEditing={editingId === entry.id}
                    isSceneAnchor={isSceneAnchor}
                    anchorDisplay={
                      isSceneAnchor ? (sceneById.get(safeRef)?.title ?? safeRef) : safeRef
                    }
                    anchorOptions={anchorOptions}
                    sceneEpisodeById={sceneEpisodeById}
                    modeLabel={modeLabel}
                    tOr={tOr}
                    onToggleEdit={() => setEditingId(editingId === entry.id ? null : entry.id)}
                    onSelectScene={onSelectScene}
                    onCommit={commitEntry}
                    onDelete={() => removeEntry(entry.id)}
                  />
                );
              })
            )}
          </div>

          {showAuditRail && (
            <aside
              className="infogap-rail"
              aria-label={tOr('structure.v3.cognitiveRailTitle', '正文实证认知对比轨')}
              data-testid="cognitive-evidence-rail"
            >
              <div className="infogap-rail__title">
                <FluentIcon name="shield" width={14} height={14} />
                <span>{tOr('structure.v3.cognitiveRailTitle', '正文实证认知对比轨')}</span>
              </div>
              <div className="infogap-row-text">
                {tOr(
                  'structure.v3.cognitiveRailDesc',
                  '只读展示正文中已提取的角色认知事件与谣言滞后记录，不改写左侧计划。',
                )}
              </div>
              {cognitiveLoading ? (
                <div className="infogap-row-text">{tOr('structure.v3.loading', '读取中…')}</div>
              ) : cognitiveItems.length === 0 ? (
                <div className="infogap-row-text">
                  {tOr('structure.v3.cognitiveEmpty', '暂无已提取的认知轴实证记录。')}
                </div>
              ) : (
                cognitiveItems.map((it) => (
                  <div key={it.id} className="infogap-rail__item">
                    <strong>{`${it.subjectName} · T${it.storyTime}`}</strong>
                    <span>{it.summary}</span>
                    <span className="infogap-row-text">{it.path}</span>
                  </div>
                ))
              )}
            </aside>
          )}
        </div>
      </div>
    </PanelShell>
  );
}
