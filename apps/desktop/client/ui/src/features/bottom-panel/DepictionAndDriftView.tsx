import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DepictionExposureItemDto,
  GetDriftLedgerResult,
  ListDepictionExposureResult,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { PanelEmpty, PanelLoading } from '../../shared/components/panel';
import {
  getDriftLedger,
  listDepictionExposure,
  resetDepictionExposure,
  resetDriftLedger,
} from '../../shared/api/worldState';
import { hasDesktopMethod } from '../../shared/api/callDesktop';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';

const DRIFT_STATUS_COLOR: Record<
  GetDriftLedgerResult['status'],
  'success' | 'warning' | 'danger' | 'subtle'
> = {
  aligned: 'success',
  mild_drift: 'warning',
  significant_drift: 'danger',
  no_baseline: 'subtle',
};

export interface DepictionAndDriftViewProps {
  refreshToken?: number;
}

function formatChapterRef(index: number | null, fallbackId: string, label: string): string {
  if (typeof index === 'number' && Number.isFinite(index) && index >= 1) {
    return label.replace('{n}', String(index));
  }
  return fallbackId;
}

export function DepictionAndDriftView({ refreshToken = 0 }: DepictionAndDriftViewProps) {
  const currentProject = useAppStore((s) => s.currentProject);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { tOr } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const projectPath = currentProject?.path ?? '';
  const isSandbox = isSandboxShowcaseMeta(currentProject);
  const bridgeReady =
    hasDesktopMethod('world', 'listDepictionExposure') &&
    hasDesktopMethod('world', 'getDriftLedger');
  const canMutate =
    !isSandbox &&
    hasDesktopMethod('world', 'resetDepictionExposure') &&
    hasDesktopMethod('world', 'resetDriftLedger');

  const [loading, setLoading] = useState(false);
  const [exposure, setExposure] = useState<ListDepictionExposureResult | null>(null);
  const [drift, setDrift] = useState<GetDriftLedgerResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const activeProjectPathRef = useRef(projectPath);
  activeProjectPathRef.current = projectPath;
  const isCurrentRequest = (seq: number, path: string) =>
    requestSeqRef.current === seq && activeProjectPathRef.current === path;

  useEffect(() => {
    requestSeqRef.current += 1;
    setExposure(null);
    setDrift(null);
    setErrorText(null);
    setBusyKey(null);
    setLoading(false);
  }, [projectPath]);

  const loadData = useCallback(async () => {
    const reqSeq = ++requestSeqRef.current;
    const reqPath = projectPath;
    if (!reqPath || !bridgeReady) {
      setExposure(null);
      setDrift(null);
      setErrorText(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorText(null);
    try {
      const [expRes, driftRes] = await Promise.all([
        listDepictionExposure({ projectPath: reqPath }),
        getDriftLedger({ projectPath: reqPath, windowSize: 5 }),
      ]);
      if (!isCurrentRequest(reqSeq, reqPath)) return;
      setExposure(expRes);
      setDrift(driftRes);
    } catch (err) {
      if (!isCurrentRequest(reqSeq, reqPath)) return;
      setErrorText(
        err instanceof Error
          ? err.message
          : tOr('lint.exposure.loadFailed', '暂时无法读取描绘曝光与文笔漂移记录，请稍后重试。'),
      );
    } finally {
      if (isCurrentRequest(reqSeq, reqPath)) setLoading(false);
    }
  }, [projectPath, bridgeReady, tOr]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshToken]);

  const runMutation = async (
    key: string,
    task: (path: string) => Promise<void>,
    failKey: string,
    failFallback: string,
  ) => {
    if (!projectPath || !canMutate || busyKey !== null) return;
    const reqSeq = ++requestSeqRef.current;
    const reqPath = projectPath;
    setBusyKey(key);
    try {
      await task(reqPath);
    } catch {
      if (isCurrentRequest(reqSeq, reqPath)) showToast(tOr(failKey, failFallback), 'error');
    } finally {
      if (isCurrentRequest(reqSeq, reqPath)) setBusyKey(null);
    }
  };

  const formatFacetKind = (kind: string) => {
    switch (kind.trim().toLowerCase()) {
      case 'visualsignature':
        return tOr('lint.exposure.facet.visualSignature', '外貌标志');
      case 'attireanddemeanor':
        return tOr('lint.exposure.facet.attireAndDemeanor', '衣着仪态');
      case 'habitualgesture':
        return tOr('lint.exposure.facet.habitualGesture', '习惯动作');
      case 'ironicprop':
        return tOr('lint.exposure.facet.ironicProp', '随身物件');
      case 'idleactions':
        return tOr('lint.exposure.facet.idleActions', '闲散小动作');
      case 'cardless_mod':
        return tOr('lint.exposure.facet.cardless_mod', '临场修饰');
      case 'indulgence':
        return tOr('lint.exposure.facet.indulgence', '偏爱细节');
      default:
        return tOr('lint.exposure.facet.other', '其他描绘');
    }
  };

  const handleReleaseOne = (item: DepictionExposureItemDto) =>
    runMutation(
      item.key,
      async (reqPath) => {
        const seq = requestSeqRef.current;
        const res = await resetDepictionExposure({ projectPath: reqPath, key: item.key });
        if (!isCurrentRequest(seq, reqPath)) return;
        setExposure(res.state);
        showToast(
          tOr('lint.exposure.releasedOneToast', '已释放「{name}」的冷却记录', {
            name: item.entityName || formatFacetKind(item.facetKind),
          }),
          'success',
        );
      },
      'lint.exposure.resetFailedToast',
      '释放冷却记录失败，请稍后重试。',
    );

  const handleResetAllExposure = () =>
    runMutation(
      '__all__',
      async (reqPath) => {
        const seq = requestSeqRef.current;
        const res = await resetDepictionExposure({ projectPath: reqPath, clearAll: true });
        if (!isCurrentRequest(seq, reqPath)) return;
        setExposure(res.state);
        showToast(
          tOr('lint.exposure.resetAllToast', '已重置全部描绘曝光冷却记录（共 {count} 条）', {
            count: res.deletedCount,
          }),
          'success',
        );
      },
      'lint.exposure.resetFailedToast',
      '重置描绘曝光记录失败，请稍后重试。',
    );

  const handleResetDrift = () =>
    runMutation(
      '__drift__',
      async (reqPath) => {
        const seq = requestSeqRef.current;
        const res = await resetDriftLedger({ projectPath: reqPath });
        if (!isCurrentRequest(seq, reqPath)) return;
        setDrift(res.state);
        showToast(
          tOr('lint.drift.resetToast', '已重置文笔漂移账本（清空 {count} 章记录）', {
            count: res.clearedCount,
          }),
          'success',
        );
      },
      'lint.drift.resetFailedToast',
      '重置文笔漂移账本失败，请稍后重试。',
    );

  const formatDriftStatus = (status: GetDriftLedgerResult['status']) => {
    switch (status) {
      case 'aligned':
        return tOr('lint.drift.status.aligned', '与文风基准一致');
      case 'mild_drift':
        return tOr('lint.drift.status.mildDrift', '轻度漂移');
      case 'significant_drift':
        return tOr('lint.drift.status.significantDrift', '明显漂移');
      case 'no_baseline':
        return tOr('lint.drift.status.noBaseline', '尚未建立文风基准');
    }
  };

  if (!currentProject) {
    return (
      <PanelEmpty
        iconName="dataUsage"
        decorated={false}
        title={tOr('lint.noProject', '请先打开一个项目')}
      />
    );
  }

  if (!bridgeReady) {
    return (
      <PanelEmpty
        iconName="info"
        decorated={false}
        title={tOr(
          'lint.exposure.bridgeUnavailable',
          '当前环境暂未连接描绘曝光与漂移服务，请在桌面端查看。',
        )}
      />
    );
  }

  if (loading && !exposure && !drift) {
    return (
      <PanelLoading
        rows={3}
        label={tOr('lint.exposure.loading', '正在读取描绘曝光与近 5 章文笔漂移记录…')}
      />
    );
  }

  const chapterFmt = tOr('lint.exposure.chapterOrdinal', '第 {n} 章');
  const items = exposure?.items ?? [];
  const entries = drift?.recentEntries ?? [];

  return (
    <div className="lint-exposure-container" data-testid="lint-exposure-drift-view">
      {isSandbox ? (
        <InlineNotice intent="info" compact data-testid="lint-exposure-sandbox-notice">
          {tOr(
            'lint.exposure.sandboxReadonly',
            '当前为只读示例项目，仅可查看描绘曝光与文笔漂移记录，无法执行释放或重置。',
          )}
        </InlineNotice>
      ) : null}

      {errorText ? (
        <AlertBanner intent="error" data-testid="lint-exposure-error">
          {errorText}
        </AlertBanner>
      ) : null}

      <section className="lint-radar-card" data-testid="depiction-exposure-section">
        <div className="lint-exposure-header">
          <div className="lint-exposure-heading">
            <h4 className="lint-radar-card-title">
              {tOr('lint.exposure.title', '描绘曝光与冷却台账')}
            </h4>
            <span className="lint-radar-card-empty">
              {tOr(
                'lint.exposure.summary',
                '已索引 {indexed}/{total} 章 · 共 {items} 条 · 冷却中 {cooled} 条（冷却窗口 {cooldown} 章）',
                {
                  indexed: exposure?.indexedChapters ?? 0,
                  total: exposure?.totalChapters ?? 0,
                  items: exposure?.totalItems ?? 0,
                  cooled: exposure?.cooledDownCount ?? 0,
                  cooldown: exposure?.cooldownChapters ?? 0,
                },
              )}
            </span>
          </div>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="refresh" width={14} height={14} />}
            disabled={!canMutate || busyKey !== null || items.length === 0}
            data-testid="depiction-reset-all-btn"
            onClick={() => void handleResetAllExposure()}
          >
            {tOr('lint.exposure.resetAllBtn', '全部重置')}
          </Button>
        </div>

        {items.length === 0 ? (
          <div className="lint-exposure-empty" data-testid="depiction-exposure-empty">
            {tOr(
              'lint.exposure.empty',
              '暂无描绘曝光记录。写章后会自动追踪高频外貌、动作与感官描写，避免反复重复。',
            )}
          </div>
        ) : (
          <div className="lint-exposure-table-wrap">
            <table className="lint-exposure-table">
              <thead>
                <tr>
                  <th>{tOr('lint.exposure.colEntityFacet', '实体 / 维度')}</th>
                  <th>{tOr('lint.exposure.colCount', '曝光次数')}</th>
                  <th>{tOr('lint.exposure.colLastChapter', '最近章节')}</th>
                  <th>{tOr('lint.exposure.colState', '冷却状态')}</th>
                  <th>{tOr('lint.exposure.colAction', '操作')}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.key} data-testid={`depiction-row-${item.key}`}>
                    <td>
                      <div className="lint-exposure-entity">
                        <span className="lint-radar-word">{item.entityName || item.entityId}</span>
                        <span
                          className="lint-radar-card-empty lint-exposure-excerpt"
                          title={item.lastExcerpt?.trim() || undefined}
                        >
                          {formatFacetKind(item.facetKind)}
                          {item.lastExcerpt?.trim() ? ` · ${item.lastExcerpt.trim()}` : ''}
                        </span>
                      </div>
                    </td>
                    <td className="lint-exposure-num">{item.exposureCount}</td>
                    <td className="lint-exposure-num">
                      {formatChapterRef(item.lastChapterIndex, item.lastChapterId, chapterFmt)}
                    </td>
                    <td>
                      <Badge
                        size="small"
                        appearance="tint"
                        color={
                          item.cooledDown
                            ? 'warning'
                            : item.freshnessState === 'fading'
                              ? 'informative'
                              : 'success'
                        }
                      >
                        {item.cooledDown
                          ? tOr('lint.exposure.state.cooled', '冷却中')
                          : item.freshnessState === 'fading'
                            ? tOr('lint.exposure.state.fading', '逐渐淡出')
                            : tOr('lint.exposure.state.fresh', '可再用')}
                      </Badge>
                    </td>
                    <td>
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={!canMutate || busyKey !== null}
                        data-testid={`depiction-release-${item.key}`}
                        onClick={() => void handleReleaseOne(item)}
                      >
                        {tOr('lint.exposure.releaseBtn', '手动释放')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="lint-radar-card" data-testid="drift-ledger-section">
        <div className="lint-exposure-header">
          <div className="lint-exposure-heading">
            <h4 className="lint-radar-card-title">
              {tOr('lint.drift.title', '近 5 章文笔漂移账本')}
            </h4>
            <div className="lint-exposure-badges">
              {drift ? (
                <Badge size="small" appearance="tint" color={DRIFT_STATUS_COLOR[drift.status]}>
                  {formatDriftStatus(drift.status)}
                </Badge>
              ) : null}
              {drift ? (
                <span className="lint-radar-stat">
                  {tOr('lint.drift.scoreLabel', '漂移分：{score}', {
                    score: Math.round(drift.driftScore * 100) / 100,
                  })}
                </span>
              ) : null}
              <span className="lint-radar-card-empty">
                {tOr('lint.drift.totalChapters', '累计记录 {count} 章', {
                  count: drift?.totalEntries ?? 0,
                })}
              </span>
            </div>
          </div>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="delete" width={14} height={14} />}
            disabled={!canMutate || busyKey !== null || (drift?.totalEntries ?? 0) === 0}
            data-testid="drift-reset-btn"
            onClick={() => void handleResetDrift()}
          >
            {tOr('lint.drift.resetBtn', '重置账本')}
          </Button>
        </div>

        {drift?.windowAverages ? (
          <div className="lint-drift-kpis">
            <span className="lint-drift-kpi">
              {tOr('lint.drift.avgClause', '平均分句：{n} 字', {
                n: drift.windowAverages.clauseMeanLength.toFixed(1),
              })}
            </span>
            <span className="lint-drift-kpi">
              {tOr('lint.drift.avgParagraph', '平均段落：{n} 字', {
                n: drift.windowAverages.paragraphMeanLength.toFixed(1),
              })}
            </span>
            <span className="lint-drift-kpi">
              {tOr('lint.drift.avgDialogue', '对白占比：{n}%', {
                n: Math.round(drift.windowAverages.dialogueLineRatio * 100),
              })}
            </span>
            <span className="lint-drift-kpi">
              {tOr('lint.drift.avgPurple', '堆砌风险：{n}', {
                n: drift.windowAverages.purpleProseRiskScore.toFixed(2),
              })}
            </span>
          </div>
        ) : null}

        {drift && drift.warnings.length > 0 ? (
          <InlineNotice intent="warning" compact data-testid="drift-warnings-notice">
            {drift.warnings.join('；')}
          </InlineNotice>
        ) : null}

        {entries.length === 0 ? (
          <div className="lint-exposure-empty" data-testid="drift-ledger-empty">
            {tOr(
              'lint.drift.empty',
              '暂无近 5 章文笔漂移记录。完成章节写入后会自动采样句长、段长、对白占比与堆砌风险。',
            )}
          </div>
        ) : (
          <div className="lint-exposure-table-wrap">
            <table className="lint-exposure-table">
              <thead>
                <tr>
                  <th>{tOr('lint.drift.colChapter', '章节')}</th>
                  <th>{tOr('lint.drift.colClause', '均句长')}</th>
                  <th>{tOr('lint.drift.colParagraph', '均段长')}</th>
                  <th>{tOr('lint.drift.colDialogue', '对白比')}</th>
                  <th>{tOr('lint.drift.colBurstiness', '节奏起伏')}</th>
                  <th>{tOr('lint.drift.colPurple', '堆砌风险')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={entry.chapterId} data-testid={`drift-row-${entry.chapterId}`}>
                    <td>
                      {entry.chapterTitle ||
                        formatChapterRef(entry.chapterIndex, entry.chapterId, chapterFmt)}
                    </td>
                    <td className="lint-exposure-num">{entry.clauseMeanLength.toFixed(1)}</td>
                    <td className="lint-exposure-num">{entry.paragraphMeanLength.toFixed(1)}</td>
                    <td className="lint-exposure-num">
                      {Math.round(entry.dialogueLineRatio * 100)}%
                    </td>
                    <td className="lint-exposure-num">{entry.burstinessCv.toFixed(2)}</td>
                    <td className="lint-exposure-num">{entry.purpleProseRiskScore.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
