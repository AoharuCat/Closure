import { useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import {
  POST_WRITE_MODES,
  extractProjectPostWriteDepth,
  type PostWriteModePreference,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { getSessionProject } from '../../shared/store/agentEvents';
import { useI18n } from '../../shared/i18n/useI18n';
import { StatusIndicator } from '../../shared/components/feedback';
import { Badge, Button, ToggleButton, Tooltip } from '../../shared/components/fluent';
import { ChapterAutonomyControl } from './ChapterAutonomyControl';
import { projectChainChips } from './chainTimelineView';
import { formatObservedChainChapterTitle } from './writingDirectorTypes';

export function useAutoSelectNewChainRun(projectPath: string | null): void {
  const anchorChainId = useAppStore((s) =>
    projectPath
      ? (s.chainRunAnchorByProject?.[normalizeProjectPathForCompare(projectPath)] ?? null)
      : null,
  );
  const anchorChainRun = useAppStore((s) =>
    anchorChainId !== null ? s.chainRunBySession[anchorChainId] : undefined,
  );
  const setSelectedChainSessionId = useAppStore((s) => s.setSelectedChainSessionId);
  const prevRef = useRef<{ projectPath: string; key: string } | null>(null);
  useEffect(() => {
    if (!projectPath || !anchorChainId || !anchorChainRun) return;
    const normProject = normalizeProjectPathForCompare(projectPath);
    const runKey = `${anchorChainId}::${anchorChainRun.runId ?? ''}`;
    const prev = prevRef.current;
    prevRef.current = { projectPath: normProject, key: runKey };
    if (!prev || prev.projectPath !== normProject) return;
    if (prev.key !== runKey && anchorChainRun.status === 'running') {
      setSelectedChainSessionId(anchorChainId);
    }
  }, [projectPath, anchorChainId, anchorChainRun, setSelectedChainSessionId]);
}

export function PostWriteModeOverrideStrip() {
  const defaultPostWriteMode = useAppStore((s) => s.defaultPostWriteMode ?? 'full_5axis');
  const creativePreferences = useAppStore((s) => s.creativeFields.creative_preferences);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const overrideMode = useChapterReviewStore((s) => s.postWriteModeOverride);
  const setOverrideMode = useChapterReviewStore((s) => s.setPostWriteModeOverride);
  const { tOr } = useI18n(resolvedLocale);

  const isProjectLockedFull = extractProjectPostWriteDepth(creativePreferences) === 'full';
  const effectiveMode: PostWriteModePreference = isProjectLockedFull
    ? 'full_5axis'
    : (overrideMode ?? defaultPostWriteMode);
  const isOverridden =
    !isProjectLockedFull && overrideMode !== null && overrideMode !== defaultPostWriteMode;
  const lockedLabel = tOr('writing.postWriteMode.projectLockedFull', '本项目已锁定完整五轴同步');

  return (
    <div
      className="writing-postwrite-bar"
      role="group"
      aria-label={tOr('writing.postWriteMode.label', '本次写后同步')}
      data-testid="writing-post-write-mode-strip"
      data-locked-full={isProjectLockedFull ? 'true' : undefined}
    >
      <Tooltip
        label={
          isProjectLockedFull
            ? lockedLabel
            : tOr(
                'writing.postWriteMode.hint',
                '默认继承设置页中的全局偏好；切换后仅对本次写章运行生效。',
              )
        }
      >
        <span className="writing-scope-toggle-label">
          {tOr('writing.postWriteMode.label', '本次写后同步')}
        </span>
      </Tooltip>
      {POST_WRITE_MODES.map((mode) => (
        <ToggleButton
          key={mode}
          size="small"
          data-testid={`writing-post-write-mode-${mode}`}
          checked={effectiveMode === mode}
          disabled={isProjectLockedFull}
          onClick={() => {
            if (isProjectLockedFull) return;
            setOverrideMode(mode === defaultPostWriteMode ? null : mode);
          }}
        >
          {mode === 'full_5axis'
            ? tOr('writing.postWriteMode.full5Axis', '完整五轴')
            : tOr('writing.postWriteMode.compactBudgeted', '精简预算')}
        </ToggleButton>
      ))}
      {isProjectLockedFull ? (
        <Badge
          size="small"
          appearance="tint"
          color="informative"
          data-testid="writing-post-write-mode-locked"
        >
          {lockedLabel}
        </Badge>
      ) : isOverridden ? (
        <Button
          size="small"
          appearance="subtle"
          data-testid="writing-post-write-mode-reset"
          onClick={() => setOverrideMode(null)}
        >
          {tOr('writing.postWriteMode.inheritGlobal', '恢复跟随全局')}
        </Button>
      ) : null}
      <ChapterAutonomyControl />
    </div>
  );
}

/**
 * 09-13 子3 W6（design §1.2/§6.1）：多会话条——本项目全部链 chip 观察器。
 *
 * chip 列表 = `chainRunBySession` 全键 × 项目归属过滤（模块级 sessionProjectPaths——
 * getSessionProject；chainRunAnchorByProject 每项目只存最新 sid 不能当全集）。四态点 +
 * 待审 badge（**判据 = `status==='paused'`**——escalate/stub 链无 pausedReview 也计，F5 连带
 * 修正）；当前观察链高亮；点 chip = `setSelectedChainSessionId` 切观察目标（paused 链被选中
 * → 相位进审阅由 W5 相位状态机沿效应器自动处理——WritingPage pausedEdge effect，本组件零
 * 相位写入）。主标签：pause 后章号（pausedReview.chapterId 查表），fallback「写章链」。
 *
 * 无 chip（本项目无链）→ 整条不渲染（无物可切，空态卡承载引导）。纯呈现 + 机械切换，
 * 零语义判断（ADR-3）。
 */
export function ChainSessionBar({
  observedChainId,
  suppressStaleRun = false,
}: {
  observedChainId: string | null;
  suppressStaleRun?: boolean;
}) {
  const {
    chainRunBySession,
    chainTimelineBySession,
    escalateFindingsBySession,
    runOutcomeBySession,
    projectPath,
    novelChapters,
    episodeOutlines,
    setSelectedChainSessionId,
    resolvedLocale,
  } = useAppStore(
    useShallow((s) => ({
      chainRunBySession: s.chainRunBySession,
      chainTimelineBySession: s.chainTimelineBySession,
      escalateFindingsBySession: s.escalateFindingsBySession,
      runOutcomeBySession: s.runOutcomeBySession,
      projectPath: s.currentProject?.path,
      novelChapters: s.novelChapters,
      episodeOutlines: (
        s.creativeFields as {
          episode_outlines?: ReadonlyArray<{ id?: string; index?: number; title?: string }>;
        }
      )?.episode_outlines,
      setSelectedChainSessionId: s.setSelectedChainSessionId,
      resolvedLocale: s.resolvedLocale,
    })),
  );
  const pausedReviewBySession = useChapterReviewStore((s) => s.pausedReviewBySession);
  const { t } = useI18n(resolvedLocale);

  const chips = projectChainChips({
    chainRunBySession,
    chainTimelineBySession,
    escalateFindingsBySession,
    sessionProjects: getSessionProject,
    projectPath,
    pausedReviewBySession,
    episodeOutlines,
    novelChapters,
  });
  // Filter out stale dead paused chips FIRST so a newer aborted pill cannot hide an older live pause.
  const survivingChips = chips.filter((chip) => {
    if (chip.sessionId === observedChainId) return true;
    const outcome = runOutcomeBySession?.[chip.sessionId];
    return !(
      chip.status === 'paused' &&
      (outcome === 'aborted' ||
        outcome === 'error' ||
        (outcome === 'ok' && !pausedReviewBySession[chip.sessionId]))
    );
  });
  const latestChapterChipId = new Map<number, string>();
  for (const chip of survivingChips) {
    if (chip.chapterNumber === null) continue;
    if (!latestChapterChipId.has(chip.chapterNumber)) {
      latestChapterChipId.set(chip.chapterNumber, chip.sessionId);
    }
  }
  const observedUnnamedPresent =
    observedChainId !== null &&
    survivingChips.some(
      (chip) => chip.sessionId === observedChainId && chip.chapterNumber === null,
    );
  const firstUnnamedIndex = survivingChips.findIndex((chip) => chip.chapterNumber === null);
  const visibleChips = survivingChips.filter((chip, idx) => {
    if (chip.sessionId === observedChainId) return true;
    if (chip.chapterNumber !== null) {
      const winner = latestChapterChipId.get(chip.chapterNumber);
      // Drop older superseded paused/terminal pills for the same chapter.
      if (winner && winner !== chip.sessionId && chip.status !== 'running') return false;
      return true;
    }
    if (chip.status === 'running' || chip.status === 'paused' || chip.status === 'completed') {
      return true;
    }
    if (observedUnnamedPresent) return false;
    return idx === firstUnnamedIndex;
  });
  if (visibleChips.length === 0) return null;

  const baseLabels = visibleChips.map(
    (chip) =>
      formatObservedChainChapterTitle({
        observedChainId: chip.sessionId,
        chapterNumber: chip.chapterNumber,
        chapterTitle: chip.chapterTitle,
        t,
      }) ?? t('writing.run.fallbackTitle'),
  );
  const baseLabelCounts = new Map<string, number>();
  for (const l of baseLabels) {
    baseLabelCounts.set(l, (baseLabelCounts.get(l) ?? 0) + 1);
  }
  const formatShortTime = (ts: number): string => {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const disambiguatedCounts = new Map<string, number>();
  const resolvedLabels = visibleChips.map((chip, idx) => {
    const base = baseLabels[idx];
    if ((baseLabelCounts.get(base) ?? 0) <= 1) return base;
    const stamp = formatShortTime(chip.startedAt ?? chip.updatedAt);
    const candidate = stamp ? `${base} · ${stamp}` : `${base} · #${idx + 1}`;
    const seen = (disambiguatedCounts.get(candidate) ?? 0) + 1;
    disambiguatedCounts.set(candidate, seen);
    return seen > 1 ? `${candidate} (#${seen})` : candidate;
  });

  return (
    <div className="writing-chainbar" data-writing-chainbar data-chain-count={visibleChips.length}>
      <span className="writing-chainbar-lbl">{t('writing.chains.label')}</span>
      {/* CR-15（09-18 CR 批 B）：tablist/tab 半实现降级为 group + aria-pressed——无键盘 tab
          导航/无 tabpanel 关联的 tablist 语义比没有更糟（误导读屏为标签页控件）；toggle 组
          的真实语义 = aria-pressed 按钮。 */}
      <div className="writing-chainbar-chips" role="group" aria-label={t('writing.chains.label')}>
        {visibleChips.map((rawChip, idx) => {
          const active = rawChip.sessionId === observedChainId;
          const preparing = active && suppressStaleRun;
          const chip = preparing ? { ...rawChip, status: 'preparing' } : rawChip;
          const label = resolvedLabels[idx];
          return (
            <button
              key={chip.sessionId}
              type="button"
              className="writing-chain-chip"
              data-chain-status={chip.status}
              data-chain-active={active ? 'true' : 'false'}
              aria-pressed={active}
              title={
                preparing ? t('agent.chainPreparing') : t(`writing.run.status.${rawChip.status}`)
              }
              onClick={() => {
                setSelectedChainSessionId(chip.sessionId);
              }}
            >
              <StatusIndicator
                status={
                  preparing || rawChip.status === 'running'
                    ? 'running'
                    : rawChip.status === 'paused'
                      ? 'warning'
                      : rawChip.status === 'completed'
                        ? 'success'
                        : rawChip.status === 'error'
                          ? 'error'
                          : 'idle'
                }
                static
                className="writing-chain-chip-st"
                aria-hidden="true"
              />
              <span className="writing-chain-chip-label">{label}</span>
              {preparing ? (
                <span className="writing-chain-chip-state">{t('agent.chainPreparing')}</span>
              ) : chip.awaitingReview ? (
                <span className="writing-chain-chip-badge">{t('writing.chip.badge')}</span>
              ) : rawChip.status !== 'running' ? (
                <span className="writing-chain-chip-state">
                  {t(`writing.run.status.${rawChip.status}`)}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <PostWriteModeOverrideStrip />
    </div>
  );
}
