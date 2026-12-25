import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  DramaticDiscrepancy,
  WorldDisplayOrigin,
  WorldSimV2OverrideAction,
} from '@closure/shared-contracts';
import {
  Button,
  DangerButton,
  Field,
  FluentIcon,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
} from '../../shared/components/fluent';
import { DetailPane } from '../../shared/components/detail-pane';
import { PanelSection } from '../../shared/components/panel';
import type {
  AuthoredEdgePatch,
  GraphCommandController,
  GraphCommandSnapshot,
  GraphEdge,
  GraphEvidence,
  QualifiedGraphResult,
} from './domain/types';
import {
  normalizeEdgeDraft,
  resolveDiscrepancyBadge,
  type DualTrackEnrichedEdge,
} from './GraphViewState';
import type { GraphNavigationPort, GraphTranslator } from './uiTypes';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

const EMPTY: GraphCommandSnapshot = { operations: [], layouts: [] };
const emptySnapshot = () => EMPTY;
const historyIcon = <FluentIcon name="history" />;
const emptySubscribe = () => () => {};
export interface RelationshipDetailProps {
  edge: GraphEdge;
  result: QualifiedGraphResult;
  commands?: GraphCommandController;
  navigation: GraphNavigationPort;
  t: GraphTranslator;
  draft: AuthoredEdgePatch;
  onDraft(value: AuthoredEdgePatch): void;
  onSubmit(operationId: string, patch: AuthoredEdgePatch): void;
  onSubmissionResult(operationId: string, status: string): void;
  canRetainDraft: boolean;
  onClose(): void;
  onRefresh(): Promise<void>;
  newOperationId(): string;
  /** Wave 9A：可选明暗对照背离载荷（未传时自动回读 edge.dramaticDiscrepancy）。 */
  discrepancy?: DramaticDiscrepancy;
  /** Wave 9A：视野角色名称（用于渲染「〈某角色所知〉」下栏标题）。 */
  observerName?: string;
  /** Wave 9A：只读来源微标（derived / amendment / undercurrent）。 */
  displayOrigin?: WorldDisplayOrigin;
  /** Wave 9A：对暗流来源边提供「延后/忽略关联暗流」处置回调。 */
  onDeferOrIgnoreUndercurrent?: (action: WorldSimV2OverrideAction) => void;
}

export function RelationshipDetail({
  edge,
  result,
  commands,
  navigation,
  t,
  draft,
  onDraft,
  onSubmit,
  onSubmissionResult,
  canRetainDraft,
  onClose,
  onRefresh,
  newOperationId,
  discrepancy: discrepancyProp,
  observerName,
  displayOrigin: displayOriginProp,
  onDeferOrIgnoreUndercurrent,
}: RelationshipDetailProps) {
  const [width, setWidth] = useState(360);
  const [tab, setTab] = useState<'evidence' | 'edit'>('evidence');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const alive = useRef(true);
  const navigationAbort = useRef(new AbortController());
  const snapshot = useSyncExternalStore(
    commands?.subscribe ?? emptySubscribe,
    commands?.getSnapshot ?? emptySnapshot,
    emptySnapshot,
  );
  const operations = snapshot.operations.filter(
    (item) => item.projectId === result.context.projectId,
  );
  const unresolved = operations.find(
    (item) => item.status === 'unknown' || item.status === 'pending',
  );
  const normalized = useMemo(() => normalizeEdgeDraft(edge, draft), [edge, draft]);
  const dirty = Object.keys(normalized).length > 0;
  const draftLabel = 'label' in draft ? (draft.label ?? '') : (edge.label ?? '');
  const draftStrength = 'strength' in draft ? (draft.strength ?? '') : (edge.strength ?? '');
  const draftActuality = draft.actuality ?? edge.actuality;
  const canEdit =
    edge.domain === 'authored' &&
    result.context.mode === 'authored' &&
    !edge.locked &&
    Boolean(commands) &&
    canRetainDraft;
  const canDelete =
    edge.domain === 'authored' &&
    result.context.mode === 'authored' &&
    !edge.locked &&
    Boolean(commands);
  const name = (id: string) => result.nodes.find((node) => node.id === id)?.label ?? id;
  useEffect(() => {
    alive.current = true;
    navigationAbort.current = new AbortController();
    return () => {
      alive.current = false;
      navigationAbort.current.abort();
    };
  }, []);

  const openEvidence = async (evidence: GraphEvidence) => {
    if (
      !evidence.navigationRef ||
      !['current', 'historical'].includes(evidence.status) ||
      sourceBusy
    )
      return;
    setSourceBusy(true);
    setNotice(null);
    try {
      const outcome = await navigation.openEvidence(result.context, evidence, {
        signal: navigationAbort.current.signal,
      });
      if (alive.current && outcome !== 'opened')
        setNotice(outcome === 'stale' ? 'sourceStale' : 'sourceUnavailable');
    } catch {
      if (alive.current) setNotice('sourceUnavailable');
    } finally {
      if (alive.current) setSourceBusy(false);
    }
  };
  useEffect(() => {
    if (JSON.stringify(normalized) !== JSON.stringify(draft)) onDraft(normalized);
  }, [normalized, draft, onDraft]);
  const editDraft = (value: AuthoredEdgePatch) => {
    onDraft(normalizeEdgeDraft(edge, value));
    setNotice(null);
  };
  const save = async () => {
    if (!commands || !canEdit || !dirty || busy || unresolved) return;
    setBusy(true);
    setNotice(null);
    try {
      const operationId = newOperationId();
      onSubmit(operationId, normalized);
      const outcome = await commands.execute({
        operationId,
        context: result.context,
        expectedSemanticRevision: result.context.semanticRevision,
        authority: { kind: 'user', actionId: operationId },
        delta: { op: 'update-edge', edgeId: edge.id, patch: normalized },
      });
      onSubmissionResult(operationId, outcome.status);
      if (
        alive.current &&
        !commands.getSnapshot().operations.some((item) => item.operationId === operationId)
      )
        setNotice(
          outcome.status === 'applied'
            ? 'saved'
            : outcome.status === 'unknown'
              ? 'unknownResult'
              : outcome.status,
        );
    } catch {
      if (alive.current) setNotice('saveFailed');
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const remove = async () => {
    if (!commands || !canDelete || !confirmDelete || busy || unresolved) return;
    setBusy(true);
    setNotice(null);
    try {
      const operationId = newOperationId();
      const outcome = await commands.execute({
        operationId,
        context: result.context,
        expectedSemanticRevision: result.context.semanticRevision,
        authority: { kind: 'user', actionId: operationId },
        delta: { op: 'remove-edge', edgeId: edge.id },
      });
      if (
        alive.current &&
        !commands.getSnapshot().operations.some((item) => item.operationId === operationId)
      )
        setNotice(
          outcome.status === 'applied'
            ? 'saved'
            : outcome.status === 'unknown'
              ? 'unknownResult'
              : outcome.status,
        );
    } catch {
      if (alive.current) setNotice('saveFailed');
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const enrichedEdge = edge as DualTrackEnrichedEdge;
  const activeDiscrepancy = discrepancyProp ?? enrichedEdge.dramaticDiscrepancy;
  const resolvedOrigin: WorldDisplayOrigin | undefined =
    displayOriginProp ?? enrichedEdge.displayOrigin;
  const showContrastCard = Boolean(activeDiscrepancy || resolvedOrigin === 'undercurrent');
  const observerLabel = t('divergence.observerBeliefLabel', {
    name: observerName ?? t('divergence.observerDefault'),
  });
  const deferLabel = t('divergence.deferRelated');

  const headingText = edge.label || t(`relation.${edge.relationType}`);

  return (
    <DetailPane
      open
      onClose={onClose}
      label={t('details')}
      closeLabel={t('close')}
      resizeLabel={t('resize')}
      width={width}
      onResize={(delta) => setWidth((current) => Math.max(320, Math.min(520, current + delta)))}
      title={
        <h2 className="closure-character-graph__detail-title" title={headingText}>
          {headingText}
        </h2>
      }
      meta={t('endpoint', { from: name(edge.from), to: name(edge.to) })}
      tabs={[
        { value: 'evidence', label: t('evidence') },
        { value: 'edit', label: t('edit') },
      ]}
      selectedTab={tab}
      onTabSelect={setTab}
      tabsLabel={t('details')}
    >
      {notice && <AlertBanner intent="info">{t(notice)}</AlertBanner>}
      {tab === 'evidence' ? (
        <>
          {showContrastCard && (
            <section
              className="closure-character-graph__contrast-card"
              aria-label={t('divergence.contrastTitle')}
              data-relationship-contrast-card="true"
            >
              <div className="closure-character-graph__contrast-head">
                <span className="closure-character-graph__contrast-title">
                  {t('divergence.contrastTitle')}
                </span>
                {activeDiscrepancy && (
                  <span
                    className={`closure-character-graph__discrepancy-badge is-${activeDiscrepancy.kind}`}
                    data-discrepancy-kind={activeDiscrepancy.kind}
                  >
                    {resolveDiscrepancyBadge(activeDiscrepancy.kind, t)}
                  </span>
                )}
                {resolvedOrigin === 'undercurrent' && (
                  <span className="closure-character-graph__origin-pill is-undercurrent">
                    {t('divergence.undercurrentOrigin')}
                  </span>
                )}
              </div>
              <div className="closure-character-graph__contrast-row is-actual">
                <div className="closure-character-graph__contrast-label">
                  {t('divergence.actualRealityLabel')}
                </div>
                <p className="closure-character-graph__contrast-text">
                  {activeDiscrepancy?.actualRelationSummary ??
                    edge.label ??
                    t(`relation.${edge.relationType}`)}
                </p>
              </div>
              {activeDiscrepancy && (
                <div className="closure-character-graph__contrast-row is-belief">
                  <div className="closure-character-graph__contrast-label">{observerLabel}</div>
                  <p className="closure-character-graph__contrast-text">
                    {activeDiscrepancy.perceivedRelationSummary}
                  </p>
                </div>
              )}
              {resolvedOrigin === 'undercurrent' && onDeferOrIgnoreUndercurrent && (
                <div className="closure-character-graph__contrast-foot">
                  <Menu>
                    <MenuTrigger disableButtonEnhancement>
                      <Button size="small" appearance="subtle" icon={historyIcon}>
                        {deferLabel}
                      </Button>
                    </MenuTrigger>
                    <MenuPopover>
                      <MenuList>
                        <MenuItem
                          icon={historyIcon}
                          onClick={() => onDeferOrIgnoreUndercurrent('defer')}
                        >
                          {deferLabel}
                        </MenuItem>
                        <MenuDivider />
                        <MenuItem onClick={() => onDeferOrIgnoreUndercurrent('ignore')}>
                          {t('cancel')}
                        </MenuItem>
                      </MenuList>
                    </MenuPopover>
                  </Menu>
                </div>
              )}
            </section>
          )}
          <p>
            {t('detailPair', {
              first: t(`domain.${edge.domain}`),
              second: t(`actualities.${edge.actuality}`),
            })}
          </p>
          <p>{t(`evidenceState.${edge.evidenceState}`)}</p>
          <dl className="closure-character-graph__facts">
            <dt>{t('strength')}</dt>
            <dd>{edge.strength ?? t('unset')}</dd>
            <dt>{t('polarity')}</dt>
            <dd>{edge.polarity ? t(`polarities.${edge.polarity}`) : t('unknown')}</dd>
            <dt>{t('visibility')}</dt>
            <dd>{edge.visibility ? t(`visibilities.${edge.visibility}`) : t('unknown')}</dd>
          </dl>
          {edge.evidence.length === 0 && <p>{t('noEvidence')}</p>}
          {edge.evidence.map((evidence) => (
            <PanelSection key={evidence.id} title={evidence.sourceRef} defaultOpen>
              <p>
                {t('detailPair', {
                  first: t(`sourceRole.${evidence.role}`),
                  second: t(`sourceStatus.${evidence.status}`),
                })}
              </p>
              {evidence.excerpt && <blockquote>{evidence.excerpt}</blockquote>}
              {evidence.reason && <p>{evidence.reason}</p>}
              {!evidence.navigationRef && <p>{t('sourceUnavailable')}</p>}
              <p className="closure-character-graph__hint">{evidence.sourceRevision}</p>
              <Button
                size="small"
                disabled={
                  sourceBusy ||
                  !evidence.navigationRef ||
                  !['current', 'historical'].includes(evidence.status)
                }
                onClick={() => {
                  void openEvidence(evidence);
                }}
              >
                {t(evidence.status === 'historical' ? 'openHistoricalSource' : 'openSource')}
              </Button>
            </PanelSection>
          ))}
          <PanelSection title={t('history')} defaultOpen={false}>
            {edge.change ? (
              <>
                <p>{t(`change.${edge.change.kind}`)}</p>
                <p>{edge.change.reason}</p>
              </>
            ) : (
              <p>{t('noHistory')}</p>
            )}
          </PanelSection>
        </>
      ) : (
        <>
          {!canRetainDraft && <p>{t('draftCapacity')}</p>}
          {!canEdit && (
            <p>
              {t(
                edge.locked
                  ? 'locked'
                  : edge.domain !== 'authored'
                    ? 'readOnly'
                    : 'writeUnavailable',
              )}
            </p>
          )}
          <Field label={t('label')}>
            <Input
              value={draftLabel}
              maxLength={2048}
              disabled={!canEdit || busy || Boolean(unresolved)}
              onChange={(_, data) => {
                editDraft({ ...draft, label: data.value || null });
              }}
            />
          </Field>
          <Field label={t('actuality')}>
            <Select
              value={draftActuality}
              disabled={!canEdit || busy || Boolean(unresolved)}
              onChange={(_, data) => {
                if (data.value === 'established' || data.value === 'planned')
                  editDraft({ ...draft, actuality: data.value });
                else if (data.value === 'unknown' && edge.actuality === 'unknown') {
                  const next = { ...draft };
                  delete next.actuality;
                  editDraft(next);
                }
              }}
            >
              {edge.actuality === 'unknown' && <option value="unknown">{t('unknown')}</option>}
              <option value="established">{t('actualities.established')}</option>
              <option value="planned">{t('actualities.planned')}</option>
            </Select>
          </Field>
          <Field label={t('strength')}>
            <Input
              type="number"
              min={0}
              max={10}
              step={1}
              value={String(draftStrength)}
              placeholder={t('unset')}
              disabled={!canEdit || busy || Boolean(unresolved)}
              onChange={(_, data) => {
                if (!data.value) editDraft({ ...draft, strength: null });
                else if (
                  Number.isFinite(Number(data.value)) &&
                  Number(data.value) >= 0 &&
                  Number(data.value) <= 10
                )
                  editDraft({ ...draft, strength: Number(data.value) });
              }}
            />
          </Field>
          {dirty && (
            <InlineNotice intent="neutral" compact animated={false} role="status">
              {t('draft')}
            </InlineNotice>
          )}
          {unresolved && (
            <InlineNotice intent="neutral" compact animated={false} role="status">
              {t(unresolved.status === 'pending' ? 'saving' : 'unknownResult')}
            </InlineNotice>
          )}
          <div className="closure-character-graph__actions">
            <Button
              appearance="primary"
              disabled={!canEdit || !dirty || busy || Boolean(unresolved)}
              onClick={() => void save()}
            >
              {t('save')}
            </Button>
            <Button
              disabled={!dirty || busy || Boolean(unresolved)}
              onClick={() => {
                onDraft({});
                setNotice(null);
              }}
            >
              {t('discard')}
            </Button>
            <Button
              disabled={busy || unresolved?.status === 'pending'}
              onClick={() => void onRefresh()}
            >
              {t('refreshBeforeWrite')}
            </Button>
          </div>
          {canDelete && (
            <PanelSection title={t('deleteRelationship')} defaultOpen={false}>
              <p>{t('deleteRelationshipExplanation')}</p>
              {confirmDelete ? (
                <div role="group" aria-label={t('confirmDeleteRelationship')}>
                  <p>{t('confirmDeleteRelationship')}</p>
                  <div className="closure-character-graph__actions">
                    <DangerButton
                      disabled={busy || Boolean(unresolved)}
                      onClick={() => void remove()}
                    >
                      {t('confirmDeleteRelationship')}
                    </DangerButton>
                    <Button disabled={busy} onClick={() => setConfirmDelete(false)}>
                      {t('cancel')}
                    </Button>
                  </div>
                </div>
              ) : (
                <DangerButton
                  disabled={busy || Boolean(unresolved)}
                  onClick={() => setConfirmDelete(true)}
                >
                  {t('deleteRelationship')}
                </DangerButton>
              )}
            </PanelSection>
          )}
        </>
      )}
    </DetailPane>
  );
}
