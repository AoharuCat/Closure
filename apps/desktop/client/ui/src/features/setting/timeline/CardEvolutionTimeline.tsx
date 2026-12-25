import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CARD_TEMPORAL_STATE_LIMITS,
  type AssetCard,
  type CardTemporalStateResult,
  type CharacterGraphCharacterChoices,
  type GraphContext,
  type GraphEvidence,
  type QualifiedGraphResult,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../../shared/components/fluent';
import { randomUUID } from '../../../shared/util/id';
import { characterGraphNavigationRoute } from '../../characterGraph/characterGraphNavigation';
import {
  EMPTY_FOCUS_NODE_IDS,
  buildCardTemporalStateRequest,
  buildCharacterTemporalSelection,
  resolveProvenCharacterNodeIds,
  selectDefaultActualTimeId,
} from '../CardTemporalEvidenceSection';
import type { CardEvolutionStage, CardSchemaSpec, CustomFieldDef } from '@closure/shared-contracts';
import { EvolutionStagesSection, type AnchorSuggestionItem } from '../EvolutionStagesSection';
import type { Translate } from '../fieldSpec';
import {
  buildCardEvolutionTimelineModel,
  type TimelineChapterMeta,
  type TimelineEpisodeMeta,
} from './buildCardEvolutionTimelineModel';
import { getDesktopBridge } from '../../../shared/api/callDesktop';
import { InlineNotice } from '../../../shared/components/feedback';

const DEFAULT_GRAPH_BUDGET = Object.freeze({
  maxNodes: 24,
  maxEdges: 48,
  maxDepth: 1,
  maxWork: 400,
});

function readDesktop() {
  if (typeof window === 'undefined') return undefined;
  return getDesktopBridge();
}

export interface CardEvolutionTimelineProps {
  card: AssetCard;
  projectId?: string;
  projectPath?: string;
  focusNodeIds?: readonly string[];
  nodeMappingStatus?: 'mapped' | 'unmapped' | 'ambiguous';
  growthCurveRaw?: unknown;
  chapters?: readonly TimelineChapterMeta[];
  episodes?: readonly TimelineEpisodeMeta[];
  preloadedTemporalState?: CardTemporalStateResult | null;
  preloadedCharacterGraph?: QualifiedGraphResult | null;
  cardSchema?: CardSchemaSpec | null;
  applicableCustomFields?: readonly CustomFieldDef[];
  phaseSuggestions?: readonly AnchorSuggestionItem[];
  episodeSuggestions?: readonly AnchorSuggestionItem[];
  chapterSuggestions?: readonly AnchorSuggestionItem[];
  readOnly?: boolean;
  onChangeEvolutionStages?: (next: CardEvolutionStage[]) => void;
  onCountChange?: (count: number) => void;
  t: Translate;
}

export function CardEvolutionTimeline({
  card,
  projectId,
  projectPath,
  focusNodeIds = EMPTY_FOCUS_NODE_IDS,
  nodeMappingStatus,
  growthCurveRaw,
  chapters,
  episodes,
  preloadedTemporalState,
  preloadedCharacterGraph,
  cardSchema,
  applicableCustomFields,
  phaseSuggestions,
  episodeSuggestions,
  chapterSuggestions,
  readOnly = false,
  onChangeEvolutionStages,
  onCountChange,
  t,
}: CardEvolutionTimelineProps) {
  const [loading, setLoading] = useState(false);
  const [fetchedTemporalState, setFetchedTemporalState] = useState<CardTemporalStateResult | null>(
    null,
  );
  const [fetchedCharGraph, setFetchedCharGraph] = useState<QualifiedGraphResult | null>(null);
  const [activeContext, setActiveContext] = useState<GraphContext | null>(null);
  const [jumpFeedback, setJumpFeedback] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const activeReqIdRef = useRef<string | null>(null);

  const cancelInFlight = useCallback((pid: string | undefined) => {
    const reqId = activeReqIdRef.current;
    activeReqIdRef.current = null;
    if (!reqId || !pid) return;
    const desktop = readDesktop();
    if (typeof desktop?.characterGraph?.cancelCharacterGraphRead === 'function') {
      void desktop.characterGraph
        .cancelCharacterGraphRead({ projectId: pid, requestId: reqId })
        .catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (preloadedTemporalState !== undefined || preloadedCharacterGraph !== undefined) {
      setLoading(false);
      return;
    }
    cancelInFlight(projectId);
    setFetchedTemporalState(null);
    setFetchedCharGraph(null);
    setActiveContext(null);
    setJumpFeedback(null);

    if (!projectId) return;
    const desktop = readDesktop();
    if (
      !desktop ||
      typeof desktop.characterGraph?.readCharacterGraphSelectionOptions !== 'function' ||
      typeof desktop.characterGraph?.selectCharacterGraphContext !== 'function'
    ) {
      return;
    }

    const seq = ++reqSeqRef.current;
    setLoading(true);

    const load = async () => {
      try {
        const optsReqId = randomUUID();
        activeReqIdRef.current = optsReqId;
        const opts = await desktop.characterGraph.readCharacterGraphSelectionOptions({
          projectId,
          requestId: optsReqId,
          mode: 'history',
        });
        if (seq !== reqSeqRef.current) return;
        activeReqIdRef.current = null;

        if (opts.projectId !== projectId) return;
        const horizonId =
          opts.selectedHorizonId ??
          (opts.times.length > 0 && opts.horizons.length === 1 ? opts.horizons[0].id : '');
        const actualTimeId = selectDefaultActualTimeId(opts.times);
        const timeId =
          actualTimeId ||
          (typeof desktop.characterGraph.readCardTemporalState !== 'function' &&
          opts.times.length === 1
            ? opts.times[0].id
            : '');
        const matchingPov =
          card.type === 'character'
            ? opts.viewpoints.find((vp) => vp.kind === 'character' && vp.cardId === card.id)
            : undefined;
        const viewpointId =
          matchingPov?.id ??
          opts.viewpoints.find((vp) => vp.kind === 'reader')?.id ??
          (opts.viewpoints.length === 1 ? opts.viewpoints[0].id : '');

        if (!horizonId || !timeId || !viewpointId) return;

        const selectReqId = randomUUID();
        activeReqIdRef.current = selectReqId;
        const ctxRes = await desktop.characterGraph.selectCharacterGraphContext(
          buildCharacterTemporalSelection({
            projectId,
            requestId: selectReqId,
            mode: opts.mode,
            sourceRevision: opts.sourceRevision,
            optionsRevision: opts.optionsRevision,
            horizonId,
            timeId,
            viewpointId,
          }),
        );
        if (seq !== reqSeqRef.current) return;
        activeReqIdRef.current = null;

        if (ctxRes.projectId !== projectId || ctxRes.status !== 'available') return;
        setActiveContext(ctxRes.context);

        if (typeof desktop.characterGraph.readCardTemporalState === 'function') {
          const stateReqId = randomUUID();
          activeReqIdRef.current = stateReqId;
          const stateRes = await desktop.characterGraph.readCardTemporalState(
            buildCardTemporalStateRequest({
              requestId: stateReqId,
              context: ctxRes.context,
              cardId: card.id,
              budget: CARD_TEMPORAL_STATE_LIMITS,
            }),
          );
          if (seq !== reqSeqRef.current) return;
          activeReqIdRef.current = null;
          if (stateRes.requestId === stateReqId && stateRes.context.projectId === projectId) {
            setFetchedTemporalState(stateRes);
          }
        }

        if (
          card.type === 'character' &&
          typeof desktop.characterGraph.queryCharacterGraph === 'function' &&
          nodeMappingStatus !== 'ambiguous'
        ) {
          let choices: CharacterGraphCharacterChoices | null = null;
          if (typeof desktop.characterGraph.readCharacterGraphCharacters === 'function') {
            const charsReqId = randomUUID();
            activeReqIdRef.current = charsReqId;
            choices = await desktop.characterGraph.readCharacterGraphCharacters({
              requestId: charsReqId,
              context: ctxRes.context,
            });
            if (seq !== reqSeqRef.current) return;
            activeReqIdRef.current = null;
          }
          const resolved = resolveProvenCharacterNodeIds({
            cardId: card.id,
            choices,
            parentNodeMappingStatus: nodeMappingStatus,
            parentFocusNodeIds: focusNodeIds,
          });
          if (resolved.status === 'mapped') {
            const graphReqId = randomUUID();
            activeReqIdRef.current = graphReqId;
            const graphRes = await desktop.characterGraph.queryCharacterGraph({
              requestId: graphReqId,
              context: ctxRes.context,
              focusNodeIds: resolved.nodeIds,
              budget: { ...DEFAULT_GRAPH_BUDGET },
              direction: 'both',
            });
            if (seq !== reqSeqRef.current) return;
            activeReqIdRef.current = null;
            if (graphRes.requestId === graphReqId && graphRes.context.projectId === projectId) {
              setFetchedCharGraph(graphRes);
            }
          }
        }
      } catch {
        // 静默回落空态，不抛渲染异常
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelInFlight(projectId);
    };
  }, [
    card.id,
    card.type,
    projectId,
    nodeMappingStatus,
    focusNodeIds,
    preloadedTemporalState,
    preloadedCharacterGraph,
    cancelInFlight,
  ]);

  const effectiveTemporal =
    preloadedTemporalState !== undefined ? preloadedTemporalState : fetchedTemporalState;
  const effectiveGraph =
    preloadedCharacterGraph !== undefined ? preloadedCharacterGraph : fetchedCharGraph;
  const effectiveContext = effectiveTemporal?.context ?? effectiveGraph?.context ?? activeContext;

  const model = useMemo(
    () =>
      buildCardEvolutionTimelineModel({
        card,
        temporalState: effectiveTemporal,
        characterGraph: effectiveGraph,
        growthCurveRaw,
        chapters,
        episodes,
        t,
      }),
    [card, effectiveTemporal, effectiveGraph, growthCurveRaw, chapters, episodes, t],
  );

  useEffect(() => {
    onCountChange?.(model.totalCount);
  }, [model.totalCount, onCountChange]);

  const handleJumpToQuote = async (evidence: GraphEvidence) => {
    if (
      !projectId ||
      !projectPath ||
      !effectiveContext ||
      evidence.status !== 'current' ||
      !evidence.navigationRef
    ) {
      return;
    }
    const desktop = readDesktop();
    if (!desktop?.characterGraph?.openCharacterGraphEvidence) return;
    setJumpFeedback(null);
    const controller = new AbortController();
    const navigate = characterGraphNavigationRoute(projectId, projectPath);
    try {
      const res = await desktop.characterGraph.openCharacterGraphEvidence({
        requestId: randomUUID(),
        context: effectiveContext,
        evidence,
      });
      const outcome = navigate(res, { kind: 'chapter', evidence }, controller.signal);
      if (outcome !== 'opened') {
        setJumpFeedback(t('settingLocksTimeline.timeline.jumpUnavailable'));
      }
    } catch {
      setJumpFeedback(t('settingLocksTimeline.timeline.jumpUnavailable'));
    }
  };

  return (
    <div className="card-evolution-timeline" data-card-evolution-timeline>
      {/* ── 实心主轨：已写正文事实 ── */}
      <section
        className="card-timeline-track card-timeline-track--facts"
        data-timeline-track="facts"
      >
        <header className="card-timeline-track-head">
          <div className="card-timeline-track-title-row">
            <span className="card-timeline-dot card-timeline-dot--solid" aria-hidden="true" />
            <h3 className="card-timeline-track-title">
              {t('settingLocksTimeline.timeline.factsTrackTitle')}
            </h3>
            {model.factCount > 0 && <span className="card-form-rel-count">{model.factCount}</span>}
          </div>
          <p className="card-timeline-track-subtitle">
            {t('settingLocksTimeline.timeline.factsTrackSubtitle')}
          </p>
        </header>

        {jumpFeedback && (
          <InlineNotice
            intent="neutral"
            compact
            animated={false}
            className="card-timeline-feedback"
            role="status"
            data-timeline-jump-feedback
          >
            <FluentIcon name="info" />
            <span>{jumpFeedback}</span>
          </InlineNotice>
        )}

        {loading ? (
          <div className="card-timeline-empty" data-timeline-loading>
            <span>{t('settingLocksTimeline.timeline.loading')}</span>
          </div>
        ) : model.establishedMilestones.length === 0 ? (
          <div className="card-timeline-empty" data-timeline-facts-empty>
            <strong className="card-timeline-empty-title">
              {t('settingLocksTimeline.timeline.factsEmptyTitle')}
            </strong>
            <p className="card-timeline-empty-desc">
              {t('settingLocksTimeline.timeline.factsEmptyDesc')}
            </p>
          </div>
        ) : (
          <ol className="card-timeline-spine card-timeline-spine--solid">
            {model.establishedMilestones.map((milestone) => (
              <li
                key={milestone.key}
                className={`card-timeline-node${milestone.isLatest ? ' is-latest' : ''}`}
                data-timeline-milestone={milestone.key}
              >
                <div className="card-timeline-node-marker" aria-hidden="true" />
                <div className="card-timeline-node-body">
                  <div className="card-timeline-node-head">
                    <span className="card-timeline-chapter">{milestone.chapterHeading}</span>
                    {milestone.chapterTitle && (
                      <span className="card-timeline-chapter-title">{milestone.chapterTitle}</span>
                    )}
                    {milestone.isLatest && (
                      <span className="card-timeline-latest-badge">
                        {t('settingLocksTimeline.timeline.currentBadge')}
                      </span>
                    )}
                  </div>
                  <ul className="card-timeline-entry-list">
                    {milestone.entries.map((entry) => (
                      <li
                        key={entry.id}
                        className="card-timeline-entry"
                        data-timeline-entry={entry.id}
                      >
                        <div className="card-timeline-entry-main">
                          <span className="card-timeline-entry-summary">{entry.summary}</span>
                          {entry.canJumpToQuote && entry.evidence && (
                            <Button
                              size="small"
                              appearance="subtle"
                              className="card-timeline-jump-btn"
                              data-timeline-jump-quote={entry.id}
                              onClick={() => {
                                void handleJumpToQuote(entry.evidence!);
                              }}
                            >
                              {t('settingLocksTimeline.timeline.jumpToQuote')}
                            </Button>
                          )}
                        </div>
                        {entry.excerpt && (
                          <blockquote className="card-timeline-quote">{entry.excerpt}</blockquote>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      {/* ── 虚线预告轨：后续规划转折 · 未入正文 ── */}
      <section
        className="card-timeline-track card-timeline-track--planned"
        data-timeline-track="planned"
      >
        <header className="card-timeline-track-head">
          <div className="card-timeline-track-title-row">
            <span className="card-timeline-dot card-timeline-dot--dashed" aria-hidden="true" />
            <h3 className="card-timeline-track-title">
              {t('settingLocksTimeline.timeline.plannedTrackTitle')}
            </h3>
            {model.plannedCount > 0 && (
              <span className="card-form-rel-count">{model.plannedCount}</span>
            )}
          </div>
          <p className="card-timeline-track-subtitle">
            {t('settingLocksTimeline.timeline.plannedTrackSubtitle')}
          </p>
        </header>

        {model.plannedTurns.length === 0 ? (
          <div
            className="card-timeline-empty card-timeline-empty--planned"
            data-timeline-planned-empty
          >
            <p className="card-timeline-empty-desc">
              {t('settingLocksTimeline.timeline.plannedEmptyDesc')}
            </p>
          </div>
        ) : (
          <ol className="card-timeline-spine card-timeline-spine--dashed">
            {model.plannedTurns.map((turn) => (
              <li
                key={turn.id}
                className="card-timeline-node card-timeline-node--planned"
                data-timeline-planned-item={turn.id}
                data-planned-source={turn.source}
              >
                <div
                  className="card-timeline-node-marker card-timeline-node-marker--hollow"
                  aria-hidden="true"
                />
                <div className="card-timeline-node-body">
                  <div className="card-timeline-node-head">
                    <span className="card-timeline-anchor-pill">{turn.anchorLabel}</span>
                    <span className={`card-timeline-source-badge is-${turn.source}`}>
                      {turn.sourceBadge}
                    </span>
                  </div>
                  <div className="card-timeline-planned-summary">{turn.summary}</div>
                  {turn.detail && <div className="card-timeline-planned-detail">{turn.detail}</div>}
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      {onChangeEvolutionStages && (
        <EvolutionStagesSection
          card={card}
          stages={card.evolutionStages}
          cardSchema={cardSchema}
          applicableCustomFields={applicableCustomFields}
          phaseSuggestions={phaseSuggestions}
          episodeSuggestions={episodeSuggestions}
          chapterSuggestions={chapterSuggestions}
          readOnly={readOnly}
          onChange={onChangeEvolutionStages}
          t={t}
        />
      )}
    </div>
  );
}
