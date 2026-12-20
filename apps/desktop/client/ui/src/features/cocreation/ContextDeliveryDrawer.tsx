import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, FluentIcon, Select } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { AppDrawer, EmptyState, LoadingState } from '../../shared/components/shells';
import {
  hasRecallPreviewBridge,
  listFinalContextSnapshots,
  type FinalContextSnapshotDto,
} from '../../shared/api/cocreationKernel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectKey } from '../../shared/store/canonicalProjectPath';
import { localizeCocreationError } from './helpers';
import './cocreation.css';

type ContextBlockDeliveryStatusDto = 'selected' | 'compressed' | 'dropped' | 'missing_required';
interface ContextDeliveryBlockReceiptDto {
  readonly blockId: string;
  readonly status: ContextBlockDeliveryStatusDto;
  readonly required: boolean;
  readonly estimatedTokens: number;
  readonly charLength: number;
  readonly reason?: string;
}
interface ContextDeliveryReceiptDto {
  readonly schemaVersion: 1;
  readonly episodeId: string;
  readonly effectiveEpisodeIds: readonly string[];
  readonly totalEstimatedTokens: number;
  readonly selectedCount: number;
  readonly compressedCount: number;
  readonly droppedCount: number;
  readonly missingRequiredCount: number;
  readonly mutedClosureSlots: readonly string[];
  readonly blocks: readonly ContextDeliveryBlockReceiptDto[];
}
type SnapshotWithReceipt = FinalContextSnapshotDto & {
  readonly deliveryReceipt?: ContextDeliveryReceiptDto;
};

const COL_STYLE = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--space-md)',
  padding: 'var(--space-md)',
} as const;
const LIST_STYLE = { display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' } as const;
const ROW_WRAP_STYLE = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 'var(--space-xs)',
} as const;
const CARD_STYLE = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--space-2xs)',
  padding: 'var(--space-sm)',
  borderRadius: 'var(--borderRadiusLarge)',
  border: '1px solid var(--colorNeutralStroke2)',
  background: 'var(--surface-container-low)',
} as const;
const CARD_HEAD_STYLE = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 'var(--space-xs)',
  flexWrap: 'wrap',
} as const;
const META_STYLE = {
  fontSize: 'var(--fontSizeBase200)',
  color: 'var(--colorNeutralForeground3)',
} as const;
const REASON_STYLE = {
  fontSize: 'var(--fontSizeBase200)',
  color: 'var(--colorNeutralForeground2)',
  overflowWrap: 'anywhere',
} as const;

export interface ContextDeliveryDrawerProps {
  open: boolean;
  onClose: () => void;
  projectPath?: string;
  sessionId?: string;
}

const STATUS_BADGE_COLOR: Record<
  ContextBlockDeliveryStatusDto,
  'success' | 'warning' | 'danger' | 'subtle'
> = {
  selected: 'success',
  compressed: 'warning',
  dropped: 'subtle',
  missing_required: 'danger',
};

const KNOWN_BLOCK_LABEL_KEYS: Record<string, string> = {
  chapter_nodes: 'cocreation.delivery.block.chapterNodes',
  spatial_world_sim: 'cocreation.delivery.block.spatialWorldSim',
  writing_rules_contract: 'cocreation.delivery.block.writingRulesContract',
  climax_directive: 'cocreation.delivery.block.climaxDirective',
  active_decisions: 'cocreation.delivery.block.activeDecisions',
};

export function ContextDeliveryDrawer({
  open,
  onClose,
  projectPath: explicitProjectPath,
  sessionId: explicitSessionId,
}: ContextDeliveryDrawerProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const storeProjectPath = useAppStore((s) => s.currentProject?.path ?? '');
  const storeSessionId = useAppStore((s) => s.agentSessionId ?? '');
  const { t } = useI18n(storeLocale);
  const tRef = useRef(t);
  tRef.current = t;

  const projectPath = explicitProjectPath ?? storeProjectPath;
  const sessionId = explicitSessionId ?? storeSessionId;
  const bridgeReady = hasRecallPreviewBridge();

  const [slots, setSlots] = useState<readonly SnapshotWithReceipt[]>([]);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const scopeKey = `${canonicalProjectKey(projectPath) ?? ''}\0${sessionId}`;
  const prevScopeKeyRef = useRef(scopeKey);

  useEffect(() => {
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey;
      reqSeqRef.current += 1;
      setSlots([]);
      setSelectedSeq(null);
      setError(null);
      setLoading(false);
    }
  }, [scopeKey]);

  useEffect(
    () => () => {
      reqSeqRef.current += 1;
    },
    [],
  );

  const loadSnapshots = useCallback(async () => {
    if (!bridgeReady || !projectPath || !sessionId) {
      setSlots([]);
      setSelectedSeq(null);
      setError(null);
      setLoading(false);
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await listFinalContextSnapshots({ sessionId, projectPath });
      if (reqSeqRef.current !== seq) return;
      const list = (res?.slots ?? []) as readonly SnapshotWithReceipt[];
      setSlots(list);
      const latestWithReceipt = [...list].reverse().find((s) => Boolean(s.deliveryReceipt));
      setSelectedSeq((latestWithReceipt ?? list[list.length - 1])?.slotSeq ?? null);
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      setError(localizeCocreationError(err, tRef.current));
    } finally {
      if (reqSeqRef.current === seq) setLoading(false);
    }
  }, [bridgeReady, projectPath, sessionId]);

  useEffect(() => {
    if (open) void loadSnapshots();
  }, [loadSnapshots, open]);

  const activeSlot = useMemo(
    () => slots.find((s) => s.slotSeq === selectedSeq) ?? slots[slots.length - 1] ?? null,
    [selectedSeq, slots],
  );
  const receipt = activeSlot?.deliveryReceipt;

  const blockLabel = (blockId: string) => {
    const key = KNOWN_BLOCK_LABEL_KEYS[blockId];
    return key ? t(key) : blockId;
  };

  return (
    <AppDrawer
      open={open}
      onClose={onClose}
      side="right"
      size="lg"
      modalId="context-delivery-drawer"
      data-testid="context-delivery-drawer"
      iconName="eye"
      title={t('cocreation.delivery.title')}
      subtitle={t('cocreation.delivery.subtitle')}
      headerActions={
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="refresh" />}
          disabled={loading || !bridgeReady || !sessionId}
          aria-label={t('cocreation.delivery.refreshBtn')}
          data-testid="context-delivery-refresh-btn"
          onClick={() => void loadSnapshots()}
        >
          {t('cocreation.delivery.refreshBtn')}
        </Button>
      }
    >
      <div style={COL_STYLE}>
        <InlineNotice intent="info" data-testid="context-delivery-readonly-notice">
          {t('cocreation.delivery.readOnlyNotice')}
        </InlineNotice>

        {error ? (
          <AlertBanner intent="error" compact data-testid="context-delivery-error">
            {error}
          </AlertBanner>
        ) : null}

        {loading ? (
          <LoadingState label={t('cocreation.delivery.loading')} />
        ) : !receipt ? (
          <EmptyState
            decorated={false}
            iconName="eye"
            data-testid="context-delivery-empty"
            title={t('cocreation.delivery.emptyTitle')}
            description={t('cocreation.delivery.emptyDesc')}
          />
        ) : (
          <>
            {slots.length > 1 ? (
              <Select
                size="small"
                aria-label={t('cocreation.delivery.slotSelectAria')}
                data-testid="context-delivery-slot-select"
                value={String(activeSlot?.slotSeq ?? '')}
                onChange={(_, d) => setSelectedSeq(Number(d.value))}
              >
                {slots.map((slot) => (
                  <option key={slot.slotSeq} value={String(slot.slotSeq)}>
                    {t('cocreation.delivery.slotOption', {
                      seq: slot.slotSeq,
                      tokens: slot.totalEstimatedTokens,
                    })}
                  </option>
                ))}
              </Select>
            ) : null}

            <div style={ROW_WRAP_STYLE} data-testid="context-delivery-summary">
              <Badge appearance="tint" size="small" color="informative">
                {t('cocreation.delivery.episodeBadge', {
                  episode: receipt.episodeId || t('cocreation.delivery.episodeFallback'),
                })}
              </Badge>
              <Badge appearance="tint" size="small" color="brand">
                {t('cocreation.delivery.budgetBadge', {
                  tokens: receipt.totalEstimatedTokens,
                  window: activeSlot?.contextWindowTokens ?? 0,
                })}
              </Badge>
              <Badge
                appearance="tint"
                size="small"
                color="success"
                data-testid="delivery-count-selected"
              >
                {t('cocreation.delivery.statusCount.selected', { count: receipt.selectedCount })}
              </Badge>
              <Badge
                appearance="tint"
                size="small"
                color="warning"
                data-testid="delivery-count-compressed"
              >
                {t('cocreation.delivery.statusCount.compressed', {
                  count: receipt.compressedCount,
                })}
              </Badge>
              <Badge
                appearance="tint"
                size="small"
                color="subtle"
                data-testid="delivery-count-dropped"
              >
                {t('cocreation.delivery.statusCount.dropped', { count: receipt.droppedCount })}
              </Badge>
              <Badge
                appearance="tint"
                size="small"
                color={receipt.missingRequiredCount > 0 ? 'danger' : 'subtle'}
                data-testid="delivery-count-missing"
              >
                {t('cocreation.delivery.statusCount.missing_required', {
                  count: receipt.missingRequiredCount,
                })}
              </Badge>
            </div>

            {receipt.mutedClosureSlots.length > 0 ? (
              <InlineNotice intent="warning" data-testid="context-delivery-muted-notice">
                {t('cocreation.delivery.mutedSlotsNotice', {
                  slots: receipt.mutedClosureSlots.join('、'),
                })}
              </InlineNotice>
            ) : null}

            <div style={LIST_STYLE} data-testid="context-delivery-blocks">
              {receipt.blocks.map((block) => (
                <div
                  key={block.blockId}
                  data-testid={`delivery-block-${block.blockId}`}
                  style={CARD_STYLE}
                >
                  <div style={CARD_HEAD_STYLE}>
                    <strong style={{ fontWeight: 600 }}>{blockLabel(block.blockId)}</strong>
                    <Badge appearance="tint" size="small" color={STATUS_BADGE_COLOR[block.status]}>
                      {t(`cocreation.delivery.status.${block.status}`)}
                    </Badge>
                  </div>
                  <div style={META_STYLE}>
                    {t('cocreation.delivery.blockMetrics', {
                      tokens: block.estimatedTokens,
                      chars: block.charLength,
                    })}
                    {block.required ? ` · ${t('cocreation.delivery.requiredTag')}` : ''}
                  </div>
                  {block.reason ? (
                    <Collapsible header={t('cocreation.delivery.reasonToggle')} defaultOpen={false}>
                      <div style={REASON_STYLE}>{block.reason}</div>
                    </Collapsible>
                  ) : null}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </AppDrawer>
  );
}

export default ContextDeliveryDrawer;
