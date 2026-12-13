import { forwardRef, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  validateSceneGraph,
  type SceneEdge,
  type SceneGraph,
  type SceneGraphIssue,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { hasActiveBlockingModal, useModalStackStore } from '../../shared/store/modalStackStore';
import { isProjectRunActive } from '../../shared/store/agentSessionSlice';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  Button,
  FluentIcon,
  Tab,
  TabList,
  Tooltip,
  makeStyles,
} from '../../shared/components/fluent';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { PanelBody, PanelShell, PanelToolbar } from '../../shared/components/panel';
import { ContentTransition, SlideIn } from '../../shared/components/motion';
import { ResizeHandle } from '../../shared/components/ResizeHandle';
import { SceneTimePlanEditor } from './SceneTimePlanEditor';
import { matchSceneUndercurrents, useSpatialValidationEnabled } from './ValidationOverlay';
import { auditTwistFairness, buildTwistFairnessIssues } from './twistFairnessModel';
import { isSceneGraphLike } from './layout';
import { buildAddEdgeAction, clampStoryTime, edgesTouchingNode } from './sceneGraphEditModel';
import { PENDING_CHAPTER_SENTINEL } from './workbenchLayout';
import { useSceneGraphEdit } from './useSceneGraphEdit';
import { flashSceneElement, locateScrollBehavior } from './sceneFlash';
import { isInCollapsedZone, preferVisibleInstance, revealStructureTarget } from './structureZones';
import {
  SCENE_DETAIL_TABS,
  resizeSceneDetailPaneBy,
  setSceneDetailPaneTab,
  useSceneDetailPaneState,
  type SceneDetailTab,
} from './sceneDetailPaneState';
import { useTourStore } from '../tour/tourStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { findChapterForEpisode } from '../outline/episodeWritingBridge';
import {
  EMPTY_GRAPH,
  ESC_IGNORE_SELECTOR,
  TEXT_DEBOUNCE_MS,
  escapeSelector,
  formatSceneIdentity,
  isBlankCanvasTarget,
  resolveSceneActs,
  resolveSceneEpisode,
  type EpisodeOutline,
  type OpenerRefs,
  type OutlineV2,
  type SceneNode,
} from './sceneDetailHelpers';
import {
  SceneDetailDeleteDialog,
  SceneDetailHeader,
  SceneWriteBridgeActions,
} from './SceneDetailFields';
import {
  SceneDetailReferenceTab,
  SceneDetailRelationsTab,
  SceneDetailSummaryTab,
} from './SceneDetailTabs';
import { SceneDetailCraftTab } from './SceneDetailCraftTab';
import '../../shared/components/detail-pane/detail-pane.css';

export {
  EDGE_TYPE_LABEL_KEY,
  edgeTypeLabel,
  escapeSelector,
  formatEpisodeMembership,
  formatPresentationOrder,
  formatSceneIdentity,
  isBlankCanvasTarget,
  resolveSceneActs,
  resolveSceneEpisode,
  type ResolvedAct,
} from './sceneDetailHelpers';

/**
 * W10a（design §15.3）：结构页右侧停靠的场景详情栏，取代可拖动的场景编辑浮窗。
 * 挂载点应常驻（W10b 在 `.structure-layout` 里无条件渲染）：点击来源记录与
 * Esc / 空白关闭的监听随组件存活，栏本身按选中条件渲染。
 */
export function SceneDetailPane() {
  const { sceneGraph, selectedNodeId, setSelectedNodeId } = useAppStore(
    useShallow((s) => ({
      sceneGraph: isSceneGraphLike(s.creativeFields.scene_graph)
        ? (s.creativeFields.scene_graph as SceneGraph)
        : undefined,
      selectedNodeId: s.selectedNodeId,
      setSelectedNodeId: s.setSelectedNodeId,
    })),
  );
  const tourActive = useTourStore((s) => s.active);

  useEffect(() => {
    if (tourActive && selectedNodeId !== null) {
      setSelectedNodeId(null);
    }
  }, [tourActive, selectedNodeId, setSelectedNodeId]);

  // 选中节点从图里消失（agent patch 删除 / 切项目部分水合）→ 自动关闭。
  useEffect(() => {
    if (
      selectedNodeId !== null &&
      sceneGraph &&
      !sceneGraph.nodes.some((n) => n.id === selectedNodeId)
    ) {
      setSelectedNodeId(null);
    }
  }, [selectedNodeId, sceneGraph, setSelectedNodeId]);

  const node = useMemo(
    () =>
      sceneGraph && selectedNodeId !== null
        ? (sceneGraph.nodes.find((n) => n.id === selectedNodeId) ?? null)
        : null,
    [sceneGraph, selectedNodeId],
  );

  // 退场期间保留最后一个场景的内容（SlideIn 退场动画结束后清掉）。
  const [lastNode, setLastNode] = useState<SceneNode | null>(null);
  if (node !== null && node !== lastNode) setLastNode(node);

  const regionRef = useRef<'causal' | 'workbench'>('causal');
  const openerRef = useRef<HTMLElement | null>(null);
  const openerRefs = useMemo<OpenerRefs>(() => ({ region: regionRef, opener: openerRef }), []);

  // 关闭即清打开方记录：陈旧的卡不得劫持下一次程序化打开的定位兜底。
  useEffect(() => {
    if (selectedNodeId === null) openerRef.current = null;
  }, [selectedNodeId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (useModalStackStore.getState().hasAnyModal() || hasActiveBlockingModal()) return;
      if (useAppStore.getState().selectedNodeId === null) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(ESC_IGNORE_SELECTOR)) return;
      setSelectedNodeId(null);
    };
    // capture：在卡片 onClick 改选中之前记下打开方与来源区（定位作用域）。
    const onClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      if (!target.closest('[data-scene-detail]')) {
        const card = target.closest<HTMLElement>('[data-node-id]');
        if (card) openerRef.current = card;
        if (target.closest('[data-skeleton="workbench"]')) regionRef.current = 'workbench';
        else if (target.closest('[data-skeleton="causal"]')) regionRef.current = 'causal';
      }
      if (useAppStore.getState().selectedNodeId === null) return;
      if (isBlankCanvasTarget(target)) setSelectedNodeId(null);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick, true);
    };
  }, [setSelectedNodeId]);

  const display = node ?? lastNode;
  if (tourActive || !sceneGraph || !display) return null;
  const open = node !== null;
  return (
    <SlideIn
      visible={open}
      unmountOnExit
      from="right"
      distance={16}
      onMotionFinish={(_, data) => {
        if (data.direction === 'exit') setLastNode(null);
      }}
    >
      <SceneDetailPaneView node={display} closing={!open} openerRefs={openerRefs} />
    </SlideIn>
  );
}

type ViewProps = { node: SceneNode; closing: boolean; openerRefs: OpenerRefs };

const useSceneHandoffStyles = makeStyles({
  deepInquiryBtn: {
    marginInlineStart: 'auto',
    flexShrink: 0,
  },
});

const SceneDetailPaneView = forwardRef<HTMLElement, ViewProps>(function SceneDetailPaneView(
  { node, closing, openerRefs },
  ref,
) {
  const handoffStyles = useSceneHandoffStyles();
  const {
    sceneGraph: graphOrUndefined,
    outline,
    episodeOutlines,
    rawAssetCards,
    rawPromiseRegistry,
    setSelectedNodeId,
    sendAgentMessage,
    resolvedLocale,
    drawerTitleFocus,
    setDrawerTitleFocus,
    agentRunActive,
    validationOverlayOn,
    setOverlayToggles,
    novelChapters,
    currentProject,
    atlasSnapshot,
    atlasContinuityIssues,
    focusWorldMap,
    worldSimDashboard,
    setProjectTreeOpen,
    setActiveSidebarPanel,
    setWorldActiveTab,
    loadWorldSimDashboard,
  } = useShallowSelect();
  const isSandboxShowcase = useAppStore((s) => isSandboxShowcaseMeta(s.currentProject));
  const spatialValidationEnabled = useSpatialValidationEnabled();
  const sceneGraph: SceneGraph = graphOrUndefined ?? EMPTY_GRAPH;

  const { t } = useI18n(resolvedLocale);
  const { applyActions } = useSceneGraphEdit();
  const { width, tab } = useSceneDetailPaneState();
  const baseId = useId();

  const swallowEscape = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') e.stopPropagation();
  };

  // ── 建场景 / 右键改名 → 聚焦标题（一次性旗标，消费即清）──
  const titleInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!drawerTitleFocus || closing) return;
    setDrawerTitleFocus(false);
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, [drawerTitleFocus, closing, node.id, setDrawerTitleFocus]);

  // ── 标题 / 摘要：本地态 + 500ms debounce + 切场景 / 关闭 / 卸载 flush ──
  const [titleText, setTitleText] = useState(node.title ?? '');
  const [summaryText, setSummaryText] = useState(node.summary ?? '');
  const pendingTextRef = useRef<{ nodeId: string; title: string; summary: string } | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const editorEpoch = useAppStore((state) => state.sceneGraphEpoch);
  const textEpoch = useRef(editorEpoch);
  const flushText = () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = undefined;
    }
    const pending = pendingTextRef.current;
    if (!pending || textEpoch.current !== useAppStore.getState().sceneGraphEpoch) return;
    void useAppStore
      .getState()
      .flushSceneGraph()
      .then((saved) => {
        const latest = useAppStore.getState();
        if (
          saved &&
          pendingTextRef.current === pending &&
          textEpoch.current === latest.sceneGraphEpoch
        ) {
          pendingTextRef.current = null;
          const current = (
            latest.sceneGraphDraft?.graph ?? latest.sceneGraphCommitted?.graph
          )?.nodes.find((item) => item.id === pending.nodeId);
          if (current && shownIdRef.current === pending.nodeId) {
            setTitleText(current.title ?? '');
            setSummaryText(current.summary ?? '');
          }
        }
      });
  };
  const flushTextRef = useRef(flushText);
  flushTextRef.current = flushText;

  const scheduleTextFlush = (next: { title: string; summary: string }) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    textEpoch.current = useAppStore.getState().sceneGraphEpoch;
    pendingTextRef.current = { nodeId: node.id, title: next.title, summary: next.summary };
    useAppStore.getState().stageSceneGraphText(node.id, next.title, next.summary);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => flushTextRef.current(), TEXT_DEBOUNCE_MS);
  };

  const shownIdRef = useRef(node.id);
  useEffect(() => {
    if (shownIdRef.current !== node.id) {
      flushTextRef.current();
      shownIdRef.current = node.id;
    }
    setTitleText(node.title ?? '');
    setSummaryText(node.summary ?? '');
    pendingTextRef.current = null;
    setStoryDraft(null);
    setOutcomeCustom(null);
    setPacingCustom(null);
    setEdgeDraft({ to: '', type: 'CAUSAL' });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在换场景时重置
  }, [node.id]);

  useEffect(() => {
    if (closing) flushTextRef.current();
  }, [closing]);

  useEffect(() => {
    if (pendingTextRef.current && textEpoch.current === editorEpoch) return;
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = undefined;
    }
    pendingTextRef.current = null;
    textEpoch.current = editorEpoch;
    setTitleText(node.title ?? '');
    setSummaryText(node.summary ?? '');
  }, [sceneGraph, node, editorEpoch]);

  useEffect(
    () => () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      flushTextRef.current();
    },
    [],
  );

  const writeScenePatch = (patch: Record<string, unknown>) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const current = node as unknown as Record<string, unknown>;
    if (Object.keys(patch).every((k) => current[k] === patch[k])) return;
    applyActions([{ op: 'update_scene', scene: { id: node.id, ...patch } }]);
  };

  const [storyDraft, setStoryDraft] = useState<string | null>(null);
  const commitStoryTime = () => {
    if (storyDraft === null) return;
    setStoryDraft(null);
    const trimmed = storyDraft.trim();
    if (!/^-?\d+$/.test(trimmed)) return;
    const parsed = clampStoryTime(Number(trimmed));
    if (parsed !== node.storyTime) writeScenePatch({ storyTime: parsed });
  };

  const [outcomeCustom, setOutcomeCustom] = useState<string | null>(null);
  const [pacingCustom, setPacingCustom] = useState<string | null>(null);
  const [edgeDraft, setEdgeDraft] = useState<{ to: string; type: SceneEdge['type'] }>({
    to: '',
    type: 'CAUSAL',
  });
  const [deleteOpen, setDeleteOpen] = useState(false);

  const graphIssues = useMemo<SceneGraphIssue[]>(
    () =>
      validationOverlayOn
        ? [
            ...validateSceneGraph(sceneGraph),
            ...buildTwistFairnessIssues({
              sceneGraph,
              rawEpisodes: episodeOutlines,
              rawOutline: outline,
              rawAssetCards,
              rawPromiseRegistry,
            }),
          ]
        : [],
    [sceneGraph, validationOverlayOn, episodeOutlines, outline, rawAssetCards, rawPromiseRegistry],
  );
  const nodeIssues = useMemo(
    () =>
      graphIssues.filter((i) => i.targets.some((tg) => tg.kind === 'node' && tg.id === node.id)),
    [graphIssues, node.id],
  );
  const nodeSpatialIssues = useMemo(
    () =>
      validationOverlayOn || spatialValidationEnabled
        ? atlasContinuityIssues.filter((i) => i.sceneId === node.id)
        : [],
    [atlasContinuityIssues, node.id, validationOverlayOn, spatialValidationEnabled],
  );
  const locationCards = useMemo(() => {
    if (!Array.isArray(rawAssetCards)) return [] as Array<{ id: string; name: string }>;
    return rawAssetCards
      .filter(
        (c: unknown): c is { id: string; type: string; name: string } =>
          Boolean(c) &&
          typeof c === 'object' &&
          (c as { type?: unknown }).type === 'location' &&
          typeof (c as { id?: unknown }).id === 'string' &&
          typeof (c as { name?: unknown }).name === 'string',
      )
      .map((c) => ({ id: c.id, name: c.name }));
  }, [rawAssetCards]);
  const locationCardIdSet = useMemo(() => new Set(locationCards.map((c) => c.id)), [locationCards]);
  const boundLocation = useMemo<{ id: string; name: string } | null>(() => {
    const refs = Array.isArray(node.assetRefs) ? node.assetRefs : [];
    for (const refId of refs) {
      const card = locationCards.find((c) => c.id === refId);
      if (card) return card;
    }
    const byScene = (atlasSnapshot?.locationBindings ?? []).find(
      (b) => Array.isArray(b.sceneIds) && b.sceneIds.includes(node.id),
    );
    if (byScene) {
      return { id: byScene.locationId ?? byScene.objectId, name: byScene.title };
    }
    return null;
  }, [node.assetRefs, node.id, locationCards, atlasSnapshot]);
  const handleSelectSceneLocation = (nextLocationId: string) => {
    const prev = Array.isArray(node.assetRefs) ? node.assetRefs : [];
    const withoutLocations = prev.filter((id) => !locationCardIdSet.has(id));
    const nextRefs = nextLocationId ? [...withoutLocations, nextLocationId] : withoutLocations;
    writeScenePatch({ assetRefs: nextRefs });
  };
  const acts = useMemo(
    () => resolveSceneActs(sceneGraph, outline, node.id),
    [sceneGraph, outline, node.id],
  );
  const episode = useMemo(
    () => resolveSceneEpisode(episodeOutlines, node.id, sceneGraph),
    [sceneGraph, episodeOutlines, node.id],
  );
  const nodeUndercurrents = useMemo(
    () =>
      matchSceneUndercurrents(worldSimDashboard, {
        episodeId: node.episodeId,
        chapterOrdinal: episode ? episode.index + 1 : node.presentationOrder?.chapter,
        locationId: boundLocation?.id,
        actorIds: node.assetRefs,
      }),
    [
      worldSimDashboard,
      node.episodeId,
      episode,
      node.presentationOrder?.chapter,
      boundLocation?.id,
      node.assetRefs,
    ],
  );
  const twistAudit = useMemo(
    () =>
      auditTwistFairness({
        sceneNode: node,
        episode,
        sceneGraph,
        rawEpisodes: episodeOutlines,
        rawOutline: outline,
        rawAssetCards,
        rawPromiseRegistry,
      }),
    [node, episode, sceneGraph, episodeOutlines, outline, rawAssetCards, rawPromiseRegistry],
  );
  const handleBindDisguiser = (characterId: string) => {
    const prev = Array.isArray(node.assetRefs) ? node.assetRefs : [];
    if (prev.includes(characterId)) return;
    writeScenePatch({ assetRefs: [...prev, characterId] });
  };
  const targetChapterIndex =
    episode?.index ??
    (typeof node.presentationOrder?.chapter === 'number' &&
    node.presentationOrder.chapter >= 0 &&
    node.presentationOrder.chapter !== PENDING_CHAPTER_SENTINEL
      ? node.presentationOrder.chapter
      : undefined);
  const resolvedWriteEpisode =
    episode ??
    (targetChapterIndex !== undefined
      ? {
          id: node.episodeId || `ch-idx-${targetChapterIndex}`,
          index: targetChapterIndex,
          title: `第 ${targetChapterIndex + 1} 章`,
        }
      : undefined);
  const matchedWritingChapter = useMemo(
    () =>
      resolvedWriteEpisode ? findChapterForEpisode(novelChapters, resolvedWriteEpisode) : undefined,
    [novelChapters, resolvedWriteEpisode],
  );
  const { incoming, outgoing } = useMemo(
    () => ({
      incoming: sceneGraph.edges.filter((e) => e.to === node.id),
      outgoing: sceneGraph.edges.filter((e) => e.from === node.id),
    }),
    [sceneGraph, node.id],
  );
  const touchingEdges = useMemo(
    () => edgesTouchingNode(sceneGraph, node.id),
    [sceneGraph, node.id],
  );
  const nodeTitleById = useMemo(() => {
    const m = new Map<string, string>();
    for (const n of sceneGraph.nodes) m.set(n.id, n.title ?? n.id);
    return m;
  }, [sceneGraph.nodes]);
  const lineNameById = useMemo(
    () => new Map(sceneGraph.lines.map((l) => [l.id, l.name] as const)),
    [sceneGraph.lines],
  );
  const identity = useMemo(
    () => formatSceneIdentity(node, sceneGraph, episodeOutlines, t),
    [node, sceneGraph, episodeOutlines, t],
  );

  const handleClose = () => setSelectedNodeId(null);

  const handleLocate = () => {
    const escaped = escapeSelector(node.id);
    const doc = window.document;
    const scoped = doc.querySelector(
      `[data-skeleton="${openerRefs.region.current}"] [data-node-id="${escaped}"]`,
    );
    const opener = openerRefs.opener.current;
    const openerOfNode =
      opener !== null && opener.getAttribute('data-node-id') === node.id ? opener : null;
    const visible = (el: Element | null) => (el !== null && !isInCollapsedZone(el) ? el : null);
    const cell =
      visible(scoped) ??
      visible(openerOfNode) ??
      preferVisibleInstance(doc.querySelectorAll(`[data-node-id="${escaped}"]`)) ??
      scoped ??
      openerOfNode;
    revealStructureTarget(cell, (el) => {
      el.scrollIntoView?.({
        block: 'nearest',
        inline: 'nearest',
        behavior: locateScrollBehavior(),
      });
      flashSceneElement(el, 'locate');
    });
  };

  const handleCopyId = () => {
    void navigator.clipboard?.writeText(node.id);
  };

  const handleAddEdge = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!edgeDraft.to) return;
    const action = buildAddEdgeAction(sceneGraph, {
      from: node.id,
      to: edgeDraft.to,
      type: edgeDraft.type,
    });
    if (!action) return;
    applyActions([action]);
    setEdgeDraft({ to: '', type: 'CAUSAL' });
  };

  const handleRemoveEdge = (edgeId: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    void applyActions([{ op: 'remove_edge', id: edgeId }]);
  };

  const handleAiSummary = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const sceneRef = node.title ? `${node.title} (${node.id})` : node.id;
    void sendAgentMessage(t('sceneDetail.aiSummaryMessage', { scene: sceneRef }));
  };

  const handleDeepInquiryScene = () => {
    const sceneTitle = titleText.trim() || node.title?.trim() || node.id;
    const sceneSummary = (summaryText.trim() || node.summary?.trim() || '').slice(0, 240);
    const prompt = sceneSummary
      ? t('sceneDetail.deepInquiryPromptWithSummary', { title: sceneTitle, summary: sceneSummary })
      : t('sceneDetail.deepInquiryPrompt', { title: sceneTitle });
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      sourceLabel: `${t('sceneDetail.title')} · ${sceneTitle}`,
      prompt,
    });
  };

  const handleLocateSceneInAtlas = () => {
    const projectPath = currentProject?.path;
    if (!projectPath) return;
    focusWorldMap(
      projectPath,
      { kind: 'scene', actualsceneId: node.id },
      {
        asOfStoryTime: node.storyTime,
        ...(targetChapterIndex !== undefined ? { asOfChapterOrdinal: targetChapterIndex + 1 } : {}),
        returnOrigin: { page: 'structure', label: t('sceneDetail.location.returnLabel') },
      },
    );
  };

  const edgeAddBlocked =
    !edgeDraft.to ||
    edgeDraft.to === node.id ||
    sceneGraph.edges.some((e) => e.from === node.id && e.to === edgeDraft.to);
  const addableLines = sceneGraph.lines.filter((l) => !node.lineTags.includes(l.id));
  const otherScenes = sceneGraph.nodes.filter((n) => n.id !== node.id);
  const emotionalBeats =
    episode && Array.isArray(episode.emotional_beats) ? episode.emotional_beats : [];
  const pacingBeats = episode && Array.isArray(episode.pacing_beats) ? episode.pacing_beats : [];

  const tabId = (v: SceneDetailTab) => `${baseId}-tab-${v}`;
  const panelId = `${baseId}-panel`;
  const fieldId = (name: string) => `${baseId}-field-${name}`;

  const writeBridgeActions = (
    <SceneWriteBridgeActions
      resolvedWriteEpisode={resolvedWriteEpisode}
      hasMatchedWritingChapter={Boolean(matchedWritingChapter)}
      agentRunActive={agentRunActive}
      isSandboxShowcase={isSandboxShowcase}
      t={t}
    />
  );

  return (
    <aside
      ref={ref}
      className="closure-detail-pane scene-detail-pane"
      data-scene-detail="pane"
      data-scene-id={node.id}
      data-closing={closing ? 'true' : undefined}
      aria-label={t('sceneDetail.title')}
      inert={closing || undefined}
      style={
        {
          '--closure-detail-pane-width': `${width}px`,
          '--scene-detail-pane-width': `${width}px`,
        } as CSSProperties
      }
    >
      <ResizeHandle
        className="closure-detail-pane__resize scene-detail-pane__resize"
        aria-label={t('sceneDetail.resizeHandle')}
        onResize={(delta) => resizeSceneDetailPaneBy(-delta)}
      />
      <PanelShell
        as="div"
        surface="layer"
        className="closure-detail-pane__shell scene-detail-pane__shell"
      >
        <SceneDetailHeader
          titleInputRef={titleInputRef}
          nodeId={node.id}
          titleText={titleText}
          identity={identity}
          isSandboxShowcase={isSandboxShowcase}
          onChangeTitle={(value) => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(resolvedLocale);
              return;
            }
            setTitleText(value);
            scheduleTextFlush({ title: value, summary: summaryText });
          }}
          onKeyDown={swallowEscape}
          onLocate={handleLocate}
          onCopyId={handleCopyId}
          onOpenDelete={() => setDeleteOpen(true)}
          onClose={handleClose}
          t={t}
        />
        <PanelToolbar className="closure-detail-pane__tabs scene-detail-pane__tabs">
          <TabList
            size="small"
            selectedValue={tab}
            onTabSelect={(_, data) => setSceneDetailPaneTab(data.value as SceneDetailTab)}
            aria-label={t('sceneDetail.tabs.label')}
          >
            {SCENE_DETAIL_TABS.map((v) => (
              <Tab key={v} id={tabId(v)} value={v} data-tab={v} aria-controls={panelId}>
                {t(`sceneDetail.tabs.${v}`)}
              </Tab>
            ))}
          </TabList>
          <Tooltip
            label={t('sceneDetail.deepInquiryGapHint', {
              title: titleText.trim() || node.title?.trim() || node.id,
            })}
          >
            <Button
              appearance="subtle"
              size="small"
              className={handoffStyles.deepInquiryBtn}
              icon={<FluentIcon name="sparkle" />}
              aria-label={t('sceneDetail.deepInquiryGap')}
              data-testid="scene-detail-deep-inquiry-gap-btn"
              onClick={handleDeepInquiryScene}
            />
          </Tooltip>
        </PanelToolbar>
        <PanelBody
          id={panelId}
          className="closure-detail-pane__body scene-detail-pane__body"
          role="tabpanel"
          aria-labelledby={tabId(tab)}
          data-tab-panel={tab}
        >
          {tab !== 'time' && (
            <ContentTransition transitionKey={tab}>
              {tab === 'summary' && (
                <SceneDetailSummaryTab
                  node={node}
                  projectPath={currentProject?.path}
                  projectId={currentProject?.projectId}
                  resolvedLocale={resolvedLocale}
                  isSandboxShowcase={isSandboxShowcase}
                  agentRunActive={agentRunActive}
                  boundLocation={boundLocation}
                  locationCards={locationCards}
                  locationCardIdSet={locationCardIdSet}
                  nodeSpatialIssuesCount={nodeSpatialIssues.length}
                  twistAudit={twistAudit}
                  summaryText={summaryText}
                  onChangeSummary={(value) => {
                    setSummaryText(value);
                    scheduleTextFlush({ title: titleText, summary: value });
                  }}
                  swallowEscape={swallowEscape}
                  onAiSummary={handleAiSummary}
                  writeBridgeActions={writeBridgeActions}
                  lineNameById={lineNameById}
                  addableLines={addableLines}
                  outcomeCustom={outcomeCustom}
                  setOutcomeCustom={setOutcomeCustom}
                  pacingCustom={pacingCustom}
                  setPacingCustom={setPacingCustom}
                  storyDraft={storyDraft}
                  setStoryDraft={setStoryDraft}
                  commitStoryTime={commitStoryTime}
                  nodeUndercurrents={nodeUndercurrents}
                  onSelectSceneLocation={handleSelectSceneLocation}
                  onLocateSceneInAtlas={handleLocateSceneInAtlas}
                  onBindDisguiser={handleBindDisguiser}
                  onWriteScenePatch={writeScenePatch}
                  onOpenUndercurrentClock={() => {
                    setProjectTreeOpen(true);
                    setActiveSidebarPanel('world');
                    setWorldActiveTab('undercurrent');
                    void loadWorldSimDashboard();
                  }}
                  fieldId={fieldId}
                  t={t}
                />
              )}
              {tab === 'relations' && (
                <SceneDetailRelationsTab
                  sceneGraph={sceneGraph}
                  incoming={incoming}
                  outgoing={outgoing}
                  otherScenes={otherScenes}
                  nodeTitleById={nodeTitleById}
                  edgeDraft={edgeDraft}
                  setEdgeDraft={setEdgeDraft}
                  edgeAddBlocked={edgeAddBlocked}
                  onAddEdge={handleAddEdge}
                  onRemoveEdge={handleRemoveEdge}
                  validationOverlayOn={validationOverlayOn}
                  spatialValidationEnabled={spatialValidationEnabled}
                  onEnableValidation={() => setOverlayToggles({ validation: true })}
                  nodeIssues={nodeIssues}
                  nodeSpatialIssues={nodeSpatialIssues}
                  twistAudit={twistAudit}
                  onBindDisguiser={handleBindDisguiser}
                  isSandboxShowcase={isSandboxShowcase}
                  resolvedLocale={resolvedLocale}
                  t={t}
                />
              )}
              {tab === 'reference' && (
                <SceneDetailReferenceTab
                  node={node}
                  acts={acts}
                  episode={episode}
                  emotionalBeats={emotionalBeats}
                  pacingBeats={pacingBeats}
                  writeBridgeActions={writeBridgeActions}
                  t={t}
                />
              )}
              {tab === 'craft' && (
                <SceneDetailCraftTab
                  key={node.id}
                  node={node}
                  isSandboxShowcase={isSandboxShowcase}
                  resolvedLocale={resolvedLocale}
                  swallowEscape={swallowEscape}
                  onWriteScenePatch={writeScenePatch}
                  fieldId={fieldId}
                  t={t}
                />
              )}
            </ContentTransition>
          )}
          <ContentTransition transitionKey="time" active={tab === 'time'}>
            <SceneTimePlanEditor sceneId={node.id} />
          </ContentTransition>
        </PanelBody>
      </PanelShell>

      {/* 删除确认：P0-08 扫描跨模块下游引用并在确认后同步级联清理悬空 ID。 */}
      <SceneDetailDeleteDialog
        open={deleteOpen}
        nodeId={node.id}
        sceneGraph={sceneGraph}
        touchingEdges={touchingEdges}
        applyActions={applyActions}
        onDeleted={() => {
          setDeleteOpen(false);
          setSelectedNodeId(null);
        }}
        onCancel={() => setDeleteOpen(false)}
        t={t}
      />
    </aside>
  );
});

// ── store selector ──

function useShallowSelect() {
  return useAppStore(
    useShallow((s) => ({
      sceneGraph: isSceneGraphLike(s.creativeFields.scene_graph)
        ? (s.creativeFields.scene_graph as SceneGraph)
        : undefined,
      outline: s.creativeFields.outline as OutlineV2 | undefined,
      episodeOutlines: s.creativeFields.episode_outlines as EpisodeOutline[] | undefined,
      rawAssetCards: s.creativeFields.asset_cards,
      rawPromiseRegistry: s.creativeFields.promise_registry,
      setSelectedNodeId: s.setSelectedNodeId,
      sendAgentMessage: s.sendAgentMessage,
      resolvedLocale: s.resolvedLocale,
      drawerTitleFocus: s.drawerTitleFocus,
      setDrawerTitleFocus: s.setDrawerTitleFocus,
      agentRunActive: isProjectRunActive(s),
      validationOverlayOn: s.overlayToggles.validation,
      setOverlayToggles: s.setOverlayToggles,
      novelChapters: s.novelChapters,
      currentProject: s.currentProject,
      atlasSnapshot: s.atlasSnapshot,
      atlasContinuityIssues: s.atlasContinuityIssues,
      focusWorldMap: s.focusWorldMap,
      worldSimDashboard: s.worldSimDashboard,
      setProjectTreeOpen: s.setProjectTreeOpen,
      setActiveSidebarPanel: s.setActiveSidebarPanel,
      setWorldActiveTab: s.setWorldActiveTab,
      loadWorldSimDashboard: s.loadWorldSimDashboard,
    })),
  );
}
