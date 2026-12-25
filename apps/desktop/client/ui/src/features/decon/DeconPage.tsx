/**
 * 「拆书」页（E10.3b W6，design §8 六段——独立左导航页）。
 *
 * 结构（§15.2b 双栏同族嵌套卡，零叠层冗余工具栏）：
 * - 左栏 = PanelShell layer（标题 + 会话计数 + 刷新 + 主动作「新建拆解」常驻面板头部；主体为独立滚动会话列表）；
 * - 右栏 = 选中会话面板（DeconJobPanel：PanelShell layer 独立滚动阅读与控制台；未选中显同族空态卡）。
 *
 * 数据流（事件刷新三件套，spec/ui/state-management——deconSlice）：
 * - 读 = 会话清单 mount 装载（loaded 旗去重）；
 * - 刷新 = decon:progress 终态事件（150ms 聚合窗 + 可见性门控）+ 关→开 force 补偿
 *   （App.tsx 接线 onDeconPageVisibility）；
 * - 写 = create/start/pause/cancel/delete/approve-review（slice 成功回读清单+详情）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeconJob, MaterialSummary } from '@closure/shared-contracts';
import { parseDeconMaterialRef } from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Tooltip,
  makeStyles,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { useFirstOpenMount } from '../../shared/hooks/useDialogExitLifecycle';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { AnimatedMetric, AnimatedShortList } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { useAppStore } from '../../shared/store/appStore';
import { useDeconStore } from '../../shared/store/deconStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { listMaterials } from '../../shared/api/materials';
import { deconJobTierBadgeKey, deconStatusBadgeClass, deconStatusKey } from './deconView';
import { DrawVariantsModalHost } from '../cocreation/DrawVariantsModalHost';
import { DeconJobPanel } from './DeconJobPanel';
import { DeconNewJobWizard } from './DeconNewJobWizard';

const useDeconHandoffStyles = makeStyles({
  mainTopBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-xs)',
    marginBottom: 'var(--space-2xs)',
    flexShrink: 0,
  },
  deepReadBtn: {
    marginInlineStart: 'auto',
  },
});

export function DeconPage() {
  const handoffStyles = useDeconHandoffStyles();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const jobs = useDeconStore((s) => s.deconJobs);
  const jobsLoading = useDeconStore((s) => s.deconJobsLoading);
  const jobsError = useDeconStore((s) => s.deconJobsError);
  const loadDeconJobs = useDeconStore((s) => s.loadDeconJobs);
  const selectedJobId = useDeconStore((s) => s.deconSelectedJobId);
  const selectDeconJob = useDeconStore((s) => s.selectDeconJob);
  const wizardOpen = useDeconStore((s) => s.deconWizardOpen);
  const wizardMounted = useFirstOpenMount(wizardOpen);
  const setDeconWizardOpen = useDeconStore((s) => s.setDeconWizardOpen);
  const navigateToGlobalOrWorkspacePage = useAppStore((s) => s.navigateToGlobalOrWorkspacePage);

  useEffect(() => {
    const decon = useDeconStore.getState();
    decon.subscribeDeconEvents();
    decon.onDeconPageVisibility(true);
    return () => {
      useDeconStore.getState().onDeconPageVisibility(false);
    };
  }, []);

  useEffect(() => {
    void loadDeconJobs(false);
  }, [loadDeconJobs]);

  // 材料名解析（两车道合并 by materialId——craft 池同款；失败静默回落短形）。
  const projectId = currentProject?.projectId ?? null;
  const projectPath = currentProject?.path ?? null;
  const [materialNames, setMaterialNames] = useState<Record<string, string>>({});
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);
  const loadMaterialNames = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    const originProjectPath = projectPath;
    const isCurrent = () =>
      mountedRef.current &&
      reqSeqRef.current === seq &&
      sameProjectPath(useAppStore.getState().currentProject?.path ?? null, originProjectPath);
    try {
      const merged: MaterialSummary[] = [...(await listMaterials({ scope: 'global' }))];
      if (!isCurrent()) return;
      if (projectId !== null) {
        merged.push(...(await listMaterials({ scope: 'project', projectId })));
        if (!isCurrent()) return;
      }
      const names: Record<string, string> = {};
      for (const m of merged) names[m.materialId] = m.name;
      setMaterialNames(names);
    } catch {
      if (isCurrent()) setMaterialNames({});
    }
  }, [projectId, projectPath]);
  useEffect(() => {
    void loadMaterialNames();
  }, [loadMaterialNames]);

  const nameForJob = (job: DeconJob): string => {
    const parsed = parseDeconMaterialRef(job.materialRef);
    if (parsed === null) return job.materialRef;
    return materialNames[parsed.materialId] ?? `${parsed.materialId.slice(0, 8)}…`;
  };

  // U7：createdAt 本地化时间戳（数据在 decon:list 行——纯渲染；坏 ISO 串防御回落原样）。
  const formatJobTime = (iso: string): string => {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return iso;
    return new Date(ts).toLocaleString(resolvedLocale);
  };

  // F8：单一主空态判据（§7.13——无会话只一处主空态 +「新建拆解」动作，不双列重复）。
  const noJobs = !jobsLoading && jobsError === null && jobs.length === 0;
  const hasSelection = selectedJobId !== null;
  const selectedJob = hasSelection ? (jobs.find((j) => j.jobId === selectedJobId) ?? null) : null;
  const selectedMaterialTarget = (() => {
    if (!selectedJob) return null;
    const parsed = parseDeconMaterialRef(selectedJob.materialRef);
    const materialId = parsed?.materialId ?? selectedJob.materialRef.trim();
    if (!materialId) return null;
    return {
      materialId,
      materialTitle: nameForJob(selectedJob),
    };
  })();

  // F8 CR-10：stale selection 归零——删末任务/项目切换后清单空但选中残留时恢复唯一主空态。
  useEffect(() => {
    if (noJobs && selectedJobId !== null) selectDeconJob(null);
  }, [noJobs, selectedJobId, selectDeconJob]);

  // 有已完成会话且未选中任何条目时，仅首次自动选中首条消除右侧大面积空白（不抢用户显式返回动作）。
  const autoSelectedCompletedRef = useRef(false);
  useEffect(() => {
    if (autoSelectedCompletedRef.current || selectedJobId !== null || jobs.length === 0) return;
    const firstDone = jobs.find((j) => j.status === 'done');
    if (firstDone) {
      autoSelectedCompletedRef.current = true;
      selectDeconJob(firstDone.jobId);
    }
  }, [jobs, selectedJobId, selectDeconJob]);

  // F8 CR-3：向导外部受控 Fluent Dialog 焦点返还目标。
  const restoreFocusTargetProps = useRestoreFocusTarget();
  const materialCount = Object.keys(materialNames).length;
  const emptySteps = [
    {
      step: '01',
      icon: 'library' as const,
      title: t('decon.emptyState.step1Title'),
      desc: t('decon.emptyState.step1Desc'),
    },
    {
      step: '02',
      icon: 'dataUsage' as const,
      title: t('decon.emptyState.step2Title'),
      desc: t('decon.emptyState.step2Desc'),
    },
    {
      step: '03',
      icon: 'sparkle' as const,
      title: t('decon.emptyState.step3Title'),
      desc: t('decon.emptyState.step3Desc'),
    },
  ];

  return (
    <div className="materials-page decon-page" data-decon-page="true">
      {noJobs && !hasSelection ? (
        <PanelShell as="div" surface="layer" fill className="decon-empty-shell">
          <PanelHeader
            className="decon-empty-header"
            icon={<FluentIcon name="book" />}
            titleAs="h2"
            title={t('decon.title')}
            subtitle={t('decon.emptyState.subtitle')}
          />
          <PanelBody className="decon-empty-body">
            <div className="decon-empty-stage">
              <PanelEmpty
                className="decon-empty-hero"
                data-decon-empty="empty-hero"
                size="default"
                iconName="book"
                title={t('decon.emptyState.heroTitle')}
                description={
                  materialCount > 0
                    ? t('decon.emptyState.descWithMaterials', { count: materialCount })
                    : t('decon.emptyState.descNoMaterials')
                }
                actions={
                  <div className="decon-empty-actions">
                    <Button
                      appearance={materialCount === 0 ? 'primary' : 'secondary'}
                      icon={<FluentIcon name="library" />}
                      data-decon-action="open-materials"
                      onClick={() => navigateToGlobalOrWorkspacePage('materials')}
                    >
                      {t('decon.emptyState.goMaterialsBtn')}
                    </Button>
                    <Button
                      appearance={materialCount > 0 ? 'primary' : 'secondary'}
                      icon={<FluentIcon name="newDocument" />}
                      {...restoreFocusTargetProps}
                      data-decon-action="new-job"
                      onClick={() => setDeconWizardOpen(true)}
                    >
                      {t('decon.list.newJob')}
                    </Button>
                  </div>
                }
              />
              <ol className="decon-empty-steps" aria-label={t('decon.emptyState.stepsAriaLabel')}>
                {emptySteps.map((item) => (
                  <li key={item.step} className="decon-empty-step">
                    <div className="decon-empty-step__head">
                      <span className="decon-empty-step__num">{item.step}</span>
                      <span className="decon-empty-step__icon">
                        <FluentIcon name={item.icon} />
                      </span>
                      <strong className="decon-empty-step__title">{item.title}</strong>
                    </div>
                    <p className="decon-empty-step__desc">{item.desc}</p>
                  </li>
                ))}
              </ol>
            </div>
          </PanelBody>
        </PanelShell>
      ) : (
        <div className={`decon-layout${hasSelection ? ' has-selection' : ''}`}>
          {/* 左列：会话清单 PanelShell（顶栏内聚标题 + 计数 + 刷新 + 新建主动作，零叠层外工具条）。 */}
          <PanelShell as="aside" surface="layer" fill className="decon-sidebar">
            <PanelHeader
              className="decon-sidebar-header"
              titleAs="h2"
              title={t('decon.title')}
              count={
                jobs.length > 0 ? (
                  <AnimatedMetric value={jobs.length} format={{ useGrouping: false }} />
                ) : undefined
              }
              extra={
                <span className="decon-sidebar-actions">
                  <Tooltip label={t('decon.action.refresh')} placement="bottom">
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="refresh" />}
                      aria-label={t('decon.action.refresh')}
                      onClick={() => {
                        void loadDeconJobs(true);
                        void loadMaterialNames();
                      }}
                      data-decon-action="refresh"
                    />
                  </Tooltip>
                  <Button
                    size="small"
                    appearance="primary"
                    icon={<FluentIcon name="add" />}
                    {...restoreFocusTargetProps}
                    onClick={() => setDeconWizardOpen(true)}
                    data-decon-action="new-job"
                  >
                    {t('decon.list.newJob')}
                  </Button>
                </span>
              }
            />
            <PanelBody
              className="decon-sidebar-body"
              flush
              stateKey={
                jobsError !== null
                  ? 'error'
                  : jobsLoading && jobs.length === 0
                    ? 'loading'
                    : 'ready'
              }
            >
              {jobsError !== null && (
                <PanelError
                  className="materials-state decon-sidebar-state"
                  data-decon-empty="error"
                  title={t('decon.list.error', { message: jobsError })}
                  onRetry={() => {
                    void loadDeconJobs(true);
                  }}
                  retryLabel={t('decon.list.retry')}
                />
              )}
              {jobsLoading && jobs.length === 0 && (
                <PanelLoading
                  className="materials-state decon-sidebar-state"
                  data-decon-empty="loading"
                  rows={3}
                  twoLine
                  label={t('decon.list.loading')}
                />
              )}
              <AnimatedShortList
                items={jobs}
                getKey={(job) => job.jobId}
                className="decon-joblist"
                role="list"
                data-decon-job-count={jobs.length}
                renderItem={(job) => {
                  const active = selectedJobId === job.jobId;
                  return (
                    <Button
                      appearance="transparent"
                      size="small"
                      key={job.jobId}
                      type="button"
                      role="listitem"
                      aria-current={active ? 'true' : undefined}
                      className={`decon-jobrow closure-card${active ? ' is-active' : ''}`}
                      onClick={() => selectDeconJob(job.jobId)}
                      data-decon-job={job.jobId}
                    >
                      <span className="decon-jobrow-top">
                        <span className="decon-jobrow-name">{nameForJob(job)}</span>
                        <span
                          className={`materials-badge ${deconStatusBadgeClass(job.status)}`}
                          data-decon-job-status={job.status}
                        >
                          {t(deconStatusKey(job.status))}
                        </span>
                      </span>
                      <span className="decon-jobrow-meta">
                        <span className="materials-chip materials-chip--tier">
                          {t(deconJobTierBadgeKey(job))}
                        </span>
                        <span className="decon-jobrow-time" data-decon-job-created={job.createdAt}>
                          {formatJobTime(job.createdAt)}
                        </span>
                      </span>
                      {job.status === 'failed' &&
                        job.error !== null &&
                        job.error !== '' &&
                        (() => {
                          const localizedErr = renderAgentErrorMessage(job.error, t);
                          return (
                            <span
                              className="decon-jobrow-error"
                              data-decon-job-error="true"
                              title={localizedErr}
                            >
                              {localizedErr}
                            </span>
                          );
                        })()}
                    </Button>
                  );
                }}
              />
            </PanelBody>
          </PanelShell>

          {/* 右列：选中会话面板；窄窗 ≤720px 单面切换并显示显式返回路径。 */}
          <div className="decon-main">
            {hasSelection ? (
              <>
                <div className={handoffStyles.mainTopBar}>
                  <Button
                    size="small"
                    appearance="subtle"
                    className="decon-back"
                    icon={<FluentIcon name="back" />}
                    data-decon-action="back-to-list"
                    onClick={() => selectDeconJob(null)}
                  >
                    {t('decon.action.backToList')}
                  </Button>
                  {currentProject !== null && selectedMaterialTarget && (
                    <Button
                      size="small"
                      appearance="subtle"
                      className={handoffStyles.deepReadBtn}
                      icon={<FluentIcon name="branch" />}
                      data-testid="decon-deep-read-dag-btn"
                      data-decon-action="deep-read-dag"
                      onClick={() => {
                        dispatchDeepCreativeHandoff({
                          target: 'deep_read_dag',
                          materialId: selectedMaterialTarget.materialId,
                          materialTitle: selectedMaterialTarget.materialTitle,
                          sourceLabel: t('decon.title'),
                        });
                      }}
                    >
                      {t('decon.action.deepReadDag')}
                    </Button>
                  )}
                </div>
                <DeconJobPanel materialNames={materialNames} />
              </>
            ) : (
              <PanelShell as="div" surface="layer" fill className="decon-main-empty">
                <PanelEmpty
                  className="materials-state decon-no-selection"
                  data-decon-empty="no-selection"
                  iconName="book"
                  decorated={false}
                  title={t('decon.list.noSelection')}
                />
              </PanelShell>
            )}
          </div>
        </div>
      )}

      {wizardMounted && (
        <DeconNewJobWizard open={wizardOpen} onClose={() => setDeconWizardOpen(false)} />
      )}
      <DrawVariantsModalHost projectPath={currentProject?.path ?? undefined} />
    </div>
  );
}
