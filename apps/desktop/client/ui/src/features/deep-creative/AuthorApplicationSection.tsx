import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, Checkbox, DangerButton, FluentIcon } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { PanelRow, PanelSection } from '../../shared/components/panel';
import { OutlinePatchDiff } from '../agent-panel/OutlinePatchDiff';
import { isStructuredDiffable, prettyPatchData } from '../agent-panel/outlinePatchDiffModel';
import {
  applyAuthorProposal,
  decideAuthorProposal,
  fetchAuthorProposalDetail,
  fetchAuthorProducerProposals,
  repairAuthorIndex,
  type AuthorProducerProposalRow,
} from '../../shared/api/researchAuthorApplication';
import type {
  AuthorApplyResult,
  AuthorApplyTarget,
  AuthorProposalDetailView,
} from '@closure/shared-contracts';
import { AlertBanner } from '../../shared/components/feedback';

function formatTimestamp(ms: number, locale: string): string {
  try {
    return new Date(ms).toLocaleString(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * MR-6 R5 exact author application 面板（generic staged proposal 消费面）：
 * stage（宿主不可变版本+manifest hash）→ 真实用户 decide（宿主铸 native authority
 * 决策；本组件零 approved 直通）→ apply（一次项目锁内精确 baseline equality +
 * 既有 bounded writer）→ 逐目标 typed occurrence receipt + 仅索引修复。
 *
 * 诚实性（interface-contract §7）：
 * - 无 durable receipt 前不乐观清除——pending/选中态只在 lane 回执后刷新；
 * - stale 披露如实（apply 侧仍会 typed 拒 proposal-stale-source，UI 不拦截判断）；
 * - reconciliation-waiting 不自动释放，只读 occurrence 真值 + 当前字节披露；
 * - approval 换提案版本/换选定集 = 新 actionKey 命名空间重新决定（合法新动作，
 *   旧决策不迁移）；actionKey 幂等键在组件 ref 持有（同意图重试复用）。
 *
 * MR-6 R6 followup：producer 正常公共入口（default 三候选轮 / custom 方向 /
 * combined 选基）+ 既有提案列表装载——手填 proposalId 正常流已移除（normal
 * consumer 只消费宿主真值行，不手输 id/hash/JSON）。
 */
export function AuthorApplicationSection({ activityId }: { activityId: string }) {
  const { resolvedLocale, projectPath, creativeFields } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      projectPath: s.currentProject?.path ?? null,
      creativeFields: s.creativeFields,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const scope = useMemo(() => ({ projectPath, activityId }), [projectPath, activityId]);
  const activeScopeRef = useRef<typeof scope | null>(scope);
  activeScopeRef.current = scope;

  // ── 装载态（producer 提案列表 → detail 读模型）──
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [view, setView] = useState<AuthorProposalDetailView | null>(null);
  const [typedRejected, setTypedRejected] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [proposals, setProposals] = useState<readonly AuthorProducerProposalRow[] | null>(null);
  const [proposalsError, setProposalsError] = useState<string | null>(null);

  // ── 动作态（选中/决定/应用/索引修复）──
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedTarget, setExpandedTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [applyResult, setApplyResult] = useState<AuthorApplyResult | null>(null);
  const [repairNote, setRepairNote] = useState<string | null>(null);
  const actionKeyRef = useRef<{ intent: string; key: string } | null>(null);

  useEffect(() => {
    activeScopeRef.current = scope;
    setProposals(null);
    setProposalsError(null);
    return () => {
      if (activeScopeRef.current === scope) activeScopeRef.current = null;
    };
  }, [scope]);

  const refreshProposals = useCallback(async () => {
    if (projectPath === null) return;
    try {
      const rows = await fetchAuthorProducerProposals(projectPath, activityId);
      if (activeScopeRef.current !== scope) return;
      setProposals(rows);
      setProposalsError(null);
    } catch (err) {
      if (activeScopeRef.current !== scope) return;
      setProposalsError(err instanceof Error ? err.message : String(err));
    }
  }, [projectPath, activityId, scope]);

  useEffect(() => {
    void refreshProposals();
  }, [refreshProposals]);

  const load = async (id: string) => {
    if (!projectPath || loading) return;
    const trimmed = id.trim();
    if (trimmed.length === 0) return;
    setLoading(true);
    setLoadError(null);
    setTypedRejected(null);
    try {
      const result = await fetchAuthorProposalDetail(projectPath, trimmed);
      if (result === undefined) {
        // lane 未装配（非 native 门）：零占位提示，不伪装空提案。
        setLoadError(t('deepCreative.author.unavailable'));
        return;
      }
      if (result.status === 'accepted') {
        setView(result.view);
        setLoadedId(trimmed);
        setSelected(new Set());
        setApplyResult(null);
        setActionError(null);
        setRepairNote(null);
      } else {
        // typed rejected（proposal-unknown 等）= lane 业务结果，原样展示。
        setTypedRejected(result.reason);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const refresh = async () => {
    if (!projectPath || loadedId === null) return;
    try {
      const result = await fetchAuthorProposalDetail(projectPath, loadedId);
      if (result !== undefined && result.status === 'accepted') setView(result.view);
      // rejected/transport：保留旧视图（下一次重试补偿），不假空。
    } catch {
      // 同上：静默保留旧真值投影。
    }
  };

  if (projectPath === null) return null;

  if (view === null || loadedId === null) {
    return (
      <PanelSection collapsible={false} title={t('deepCreative.author.title')}>
        <p className="deep-creative-note">{t('deepCreative.author.producerNote')}</p>
        {typedRejected !== null && (
          <AlertBanner intent="warning">
{t('deepCreative.author.loadRejected', { reason: typedRejected })}
</AlertBanner>
        )}
        {loadError !== null && <AlertBanner intent="error">
{loadError}
</AlertBanner>}
        {proposalsError !== null && <AlertBanner intent="error">
{proposalsError}
</AlertBanner>}
        {proposals !== null && proposals.length > 0 && (
          <>
            <p className="deep-creative-note">{t('deepCreative.author.existingProposals')}</p>
            {proposals.map((row) => (
              <PanelRow
                compact
                key={`${row.proposalId}:v${row.version}`}
                icon={<FluentIcon name="document" />}
                description={`v${row.version} · ${row.manifestHash.slice(0, 12)}`}
                actions={
                  <Button
                    size="small"
                    icon={<FluentIcon name="search" />}
                    disabled={loading}
                    onClick={() => void load(row.proposalId)}
                  >
                    {loading ? t('deepCreative.author.loading') : t('deepCreative.author.load')}
                  </Button>
                }
              >
                {row.proposalId}
              </PanelRow>
            ))}
          </>
        )}
        {proposals !== null && proposals.length === 0 && (
          <p className="deep-creative-note">{t('deepCreative.author.noProposals')}</p>
        )}
      </PanelSection>
    );
  }

  // ── 已装载：最新版本 + 决策 + 回执（append-only 全史，最新在前）──
  const latest = view.versions[0];
  const selectedIds = [...selected].sort();
  // 意图 = proposalId+版本+选定集（换提案同版本号也不复用旧 actionKey——跨提案
  // 复用会被 lane 的 decision payload 绑定 typed 冲突拒）。
  const intent = `${loadedId}:v${latest.version}\u0000${selectedIds.join(',')}`;
  if (actionKeyRef.current === null || actionKeyRef.current.intent !== intent) {
    actionKeyRef.current = { intent, key: newIdempotencyKey() };
  }
  const actionKey = actionKeyRef.current.key;

  // Apply 资格 = 当前 actionKey + 最新版本存在已批准决策（换版本/换选定集后旧
  // 决策不迁移——decision-manifest/selection-mismatch 由 lane 兜底拒）。
  const approvedDecision = view.decisions.find(
    (d) =>
      d.actionKey === actionKey &&
      d.proposalVersion === latest.version &&
      d.decision === 'approved',
  );
  const staleApproval =
    !approvedDecision &&
    view.decisions.some((d) => d.decision === 'approved' && d.proposalVersion !== latest.version);

  const toggle = (id: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const decide = async (decision: 'approved' | 'rejected') => {
    if (busy || !projectPath) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await decideAuthorProposal({
        projectPath,
        proposalId: latest.proposalId,
        proposalVersion: latest.version,
        actionKey,
        decision,
        selectedTargetIds: selectedIds,
      });
      if (result.status === 'rejected') {
        setActionError(t('deepCreative.author.decideRejected', { reason: result.reason }));
      }
      // accepted/replayed：刷新读模型（决策行是宿主真值，本组件不本地造）。
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (busy || !projectPath || approvedDecision === undefined) return;
    setBusy(true);
    setActionError(null);
    setApplyResult(null);
    try {
      const result = await applyAuthorProposal({
        projectPath,
        proposalId: latest.proposalId,
        proposalVersion: latest.version,
        actionKey,
      });
      // typed union（含 rejected/reconciliation-waiting）是业务结果——原样渲染，
      // 不吞成错误；成功也不乐观清选中（以刷新后的回执为准）。
      setApplyResult(result);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const repairIndex = async (targetId: string, proposalVersion: number) => {
    if (busy || !projectPath) return;
    setBusy(true);
    setRepairNote(null);
    setActionError(null);
    try {
      const result = await repairAuthorIndex({
        projectPath,
        proposalId: latest.proposalId,
        proposalVersion,
        targetId,
      });
      setRepairNote(
        result.status === 'accepted'
          ? t('deepCreative.author.repairDone', { targetId })
          : t('deepCreative.author.repairRejected', { reason: result.reason }),
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PanelSection
        collapsible={false}
        title={t('deepCreative.author.title')}
        count={view.versions.length > 1 ? view.versions.length : undefined}
      >
        <p className="deep-creative-note">
          {t('deepCreative.author.versionNote', {
            id: latest.proposalId,
            version: latest.version,
            kind: latest.proposalKind,
            hash: latest.manifestHash.slice(0, 12),
          })}
        </p>
        <p className="deep-creative-note">{latest.summaryText}</p>
        {view.staleDisclosure.length > 0 && (
          <AlertBanner intent="warning">
{t('deepCreative.author.staleNote', {
              findings: view.staleDisclosure.map((f) => `${f.ref} (${f.reason})`).join(' · '),
            })}
</AlertBanner>
        )}
        {actionError !== null && <AlertBanner intent="error">
{actionError}
</AlertBanner>}
        {repairNote !== null && <AlertBanner intent="info">
{repairNote}
</AlertBanner>}

        <p className="deep-creative-note">{t('deepCreative.author.selectHint')}</p>
        {latest.targets.map((target) => (
          <TargetRow
            key={target.targetId}
            target={target}
            t={t}
            selected={selected.has(target.targetId)}
            expanded={expandedTarget === target.targetId}
            // 结构化 diff 改前值 = 当前 renderer creativeFields（与 PatchReviewPanel
            // 同源同 cast；lane apply 侧另有 fresh-read 精确 baseline 兜底）。
            currentFieldValue={
              (creativeFields as Partial<Record<string, unknown>>)[target.targetId]
            }
            onToggle={(checked) => toggle(target.targetId, checked)}
            onExpand={() =>
              setExpandedTarget((current) => (current === target.targetId ? null : target.targetId))
            }
            disabled={busy}
          />
        ))}

        <div className="deep-creative-controls">
          <DangerButton
            icon={<FluentIcon name="close" />}
            disabled={busy || selected.size === 0}
            onClick={() => void decide('rejected')}
          >
            {t('deepCreative.author.reject')}
          </DangerButton>
          <Button
            appearance="primary"
            icon={<FluentIcon name="check" />}
            disabled={busy || selected.size === 0}
            onClick={() => void decide('approved')}
          >
            {t('deepCreative.author.approveSelected', { count: selected.size })}
          </Button>
          {approvedDecision !== undefined && (
            <Button icon={<FluentIcon name="play" />} disabled={busy} onClick={() => void apply()}>
              {t('deepCreative.author.apply')}
            </Button>
          )}
        </div>
        {staleApproval && (
          <p className="deep-creative-note">{t('deepCreative.author.staleApprovalNote')}</p>
        )}
      </PanelSection>

      {applyResult !== null && (
        <ApplyResultView
          result={applyResult}
          t={t}
          repairDisabled={busy}
          onRepair={(targetId) => void repairIndex(targetId, latest.version)}
        />
      )}

      {view.decisions.length > 0 && (
        <PanelSection
          collapsible={false}
          title={t('deepCreative.author.decisionsTitle')}
          count={view.decisions.length}
        >
          {view.decisions.map((d) => (
            <PanelRow
              compact
              key={`${d.actionKey}:${d.proposalVersion}`}
              icon={<FluentIcon name={d.decision === 'approved' ? 'check' : 'close'} />}
              description={`${t('deepCreative.author.decisionVersion', { version: d.proposalVersion })} · ${d.actor} · ${formatTimestamp(d.grantedAtMs, resolvedLocale)}`}
              meta={
                <span
                  className={`deep-creative-chip ${d.decision === 'approved' ? 'deep-creative-chip--ok' : 'deep-creative-chip--muted'}`}
                >
                  {t('deepCreative.author.decision.' + d.decision)}
                </span>
              }
            >
              {`${d.actionKey.slice(0, 16)} · ${d.selectedTargetIds.join(',')}`}
            </PanelRow>
          ))}
        </PanelSection>
      )}

      <PanelSection
        collapsible={false}
        title={t('deepCreative.author.receiptsTitle')}
        count={view.receipts.length > 0 ? view.receipts.length : undefined}
      >
        {view.receipts.length === 0 && (
          <p className="deep-creative-note">{t('deepCreative.author.noReceipts')}</p>
        )}
        {view.receipts.map((r) => (
          <PanelRow
            compact
            key={r.occurrenceKey}
            icon={<FluentIcon name="document" />}
            description={`${t('deepCreative.author.decisionVersion', { version: r.proposalVersion })} · ${r.occurrenceStatus}`}
            meta={<ReceiptStatusChip status={r.status} t={t} />}
            actions={
              r.outcome?.status === 'applied' && r.outcome.indexObservation.kind !== 'none' ? (
                <Button
                  size="small"
                  icon={<FluentIcon name="refresh" />}
                  disabled={busy}
                  onClick={() => void repairIndex(r.targetId, r.proposalVersion)}
                >
                  {t('deepCreative.author.repairIndex')}
                </Button>
              ) : undefined
            }
          >
            {r.targetId}
          </PanelRow>
        ))}
      </PanelSection>
    </>
  );
}

// ── 子组件（文件内私有；复用既有展示件，不复制实现）──

type SectionTranslator = (key: string, vars?: Record<string, string | number>) => string;

function ReceiptStatusChip({ status, t }: { status: string; t: SectionTranslator }) {
  // occurrence 投影状态 → 既有 chip 族（未知/未终态一律 waiting，不猜结论）。
  const cls =
    status === 'applied'
      ? 'deep-creative-chip--ok'
      : status === 'rejected-conflict'
        ? 'deep-creative-chip--danger'
        : 'deep-creative-chip--waiting';
  const label =
    status === 'applied' || status === 'rejected-conflict'
      ? t('deepCreative.author.outcome.' + status)
      : t('deepCreative.author.outcome.waiting');
  return <span className={`deep-creative-chip ${cls}`}>{label}</span>;
}

function ApplyResultView({
  result,
  t,
  repairDisabled,
  onRepair,
}: {
  result: AuthorApplyResult;
  t: SectionTranslator;
  repairDisabled: boolean;
  onRepair: (targetId: string) => void;
}) {
  const aggregate =
    result.status === 'applied'
      ? { intent: 'success' as const, text: t('deepCreative.author.applyAgg.applied') }
      : result.status === 'partially_applied'
        ? { intent: 'warning' as const, text: t('deepCreative.author.applyAgg.partially_applied') }
        : result.status === 'reconciliation-waiting'
          ? {
              intent: 'warning' as const,
              text: t('deepCreative.author.applyAgg.waiting', { reason: result.reason }),
            }
          : {
              intent: 'error' as const,
              text: t('deepCreative.author.applyAgg.rejected', { reason: result.reason }),
            };
  const outcomes = result.status === 'rejected' ? (result.outcomes ?? []) : result.outcomes;
  return (
    <PanelSection collapsible={false} title={t('deepCreative.author.applyResultTitle')}>
      <AlertBanner intent={aggregate.intent}>
{aggregate.text}
        {result.status === 'applied' && result.replayed
          ? ` ${t('deepCreative.author.replayedNote')}`
          : ''}
</AlertBanner>
      {result.status === 'reconciliation-waiting' && (
        <p className="deep-creative-note">{t('deepCreative.author.waitingNote')}</p>
      )}
      {outcomes.map((o) => (
        <PanelRow
          compact
          key={o.occurrenceKey}
          icon={<FluentIcon name="document" />}
          description={
            o.status === 'rejected-conflict'
              ? o.reason
              : o.status === 'reconciliation-waiting'
                ? o.note
                : Object.entries(o.postHashes)
                    .map(([k, v]) => `${k}: ${(v ?? '').slice(0, 8)}`)
                    .join(' · ')
          }
          meta={<ReceiptStatusChip status={o.status} t={t} />}
          actions={
            o.status === 'applied' && o.indexObservation.kind !== 'none' ? (
              <Button
                size="small"
                icon={<FluentIcon name="refresh" />}
                disabled={repairDisabled}
                onClick={() => onRepair(o.targetId)}
              >
                {t('deepCreative.author.repairIndex')}
              </Button>
            ) : undefined
          }
        >
          {o.targetId}
        </PanelRow>
      ))}
    </PanelSection>
  );
}

/** baseline 描述符 → 人话摘要（如实：版本/短 hash/锁定态/缺省态）。 */
function baselineLabel(target: AuthorApplyTarget, t: SectionTranslator): string {
  switch (target.targetKind) {
    case 'author-profile-note':
      return t('agent.authorProfile.appendCurrent');
    case 'creative-field':
    case 'asset-cards':
      return t('deepCreative.author.baseline.field', {
        version: target.baseline.fieldVersion,
        hash: target.baseline.valueSha256.slice(0, 8),
        locked: target.baseline.locked ? t('deepCreative.author.baseline.locked') : '',
      });
    case 'setting-md':
      return target.baseline.absent
        ? t('deepCreative.author.baseline.absent')
        : t('deepCreative.author.baseline.fileHash', {
            hash: target.baseline.fileSha256.slice(0, 8),
          });
    case 'chapter-candidate':
      return [
        t('deepCreative.author.baseline.yamlMeta', { version: target.baseline.yamlMetaVersion }),
        target.baseline.mdAbsent
          ? t('deepCreative.author.baseline.mdAbsent')
          : t('deepCreative.author.baseline.fileHash', {
              hash: target.baseline.mdFileSha256.slice(0, 8),
            }),
      ].join(' · ');
    case 'story-decision':
      return [
        t('deepCreative.author.baseline.yamlMeta', { version: target.baseline.yamlMetaVersion }),
        t('deepCreative.author.baseline.fileHash', {
          hash: target.baseline.decisionsSha256.slice(0, 8),
        }),
      ].join(' · ');
    case 'overview':
      // MR-6 R6 followup：overview 目标精确基线 = meta 版本 + 观测子集 hash
      //（staging 时作者所见状态；apply 侧 fresh equality 门不变）。
      return [
        t('deepCreative.author.baseline.yamlMeta', { version: target.baseline.metaVersion }),
        t('deepCreative.author.baseline.fileHash', {
          hash: target.baseline.subsetSha256.slice(0, 8),
        }),
      ].join(' · ');
  }
}

function TargetRow({
  target,
  t,
  selected,
  expanded,
  currentFieldValue,
  onToggle,
  onExpand,
  disabled,
}: {
  target: AuthorApplyTarget;
  t: SectionTranslator;
  selected: boolean;
  expanded: boolean;
  /** 结构化 diff 的改前值 = 当前 renderer creativeFields（与 PatchReviewPanel 同源）。 */
  currentFieldValue: unknown;
  onToggle: (checked: boolean) => void;
  onExpand: () => void;
  disabled: boolean;
}) {
  const detailId = useId();
  const fieldLabel =
    target.targetKind === 'author-profile-note'
      ? t('agent.authorProfile.fileName')
      : target.targetKind === 'creative-field'
        ? t(`creative.tabs.${target.targetId}`)
        : target.targetKind === 'overview'
          ? t('deepCreative.author.overviewLabel')
          : target.targetId;
  const kindChip =
    target.targetKind === 'author-profile-note'
      ? t('agent.authorProfile.fileName')
      : t('deepCreative.author.targetKind.' + target.targetKind);
  return (
    <div className="deep-creative-block">
      <Checkbox
        checked={selected}
        onChange={(_, data) => onToggle(data.checked === true)}
        disabled={disabled}
        label={
          <span className="deep-creative-row-desc">
            {fieldLabel}{' '}
            <span className="deep-creative-chip deep-creative-chip--muted">{kindChip}</span>{' '}
            <span className="deep-creative-chip deep-creative-chip--info">
              {baselineLabel(target, t)}
            </span>
            {'outputFieldVersion' in target && (
              <span className="deep-creative-chip deep-creative-chip--muted">
                {t('deepCreative.author.outputVersion', { version: target.outputFieldVersion })}
              </span>
            )}
            {target.targetKind === 'overview' && (
              <span className="deep-creative-chip deep-creative-chip--muted">
                {t('deepCreative.author.outputVersion', { version: target.outputMetaVersion })}
              </span>
            )}{' '}
            <button
              type="button"
              className="patch-review-expand-btn"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onExpand();
              }}
              aria-expanded={expanded}
              aria-controls={expanded ? detailId : undefined}
              title={t('deepCreative.author.toggleDetail')}
              aria-label={t('deepCreative.author.toggleDetail')}
            >
              <FluentIcon
                name="chevronRight"
                className={`deep-creative-chevron--right${expanded ? ' is-open' : ''}`}
              />
            </button>
          </span>
        }
      />
      <CollapseMotion visible={expanded}>
        <div id={detailId} className="deep-creative-collapse-host">
          <div className="patch-review-detail">
            {target.targetKind === 'author-profile-note' ? (
              <p>{target.note}</p>
            ) : target.targetKind === 'overview' ? (
              // MR-6 R6 followup：overview 目标 = 六键子集改写（非 ops diff）——逐键
              // 展示声明的新值；当前值/基线已由 baseline chip 精确披露。
              <div className="patch-review-detail-block">
                <span className="patch-review-detail-label">
                  {t('deepCreative.author.overviewSubset')}
                </span>
                <pre>{prettyPatchData(target.subset)}</pre>
              </div>
            ) : target.targetKind === 'chapter-candidate' ? (
              <div className="patch-review-detail-block">
                <span className="patch-review-detail-label">
                  {t('deepCreative.author.chapterContent')}
                </span>
                <pre>{target.candidate.content}</pre>
              </div>
            ) : (
              target.ops.map((op, idx) => {
                const action =
                  typeof (op as { action?: unknown }).action === 'string'
                    ? (op as { action: string }).action
                    : String(idx);
                const data = (op as { data?: unknown }).data ?? op;
                const structuredField =
                  target.targetKind === 'creative-field' &&
                  (target.targetId === 'outline' || target.targetId === 'episode_outlines') &&
                  action === 'set' &&
                  isStructuredDiffable(target.targetId, data)
                    ? target.targetId
                    : null;
                return (
                  <div key={idx} className="patch-review-detail-block">
                    <span className="patch-review-detail-label">{action}</span>
                    {structuredField !== null ? (
                      <OutlinePatchDiff
                        field={structuredField}
                        before={currentFieldValue}
                        after={data}
                        t={t}
                      />
                    ) : (
                      <pre>{prettyPatchData(data)}</pre>
                    )}
                  </div>
                );
              })
            )}
            {target.targetKind === 'chapter-candidate' &&
              target.storyDecisions !== undefined &&
              target.storyDecisions.length > 0 && (
                <div className="patch-review-detail-block">
                  <span className="patch-review-detail-label">
                    {t('deepCreative.author.storyDecisions')}
                  </span>
                  <pre>{prettyPatchData(target.storyDecisions)}</pre>
                </div>
              )}
          </div>
        </div>
      </CollapseMotion>
    </div>
  );
}
