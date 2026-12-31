import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  EpisodeOutline,
  StoryDecision,
  StoryDecisionAction,
  StoryDecisionStatus,
} from '@closure/shared-contracts/renderer';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
} from '../../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../../shared/components/feedback';
import { callDesktopOptional } from '../../../shared/api/callDesktop';
import { creativeFieldsApi } from '../../../shared/api/creativeFields';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { randomUUID } from '../../../shared/util/id';
import { notifySandboxReadonly } from '../../tour/sandboxGuard';
import { readDecisionsFromDoc } from './arcsDecisionsModel';
import { formatChapterLabel } from './promiseLedgerModel';

type DecisionFilter = 'all' | StoryDecisionStatus;

export interface StoryDecisionsSectionProps {
  allowAdult: boolean;
  resolvedLocale: string;
  episodes: readonly EpisodeOutline[];
  creatingAdr: boolean;
  onCloseCreate: () => void;
  onDecisionsCountChange?: (count: number) => void;
}

export function StoryDecisionsSection({
  allowAdult,
  resolvedLocale,
  episodes,
  creatingAdr,
  onCloseCreate,
  onDecisionsCountChange,
}: StoryDecisionsSectionProps) {
  const { tOr } = useI18n(resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const projectPath = currentProject?.path ?? '';
  const isSandboxShowcase = Boolean(currentProject?.isSandboxShowcase);

  const [decisionFilter, setDecisionFilter] = useState<DecisionFilter>('all');
  const [decisions, setDecisions] = useState<StoryDecision[]>(() =>
    readDecisionsFromDoc(currentProject, allowAdult),
  );
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [adrDraft, setAdrDraft] = useState({
    summary: '',
    reason: '',
    risk: '',
    alternatives: '',
    epId: '',
  });

  const loadDecisions = useCallback(async () => {
    if (!projectPath) {
      const next = readDecisionsFromDoc(currentProject, allowAdult);
      setDecisions(next);
      onDecisionsCountChange?.(next.length);
      return;
    }
    try {
      const doc = await callDesktopOptional('project', 'loadProjectDocument', projectPath);
      const next = readDecisionsFromDoc(doc ?? currentProject, allowAdult);
      setDecisions(next);
      onDecisionsCountChange?.(next.length);
    } catch {
      const next = readDecisionsFromDoc(currentProject, allowAdult);
      setDecisions(next);
      onDecisionsCountChange?.(next.length);
    }
  }, [projectPath, currentProject, allowAdult, onDecisionsCountChange]);

  useEffect(() => {
    void loadDecisions();
  }, [loadDecisions]);

  const openCount = useMemo(() => decisions.filter((d) => d.status === 'open').length, [decisions]);
  const visibleDecisions = useMemo(
    () => decisions.filter((d) => decisionFilter === 'all' || d.status === decisionFilter),
    [decisions, decisionFilter],
  );

  const applyAdrActions = async (actions: StoryDecisionAction[], nextList: StoryDecision[]) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return false;
    }
    const api = creativeFieldsApi();
    if (!projectPath || !api?.applyAgentFieldPatch) {
      setDecisions(nextList);
      onDecisionsCountChange?.(nextList.length);
      setDecisionError(
        tOr(
          'structure.v3.adr.bridgeUnavailable',
          '当前环境未连接主进程落盘通道，已在本地预览变更。',
        ),
      );
      return false;
    }
    setDecisionBusy(true);
    setDecisionError(null);
    try {
      await api.applyAgentFieldPatch(projectPath, {
        runId: `structure-adr-${Date.now()}`,
        createdAt: new Date().toISOString(),
        patches: [
          {
            field: 'story_decisions' as never,
            action: 'set',
            data: { actions, force: true },
            fieldVersion: 0,
            generatedBy: 'structure_tab4_adr',
          },
        ],
      });
      setDecisions(nextList);
      onDecisionsCountChange?.(nextList.length);
      await loadDecisions();
      return true;
    } catch (err) {
      setDecisionError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setDecisionBusy(false);
    }
  };

  const handleCreateAdr = async () => {
    const summary = adrDraft.summary.trim();
    if (!summary) return;
    const id = `dec-${randomUUID()}`;
    const alternatives = adrDraft.alternatives
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const reason = adrDraft.reason.trim() || summary;
    const risk =
      adrDraft.risk.trim() || tOr('structure.v3.adr.defaultRisk', '待评估对后续章节的影响');
    const draft = {
      id,
      summary,
      reason,
      alternatives,
      risk,
      status: 'open' as const,
      source: 'user' as const,
      ...(adrDraft.epId ? { relatedEpisodeId: adrDraft.epId } : {}),
    };
    const ok = await applyAdrActions(
      [{ op: 'register', decision: draft }],
      [{ ...draft, createdAt: new Date().toISOString() }, ...decisions],
    );
    if (ok) {
      setAdrDraft({ summary: '', reason: '', risk: '', alternatives: '', epId: '' });
      onCloseCreate();
    }
  };

  const handleDecide = (d: StoryDecision) =>
    applyAdrActions(
      [
        {
          op: 'register',
          decision: {
            id: d.id,
            summary: d.summary,
            reason: d.reason,
            alternatives: d.alternatives ?? [],
            risk: d.risk,
            status: 'decided',
            source: 'user',
            ...(d.relatedEpisodeId ? { relatedEpisodeId: d.relatedEpisodeId } : {}),
          },
        },
      ],
      decisions.map((x) => (x.id === d.id ? { ...x, status: 'decided' as const } : x)),
    );

  const handleDrop = (d: StoryDecision, reasonText: string) =>
    applyAdrActions(
      [{ op: 'drop', id: d.id, reason: reasonText }],
      decisions.map((x) =>
        x.id === d.id ? { ...x, status: 'dropped' as const, dropReason: reasonText } : x,
      ),
    );

  const episodeLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ep of episodes) {
      if (ep?.id) map.set(ep.id, formatChapterLabel(ep.index, tOr));
    }
    return map;
  }, [episodes, tOr]);

  const stLabel = (st: DecisionFilter) =>
    st === 'all'
      ? tOr('structure.v3.adr.filterAll', '全部')
      : st === 'open'
        ? tOr('structure.v3.adr.stOpen', '未拍板')
        : st === 'decided'
          ? tOr('structure.v3.adr.stDecided', '已拍板')
          : st === 'superseded'
            ? tOr('structure.v3.adr.stSuperseded', '已取代')
            : tOr('structure.v3.adr.stDropped', '已作废/关闭');

  return (
    <div className="pa-section-card" data-testid="story-decisions-section">
      <div className="pa-section-head">
        <div className="pa-section-title-row">
          <FluentIcon name="review" />
          <span className="pa-section-title">
            {tOr('structure.v3.adr.cardTitle', '创作决策台账（ADR）')}
          </span>
          {openCount > 0 && (
            <Badge
              appearance="tint"
              color="warning"
              size="small"
              className="pa-badge-sm pa-tabular"
            >
              {tOr('structure.v3.adr.openCount', '{n} 项未拍板', { n: openCount })}
            </Badge>
          )}
        </div>
        <div className="pa-stat-chips">
          {(['all', 'open', 'decided', 'superseded', 'dropped'] as const).map((st) => (
            <Button
              key={st}
              size="small"
              appearance="outline"
              aria-pressed={decisionFilter === st}
              className={`pa-stat-chip${decisionFilter === st ? ' pa-stat-chip--active' : ''}`}
              onClick={() => setDecisionFilter(st)}
            >
              {stLabel(st)}
            </Button>
          ))}
        </div>
      </div>

      {openCount > 0 && (
        <div className="pa-notice-pad">
          <InlineNotice intent="warning">
            {tOr(
              'structure.v3.adr.openBlocksPreWrite',
              '存在 {n} 项未拍板创作决策，写前就绪检查将拦写，请及时拍板或作废/关闭。',
              { n: openCount },
            )}
          </InlineNotice>
        </div>
      )}
      {decisionError && (
        <div className="pa-notice-pad">
          <AlertBanner intent="error">{decisionError}</AlertBanner>
        </div>
      )}

      {creatingAdr && (
        <div className="pa-editor-card pa-editor-card--inset" data-testid="adr-create-form">
          <div className="pa-form-grid">
            <Field label={tOr('structure.v3.adr.fieldSummary', '决策摘要')} required>
              <Input
                size="small"
                value={adrDraft.summary}
                onChange={(_, d) => setAdrDraft({ ...adrDraft, summary: d.value })}
              />
            </Field>
            <Field label={tOr('structure.v3.adr.fieldRisk', '影响与风险')}>
              <Input
                size="small"
                value={adrDraft.risk}
                onChange={(_, d) => setAdrDraft({ ...adrDraft, risk: d.value })}
              />
            </Field>
            <Field label={tOr('structure.v3.adr.fieldEpisode', '关联章节')}>
              <Select
                size="small"
                value={adrDraft.epId}
                onChange={(_, d) => setAdrDraft({ ...adrDraft, epId: d.value })}
              >
                <option value="">{tOr('structure.v3.adr.globalScope', '全书全局')}</option>
                {episodes.map((ep) => (
                  <option key={ep.id} value={ep.id}>
                    {`${formatChapterLabel(ep.index, tOr)} ${ep.title ?? ''}`.trim()}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={tOr('structure.v3.adr.fieldAlternatives', '备选方案（逗号分隔）')}>
              <Input
                size="small"
                value={adrDraft.alternatives}
                onChange={(_, d) => setAdrDraft({ ...adrDraft, alternatives: d.value })}
              />
            </Field>
          </div>
          <Field label={tOr('structure.v3.adr.fieldReason', '创作意图与理由')}>
            <Textarea
              size="small"
              rows={2}
              value={adrDraft.reason}
              onChange={(_, d) => setAdrDraft({ ...adrDraft, reason: d.value })}
            />
          </Field>
          <div className="pa-editor-actions">
            <Button size="small" appearance="subtle" onClick={onCloseCreate}>
              {tOr('structure.v3.common.cancel', '取消')}
            </Button>
            <Button
              size="small"
              appearance="primary"
              disabled={!adrDraft.summary.trim() || decisionBusy}
              onClick={() => void handleCreateAdr()}
            >
              {tOr('structure.v3.adr.submitCreate', '登记决策')}
            </Button>
          </div>
        </div>
      )}

      {visibleDecisions.length === 0 ? (
        <div className="pa-empty-box">
          {tOr('structure.v3.adr.empty', '当前无符合筛选条件的创作决策记录。')}
        </div>
      ) : (
        visibleDecisions.map((d) => (
          <div
            key={d.id}
            className={`pa-adr-row${d.status === 'open' ? ' pa-adr-row--open' : ''}`}
            data-testid={`adr-row-${d.id}`}
          >
            <div className="pa-adr-body">
              <div className="pa-adr-title-line">
                <Badge
                  appearance="tint"
                  color={
                    d.status === 'open' ? 'warning' : d.status === 'decided' ? 'success' : 'subtle'
                  }
                  size="small"
                  className="pa-badge-sm"
                >
                  {stLabel(d.status)}
                </Badge>
                <span className="pa-adr-summary">{d.summary}</span>
                {d.relatedEpisodeId && (
                  <span className="pa-cat-badge">
                    {episodeLabelById.get(d.relatedEpisodeId) ?? d.relatedEpisodeId}
                  </span>
                )}
              </div>
              <div className="pa-adr-meta">{d.reason}</div>
              {d.risk && (
                <div className="pa-adr-meta">
                  {tOr('structure.v3.adr.riskPrefix', '风险：{risk}', { risk: d.risk })}
                </div>
              )}
              {d.dropReason && (
                <div className="pa-adr-meta">
                  {tOr('structure.v3.adr.dropReasonPrefix', '归档理由：{reason}', {
                    reason: d.dropReason,
                  })}
                </div>
              )}
            </div>
            <div className="pa-adr-actions">
              {d.status === 'open' && (
                <Button
                  size="small"
                  appearance="primary"
                  disabled={decisionBusy}
                  onClick={() => void handleDecide(d)}
                  data-testid={`adr-decide-${d.id}`}
                >
                  {tOr('structure.v3.adr.actionDecide', '拍板')}
                </Button>
              )}
              {(d.status === 'open' || d.status === 'decided') && (
                <>
                  <Button
                    size="small"
                    appearance="outline"
                    disabled={decisionBusy}
                    onClick={() =>
                      void handleDrop(d, tOr('structure.v3.adr.reasonAbandoned', '作者作废'))
                    }
                    data-testid={`adr-abandon-${d.id}`}
                  >
                    {tOr('structure.v3.adr.actionAbandon', '作废')}
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={decisionBusy}
                    onClick={() =>
                      void handleDrop(d, tOr('structure.v3.adr.reasonClosed', '已关闭归档'))
                    }
                    data-testid={`adr-close-${d.id}`}
                  >
                    {tOr('structure.v3.adr.actionClose', '关闭')}
                  </Button>
                </>
              )}
            </div>
          </div>
        ))
      )}
    </div>
  );
}
