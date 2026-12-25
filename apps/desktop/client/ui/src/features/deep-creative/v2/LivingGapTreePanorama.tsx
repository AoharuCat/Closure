import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  InquiryCanonicalRuling,
  InquiryNodeLifecycleState,
  InquiryNodeView,
  InquiryPathEntry,
  InquiryPathStatus,
  LivingGapTreeNodeProjection,
  LivingGapTreeSnapshot,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import { Badge, Button, FluentIcon, Textarea } from '../../../shared/components/fluent';
import { FieldError, InlineNotice } from '../../../shared/components/feedback';
import { AnimatedMetric } from '../../../shared/components/motion';
import { dispatchDeepCreativeHandoff, resolveRunHandoffTrackMeta } from './deepCreativeHandoff';
import type { HotPlanOpKind } from './HotLimitsAndPlanDrawer';

export interface LivingGapTreePanoramaProps {
  runId: string;
  runTitle: string;
  tree: LivingGapTreeSnapshot | null;
  detailNodes?: readonly InquiryNodeView[];
  detailPaths?: readonly InquiryPathEntry[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  onOpenHotControls: (opts?: { op?: HotPlanOpKind; nodeId?: string }) => void;
  onRefreshTree: () => void;
}

function lifecycleBadgeColor(
  state: InquiryNodeLifecycleState,
): 'success' | 'warning' | 'danger' | 'informative' | 'subtle' {
  switch (state) {
    case 'completed':
      return 'success';
    case 'awaiting_author':
    case 'disposing':
    case 'diverging':
      return 'warning';
    case 'failed':
      return 'danger';
    case 'executing':
    case 'synthesizing':
    case 'followup':
    case 'critiquing':
    case 'filling_gaps':
    case 'deciding':
      return 'informative';
    default:
      return 'subtle';
  }
}

function pathStatusBadgeColor(
  status: InquiryPathStatus,
): 'success' | 'warning' | 'danger' | 'informative' | 'subtle' {
  switch (status) {
    case 'approved':
      return 'success';
    case 'rejected_with_reason':
      return 'danger';
    case 'deferred':
    case 'conceded':
      return 'warning';
    case 'active':
      return 'informative';
    default:
      return 'subtle';
  }
}

function isReopenablePath(status: InquiryPathStatus): boolean {
  return (
    status === 'rejected_with_reason' ||
    status === 'deferred' ||
    status === 'intentionally_blank' ||
    status === 'conceded'
  );
}

export function LivingGapTreePanorama({
  runId,
  runTitle,
  tree,
  detailNodes,
  detailPaths,
  selectedNodeId,
  onSelectNode,
  onOpenHotControls,
  onRefreshTree,
}: LivingGapTreePanoramaProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const diSubmitBranchRuling = useDeepInquiryStore((s) => s.diSubmitBranchRuling);
  const { t } = useI18n(resolvedLocale);

  const [reopeningPathKey, setReopeningPathKey] = useState<string | null>(null);
  const [rebuttalText, setRebuttalText] = useState('');
  const [reopenBusy, setReopenBusy] = useState(false);
  const [reopenError, setReopenError] = useState<string | null>(null);

  const canonicalByNodeId = useMemo(() => {
    const map = new Map<string, InquiryCanonicalRuling>();
    for (const n of detailNodes ?? []) {
      if (n.canonicalRuling) {
        map.set(n.nodeId, n.canonicalRuling);
      }
    }
    return map;
  }, [detailNodes]);

  const depthGroups = useMemo(() => {
    const groups = new Map<number, LivingGapTreeNodeProjection[]>();
    for (const node of tree?.nodes ?? []) {
      const bucket = groups.get(node.realDepth) ?? [];
      bucket.push(node);
      groups.set(node.realDepth, bucket);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a - b);
  }, [tree?.nodes]);

  const paths = tree?.paths ?? detailPaths ?? [];

  const getRunTrackMeta = () => {
    const di = useDeepInquiryStore.getState();
    const matchedRun =
      di.diCurrentDetail?.run?.runId === runId
        ? di.diCurrentDetail.run
        : di.diRuns.find((r) => r.runId === runId);
    return resolveRunHandoffTrackMeta(matchedRun);
  };

  const handlePullNodeToChat = (node: LivingGapTreeNodeProjection) => {
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      runId,
      ...getRunTrackMeta(),
      sourceLabel: node.title,
      prompt: t('deepInquiryPanorama.tree.pullNodePrompt', {
        runTitle,
        nodeTitle: node.title,
        question: node.question,
      }),
    });
  };

  const handlePullPathToChat = (entry: InquiryPathEntry) => {
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      runId,
      ...getRunTrackMeta(),
      sourceLabel: entry.topic,
      prompt: t('deepInquiryPanorama.ledger.pullPathPrompt', {
        topic: entry.topic,
        constraint: entry.authorConstraint ?? entry.reason ?? '-',
      }),
    });
  };

  const handleConfirmReopen = async (entry: InquiryPathEntry) => {
    const rebuttal = rebuttalText.trim();
    if (!rebuttal || reopenBusy) return;
    setReopenBusy(true);
    setReopenError(null);
    try {
      const res = await diSubmitBranchRuling({
        runId,
        pathKey: entry.pathKey,
        ...(entry.nodeId ? { nodeId: entry.nodeId } : {}),
        action: 'reopen',
        rebuttalToReason: rebuttal,
      });
      if (res?.ok) {
        setReopeningPathKey(null);
        setRebuttalText('');
      } else {
        setReopenError(res?.error ?? t('deepCreative.view.loadFailed'));
      }
    } finally {
      setReopenBusy(false);
    }
  };

  return (
    <section className="di-panorama" data-testid="di-living-gap-tree-panorama">
      <header className="di-panorama__header">
        <div className="di-panorama__title-block">
          <div className="di-panorama__title-row">
            <FluentIcon name="branch" />
            <h3 className="di-section-title">{t('deepInquiryPanorama.header.title')}</h3>
            {tree && (
              <Badge appearance="outline" size="small" shape="rounded">
                {t(`deepInquiryPanorama.modes.${tree.executionMode}`)}
              </Badge>
            )}
          </div>
          {tree && (
            <div className="di-panorama__metrics" data-testid="di-panorama-metrics">
              <Badge appearance="tint" size="small" shape="rounded">
                {t('deepInquiryPanorama.header.depthProgress', {
                  current: tree.currentMaxDepthReached,
                  max: tree.limits.maxDepth,
                })}
              </Badge>
              <Badge appearance="outline" size="small" shape="rounded">
                {t('deepInquiryPanorama.header.nodeProgress', {
                  done: tree.completedNodes,
                  total: tree.totalNodes,
                })}
              </Badge>
              {tree.awaitingAuthorNodes > 0 && (
                <Badge appearance="filled" color="warning" size="small" shape="rounded">
                  {t('deepInquiryPanorama.header.awaitingBadge', {
                    count: tree.awaitingAuthorNodes,
                  })}
                </Badge>
              )}
            </div>
          )}
        </div>

        <div className="di-panorama__toolbar-actions">
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="settings" />}
            data-testid="di-open-hot-controls-btn"
            onClick={() => onOpenHotControls()}
          >
            {t('deepInquiryPanorama.header.hotControlsBtn')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="refresh" />}
            aria-label={t('deepInquiryPanorama.header.refreshTreeBtn')}
            title={t('deepInquiryPanorama.header.refreshTreeBtn')}
            onClick={onRefreshTree}
          />
        </div>
      </header>

      {depthGroups.length === 0 ? (
        <InlineNotice intent="neutral">{t('deepInquiryPanorama.tree.emptyTree')}</InlineNotice>
      ) : (
        <div className="di-panorama__lanes" data-testid="di-panorama-depth-lanes">
          {depthGroups.map(([depth, laneNodes]) => (
            <div key={depth} className="di-panorama__lane" data-panorama-depth={depth}>
              <div className="di-panorama__lane-head">
                <span className="di-panorama__lane-title">
                  {t('deepInquiryPanorama.tree.depthGroupTitle', { depth })}
                </span>
                <Badge appearance="outline" size="small">
                  <AnimatedMetric value={laneNodes.length} format={{ useGrouping: false }} />
                </Badge>
              </div>

              <div className="di-panorama__lane-grid">
                {laneNodes.map((node) => {
                  const selected = selectedNodeId === node.nodeId;
                  const canonical = canonicalByNodeId.get(node.nodeId);
                  const isJoin = node.nodeKind === 'join' || node.parentNodeIds.length > 1;
                  return (
                    <article
                      key={node.nodeId}
                      className={`di-panorama-node${selected ? ' is-selected' : ''}${node.lifecycleState === 'awaiting_author' ? ' is-awaiting' : ''}`}
                      data-panorama-node-id={node.nodeId}
                      data-lifecycle-state={node.lifecycleState}
                    >
                      <div className="di-panorama-node__top">
                        <Badge
                          appearance="tint"
                          color={lifecycleBadgeColor(node.lifecycleState)}
                          size="small"
                          shape="rounded"
                        >
                          {t(`deepInquiryPanorama.lifecycle.${node.lifecycleState}`)}
                        </Badge>
                        {isJoin && (
                          <Badge
                            appearance="outline"
                            color="informative"
                            size="small"
                            shape="rounded"
                            data-testid={`di-node-join-badge-${node.nodeId}`}
                          >
                            {t('deepInquiryPanorama.tree.joinBadge', {
                              count: Math.max(2, node.parentNodeIds.length),
                            })}
                          </Badge>
                        )}
                        {canonical && (
                          <Badge
                            appearance="tint"
                            color="success"
                            size="small"
                            shape="rounded"
                            data-testid={`di-node-canonical-badge-${node.nodeId}`}
                          >
                            {t('deepInquiryPanorama.tree.canonicalLockedBadge')}
                          </Badge>
                        )}
                      </div>

                      <Button
                        appearance="transparent"
                        size="small"
                        className="di-panorama-node__title-btn"
                        onClick={() => onSelectNode(node.nodeId)}
                      >
                        <span className="di-panorama-node__title">{node.title}</span>
                      </Button>

                      <p className="di-panorama-node__question">{node.question}</p>

                      {canonical?.authorConstraints && canonical.authorConstraints.length > 0 && (
                        <div className="di-panorama-node__constraint">
                          <strong>{t('deepInquiryPanorama.ledger.constraintLabel')}:</strong>{' '}
                          <span>{canonical.authorConstraints.join('; ')}</span>
                        </div>
                      )}

                      <footer className="di-panorama-node__foot">
                        <span className="di-muted-hint">
                          {t(`deepInquiryPanorama.nodeKinds.${node.nodeKind}`)} ·{' '}
                          {t('deepInquiryPanorama.tree.cardsProgress', {
                            done: node.completedCardCount,
                            total: node.totalCardCount,
                          })}
                        </span>

                        <div className="di-panorama-node__actions">
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<FluentIcon name="chat" />}
                            data-testid={`di-node-pull-chat-${node.nodeId}`}
                            onClick={() => handlePullNodeToChat(node)}
                          >
                            {t('deepInquiryPanorama.header.pullToChatBtn')}
                          </Button>
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<FluentIcon name="add" />}
                            data-testid={`di-node-add-card-${node.nodeId}`}
                            onClick={() =>
                              onOpenHotControls({ op: 'add_card', nodeId: node.nodeId })
                            }
                          >
                            {t('deepInquiryPanorama.tree.quickAddCardBtn')}
                          </Button>
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<FluentIcon name="delete" />}
                            data-testid={`di-node-prune-${node.nodeId}`}
                            onClick={() =>
                              onOpenHotControls({ op: 'prune_branch', nodeId: node.nodeId })
                            }
                          >
                            {t('deepInquiryPanorama.tree.quickPruneBtn')}
                          </Button>
                        </div>
                      </footer>
                    </article>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <section className="di-paths-ledger" data-testid="di-paths-ledger">
        <div className="di-paths-ledger__head">
          <h4 className="di-section-title">{t('deepInquiryPanorama.ledger.title')}</h4>
          {paths.length > 0 && (
            <Badge appearance="outline" size="small">
              <AnimatedMetric value={paths.length} format={{ useGrouping: false }} />
            </Badge>
          )}
        </div>

        {paths.length === 0 ? (
          <p className="di-muted-hint">{t('deepInquiryPanorama.ledger.empty')}</p>
        ) : (
          <div className="di-paths-ledger__list">
            {paths.map((entry) => {
              const isReopening = reopeningPathKey === entry.pathKey;
              return (
                <article
                  key={entry.pathKey}
                  className="di-path-entry"
                  data-path-key={entry.pathKey}
                  data-path-status={entry.status}
                >
                  <div className="di-path-entry__head">
                    <Badge
                      appearance="tint"
                      color={pathStatusBadgeColor(entry.status)}
                      size="small"
                      shape="rounded"
                    >
                      {t(`deepInquiryPanorama.ledger.status_${entry.status}`)}
                    </Badge>
                    <strong className="di-path-entry__topic">{entry.topic}</strong>
                  </div>

                  {entry.reason && (
                    <div className="di-path-entry__meta">
                      <strong>{t('deepInquiryPanorama.ledger.reasonLabel')}:</strong>{' '}
                      <span>{entry.reason}</span>
                    </div>
                  )}
                  {entry.authorConstraint && (
                    <div className="di-path-entry__meta">
                      <strong>{t('deepInquiryPanorama.ledger.constraintLabel')}:</strong>{' '}
                      <span>{entry.authorConstraint}</span>
                    </div>
                  )}

                  {isReopening && (
                    <div className="di-path-entry__reopen-box">
                      <Textarea
                        rows={2}
                        value={rebuttalText}
                        onChange={(_, d) => setRebuttalText(d.value)}
                        placeholder={t('deepInquiryPanorama.ledger.reopenPlaceholder')}
                        data-testid={`di-path-reopen-input-${entry.pathKey}`}
                      />
                      {reopenError && <FieldError>{reopenError}</FieldError>}
                      <div className="di-path-entry__actions">
                        <Button
                          size="small"
                          appearance="primary"
                          disabled={reopenBusy || !rebuttalText.trim()}
                          data-testid={`di-path-reopen-confirm-${entry.pathKey}`}
                          onClick={() => void handleConfirmReopen(entry)}
                        >
                          {t('deepInquiryPanorama.ledger.reopenSubmitBtn')}
                        </Button>
                        <Button
                          size="small"
                          appearance="subtle"
                          disabled={reopenBusy}
                          onClick={() => {
                            setReopeningPathKey(null);
                            setRebuttalText('');
                            setReopenError(null);
                          }}
                        >
                          {t('deepInquiryPanorama.ledger.reopenCancelBtn')}
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="di-path-entry__actions">
                    {isReopenablePath(entry.status) && !isReopening && (
                      <Button
                        size="small"
                        appearance="secondary"
                        icon={<FluentIcon name="refresh" />}
                        data-testid={`di-path-reopen-btn-${entry.pathKey}`}
                        onClick={() => {
                          setReopeningPathKey(entry.pathKey);
                          setRebuttalText('');
                          setReopenError(null);
                        }}
                      >
                        {t('deepInquiryPanorama.ledger.reopenBtn')}
                      </Button>
                    )}
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="chat" />}
                      data-testid={`di-path-pull-chat-${entry.pathKey}`}
                      onClick={() => handlePullPathToChat(entry)}
                    >
                      {t('deepInquiryPanorama.header.pullToChatBtn')}
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}
