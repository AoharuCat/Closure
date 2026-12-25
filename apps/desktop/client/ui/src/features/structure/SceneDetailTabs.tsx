import {
  memo,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import {
  OUTCOME_TYPE_VOCAB,
  PACING_ROLE_VOCAB,
  type SceneEdge,
  type SceneGraph,
  type SceneGraphIssue,
} from '@closure/shared-contracts';
import { MapRegular } from '@fluentui/react-icons';
import { Button, FluentIcon, Input, Select, Textarea } from '../../shared/components/fluent';
import type { useAppStore } from '../../shared/store/appStore';
import { AtlasSceneEntry } from '../atlas/AtlasCardEntry';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { TwistFairnessCard } from './TwistFairnessCard';
import { SceneVisualDirectorSection } from './SceneVisualDirectorSection';
import {
  UndercurrentOverrideMenu,
  ValidationTwistFairnessSection,
  isTwistFairnessIssue,
  type matchSceneUndercurrents,
} from './ValidationOverlay';
import {
  SpatialOverridePopover,
  resolveSpatialIssueOverrideState,
  sanitizeSpatialUserText,
} from './SpatialOverridePopover';
import type { auditTwistFairness } from './twistFairnessModel';
import { setSceneDetailPaneTab } from './sceneDetailPaneState';
import {
  EDGE_TYPES,
  ROLE_KEYS,
  edgeTypeLabel,
  formatEpisodeMembership,
  formatPresentationOrder,
  type EpisodeOutline,
  type ResolvedAct,
  type SceneNode,
  type Translate,
} from './sceneDetailHelpers';
import { SceneDetailEnumField, SceneDetailSection } from './SceneDetailFields';

type SpatialContinuityIssue = ReturnType<
  typeof useAtlasEcosystemStore.getState
>['atlasContinuityIssues'][number];
type UndercurrentItem = ReturnType<typeof matchSceneUndercurrents>[number];
type TwistAuditResult = ReturnType<typeof auditTwistFairness>;
type Locale = ReturnType<typeof useAppStore.getState>['resolvedLocale'];

export interface SceneDetailSummaryTabProps {
  node: SceneNode;
  projectPath: string | undefined;
  projectId: string | undefined;
  resolvedLocale: Locale;
  isSandboxShowcase: boolean;
  agentRunActive: boolean;
  boundLocation: { id: string; name: string } | null;
  locationCards: Array<{ id: string; name: string }>;
  locationCardIdSet: Set<string>;
  nodeSpatialIssuesCount: number;
  twistAudit: TwistAuditResult;
  summaryText: string;
  onChangeSummary: (value: string) => void;
  swallowEscape: (e: ReactKeyboardEvent) => void;
  onAiSummary: () => void;
  writeBridgeActions: ReactNode;
  lineNameById: Map<string, string>;
  addableLines: SceneGraph['lines'];
  outcomeCustom: string | null;
  setOutcomeCustom: (v: string | null) => void;
  pacingCustom: string | null;
  setPacingCustom: (v: string | null) => void;
  storyDraft: string | null;
  setStoryDraft: (v: string | null) => void;
  commitStoryTime: () => void;
  nodeUndercurrents: UndercurrentItem[];
  onSelectSceneLocation: (nextLocationId: string) => void;
  onLocateSceneInAtlas: () => void;
  onBindDisguiser: (characterId: string) => void;
  onWriteScenePatch: (patch: Record<string, unknown>) => void;
  onOpenUndercurrentClock: () => void;
  fieldId: (name: string) => string;
  t: Translate;
}

export const SceneDetailSummaryTab = memo(function SceneDetailSummaryTab({
  node,
  projectPath,
  projectId,
  resolvedLocale,
  isSandboxShowcase,
  agentRunActive,
  boundLocation,
  locationCards,
  locationCardIdSet,
  nodeSpatialIssuesCount,
  twistAudit,
  summaryText,
  onChangeSummary,
  swallowEscape,
  onAiSummary,
  writeBridgeActions,
  lineNameById,
  addableLines,
  outcomeCustom,
  setOutcomeCustom,
  pacingCustom,
  setPacingCustom,
  storyDraft,
  setStoryDraft,
  commitStoryTime,
  nodeUndercurrents,
  onSelectSceneLocation,
  onLocateSceneInAtlas,
  onBindDisguiser,
  onWriteScenePatch,
  onOpenUndercurrentClock,
  fieldId,
  t,
}: SceneDetailSummaryTabProps) {
  return (
    <>
      <div className="scene-detail-pane__location-bar" data-scene-location-bar="true">
        <div className="scene-detail-pane__location-head">
          <span className="scene-detail-pane__location-label">
            {t('sceneDetail.location.label')}
          </span>
          {boundLocation && (
            <span
              className="scene-detail-pane__location-chip"
              data-scene-location-chip={boundLocation.id}
            >
              <FluentIcon name="pin" width={12} height={12} />
              <span>{boundLocation.name}</span>
            </span>
          )}
          {nodeSpatialIssuesCount > 0 && (
            <Button
              size="small"
              appearance="subtle"
              className="scene-detail-pane__location-alert-btn"
              data-action="jump-spatial-issues"
              onClick={() => setSceneDetailPaneTab('relations')}
            >
              {t('sceneDetail.location.spatialAlertsCount', { count: nodeSpatialIssuesCount })}
            </Button>
          )}
        </div>
        <div className="scene-detail-pane__location-controls">
          <Select
            size="small"
            className="scene-detail-pane__location-select"
            data-field="scene-location"
            aria-label={t('sceneDetail.location.selectAria')}
            value={boundLocation && locationCardIdSet.has(boundLocation.id) ? boundLocation.id : ''}
            disabled={isSandboxShowcase || locationCards.length === 0}
            onChange={(e) => onSelectSceneLocation(e.target.value)}
          >
            <option value="">{t('sceneDetail.location.unset')}</option>
            {locationCards.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {loc.name}
              </option>
            ))}
          </Select>
          <Button
            size="small"
            appearance="subtle"
            icon={<MapRegular />}
            className="scene-detail-pane__location-atlas-btn"
            data-action="locate-scene-in-atlas"
            disabled={!projectPath}
            title={t('sceneDetail.location.openInAtlasHint')}
            onClick={onLocateSceneInAtlas}
          >
            {t('sceneDetail.location.openInAtlas')}
          </Button>
        </div>
      </div>
      <SceneVisualDirectorSection
        nodeId={node.id}
        episodeId={node.episodeId}
        sceneTitle={node.title}
        projectPath={projectPath}
        projectId={projectId}
      />
      {twistAudit.isTwist && (
        <TwistFairnessCard
          audit={twistAudit}
          onBindDisguiser={onBindDisguiser}
          readOnly={isSandboxShowcase}
        />
      )}
      <SceneDetailSection
        id="semantic"
        title={t('sceneDetail.section.semantic')}
        hint={t('sceneDetail.hint.semantic')}
      >
        <Textarea
          className="scene-detail-pane__summary"
          data-field="summary"
          rows={4}
          resize="vertical"
          value={summaryText}
          readOnly={isSandboxShowcase}
          placeholder={t('sceneDetail.summaryPlaceholder')}
          onChange={(e) => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(resolvedLocale);
              return;
            }
            onChangeSummary(e.target.value);
          }}
          onKeyDown={swallowEscape}
          aria-label={t('sceneDetail.summaryField')}
        />
        <Button
          className="scene-detail-pane__ai-btn"
          size="small"
          data-action="ai-summary"
          disabled={agentRunActive || isSandboxShowcase}
          title={agentRunActive ? t('sceneDetail.aiBusy') : undefined}
          icon={<FluentIcon name="sparkle" />}
          onClick={onAiSummary}
        >
          {t('sceneDetail.aiSummary')}
        </Button>
        {writeBridgeActions}
      </SceneDetailSection>

      <SceneDetailSection
        id="lines"
        title={t('sceneDetail.section.lines')}
        hint={t('sceneDetail.hint.lines')}
      >
        {node.lineTags.length === 0 && addableLines.length === 0 ? (
          <p className="scene-detail-pane__empty">{t('sceneDetail.noLines')}</p>
        ) : (
          <div className="scene-detail-pane__chips">
            {node.lineTags.map((tag) => (
              <span key={tag} className="scene-detail-pane__chip" data-line-tag={tag}>
                <span className="scene-detail-pane__chip-label">
                  {lineNameById.get(tag) ?? tag}
                </span>
                <Button
                  className="scene-detail-pane__row-remove"
                  appearance="subtle"
                  size="small"
                  icon={<FluentIcon name="close" />}
                  data-action="remove-line-tag"
                  data-line-id={tag}
                  disabled={isSandboxShowcase}
                  aria-label={t('sceneDetail.removeLineTag')}
                  title={t('sceneDetail.removeLineTag')}
                  onClick={() =>
                    onWriteScenePatch({ lineTags: node.lineTags.filter((x) => x !== tag) })
                  }
                />
              </span>
            ))}
            {addableLines.length > 0 && (
              <Select
                className="scene-detail-pane__chip-add"
                size="small"
                data-action="add-line-tag"
                value=""
                disabled={isSandboxShowcase}
                onChange={(e) => {
                  if (e.target.value)
                    onWriteScenePatch({ lineTags: [...node.lineTags, e.target.value] });
                }}
                aria-label={t('sceneDetail.addLineTag')}
              >
                <option value="">{t('sceneDetail.addLineTag')}</option>
                {addableLines.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </Select>
            )}
          </div>
        )}
      </SceneDetailSection>

      <SceneDetailSection
        id="enums"
        title={t('sceneDetail.section.enums')}
        hint={t('sceneDetail.hint.enums')}
      >
        <div className="scene-detail-pane__pair">
          <SceneDetailEnumField
            id={fieldId('outcomeType')}
            fieldKey="outcomeType"
            label={t('sceneDetail.outcomeType')}
            value={node.outcomeType}
            vocab={OUTCOME_TYPE_VOCAB}
            customDraft={outcomeCustom}
            onSetCustomDraft={setOutcomeCustom}
            onCommit={(v) => onWriteScenePatch({ outcomeType: v })}
            customLabel={t('sceneDetail.customValue')}
            unsetLabel={t('sceneDetail.unset')}
            vocabTitle={t('sceneDetail.vocabPrior')}
            disabled={isSandboxShowcase}
          />
          <SceneDetailEnumField
            id={fieldId('pacingRole')}
            fieldKey="pacingRole"
            label={t('sceneDetail.pacingRole')}
            value={node.pacingRole}
            vocab={PACING_ROLE_VOCAB}
            customDraft={pacingCustom}
            onSetCustomDraft={setPacingCustom}
            onCommit={(v) => onWriteScenePatch({ pacingRole: v })}
            customLabel={t('sceneDetail.customValue')}
            unsetLabel={t('sceneDetail.unset')}
            vocabTitle={t('sceneDetail.vocabPrior')}
            disabled={isSandboxShowcase}
          />
        </div>
      </SceneDetailSection>

      <SceneDetailSection
        id="state"
        title={t('sceneDetail.section.state')}
        hint={t('sceneDetail.hint.state')}
      >
        <div className="scene-detail-pane__pair">
          <div className="scene-detail-pane__field">
            <label className="scene-detail-pane__label" htmlFor={fieldId('role')}>
              {t('sceneDetail.role')}
            </label>
            <Select
              id={fieldId('role')}
              size="small"
              data-field="role"
              value={node.role}
              disabled={isSandboxShowcase}
              onChange={(e) => onWriteScenePatch({ role: e.target.value })}
            >
              {ROLE_KEYS.map(({ value, labelKey }) => (
                <option key={value} value={value}>
                  {t(labelKey)}
                </option>
              ))}
            </Select>
          </div>
          <div className="scene-detail-pane__field">
            <label className="scene-detail-pane__label" htmlFor={fieldId('storyTime')}>
              {t('sceneDetail.storyTime')}
            </label>
            <Input
              id={fieldId('storyTime')}
              type="number"
              min={0}
              step={1}
              size="small"
              data-field="storyTime"
              value={storyDraft ?? String(node.storyTime)}
              readOnly={isSandboxShowcase}
              disabled={isSandboxShowcase}
              onChange={(e) => setStoryDraft(e.target.value)}
              onBlur={commitStoryTime}
              onKeyDown={(e) => {
                swallowEscape(e);
                if (e.key === 'Enter') commitStoryTime();
              }}
            />
          </div>
        </div>
      </SceneDetailSection>

      {nodeUndercurrents.length > 0 && (
        <div className="scene-detail-pane__undercurrent" data-scene-detail-undercurrent="true">
          <div className="scene-detail-pane__undercurrent-head">
            <h4 className="scene-detail-pane__undercurrent-title">
              {t('structure.undercurrent.detailSectionTitle')}
            </h4>
            <Button size="small" appearance="subtle" onClick={onOpenUndercurrentClock}>
              {t('structure.undercurrent.openClockBtn')}
            </Button>
          </div>
          <ul className="scene-detail-pane__undercurrent-list">
            {nodeUndercurrents.map((item) => (
              <li
                key={`${item.itemKind}:${item.itemId}`}
                className="scene-detail-pane__undercurrent-item"
                data-scene-detail-undercurrent-item={item.itemId}
              >
                <span className="structure-undercurrent-popover__item-title">{item.title}</span>
                <p className="structure-undercurrent-popover__item-summary">{item.summary}</p>
                {item.etaChapter !== undefined && (
                  <span className="scene-detail-pane__undercurrent-meta">
                    {t('structure.undercurrent.etaChapter', { chapter: item.etaChapter })}
                  </span>
                )}
                <div className="structure-undercurrent-popover__item-actions">
                  <UndercurrentOverrideMenu item={item} readOnly={isSandboxShowcase} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
});

export interface SceneDetailRelationsTabProps {
  sceneGraph: SceneGraph;
  incoming: SceneEdge[];
  outgoing: SceneEdge[];
  otherScenes: SceneNode[];
  nodeTitleById: Map<string, string>;
  edgeDraft: { to: string; type: SceneEdge['type'] };
  setEdgeDraft: Dispatch<SetStateAction<{ to: string; type: SceneEdge['type'] }>>;
  edgeAddBlocked: boolean;
  onAddEdge: () => void;
  onRemoveEdge: (edgeId: string) => void;
  validationOverlayOn: boolean;
  spatialValidationEnabled: boolean;
  onEnableValidation: () => void;
  nodeIssues: SceneGraphIssue[];
  nodeSpatialIssues: SpatialContinuityIssue[];
  twistAudit: TwistAuditResult;
  onBindDisguiser: (characterId: string) => void;
  isSandboxShowcase: boolean;
  resolvedLocale: Locale;
  t: Translate;
}

export const SceneDetailRelationsTab = memo(function SceneDetailRelationsTab({
  sceneGraph,
  incoming,
  outgoing,
  otherScenes,
  nodeTitleById,
  edgeDraft,
  setEdgeDraft,
  edgeAddBlocked,
  onAddEdge,
  onRemoveEdge,
  validationOverlayOn,
  spatialValidationEnabled,
  onEnableValidation,
  nodeIssues,
  nodeSpatialIssues,
  twistAudit,
  onBindDisguiser,
  isSandboxShowcase,
  resolvedLocale,
  t,
}: SceneDetailRelationsTabProps) {
  const renderEdge = (e: SceneEdge, dir: 'in' | 'out') => {
    const other = dir === 'in' ? e.from : e.to;
    return (
      <li
        key={e.id}
        className="scene-detail-pane__edge"
        data-edge-dir={dir}
        data-edge-type={e.type}
      >
        <span className="scene-detail-pane__edge-endpoint" data-edge-endpoint={other}>
          {nodeTitleById.get(other) ?? other}
        </span>
        <span className="scene-detail-pane__edge-type" data-edge-type-label={e.type}>
          {edgeTypeLabel(e.type, t)}
        </span>
        <Button
          className="scene-detail-pane__row-remove"
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="close" />}
          data-action="remove-edge"
          data-edge-id={e.id}
          disabled={isSandboxShowcase}
          aria-label={t('sceneDetail.removeEdge')}
          title={t('sceneDetail.removeEdge')}
          onClick={() => onRemoveEdge(e.id)}
        />
      </li>
    );
  };

  const edgeGroup = (dir: 'in' | 'out', edges: SceneEdge[]) => (
    <div className="scene-detail-pane__edge-group" data-edge-group={dir}>
      <p className="scene-detail-pane__subheading">
        {t(dir === 'in' ? 'sceneDetail.edgeIncoming' : 'sceneDetail.edgeOutgoing')}
        <span className="scene-detail-pane__count">{edges.length}</span>
      </p>
      {edges.length === 0 ? (
        <p className="scene-detail-pane__empty">{t('sceneDetail.noEdges')}</p>
      ) : (
        <ul className="scene-detail-pane__list">{edges.map((e) => renderEdge(e, dir))}</ul>
      )}
    </div>
  );

  return (
    <>
      <SceneDetailSection
        id="edges"
        title={t('sceneDetail.section.edges')}
        hint={t('sceneDetail.hint.edges')}
      >
        {edgeGroup('in', incoming)}
        {edgeGroup('out', outgoing)}
        {otherScenes.length > 0 && (
          <div className="scene-detail-pane__edge-add">
            <Select
              className="scene-detail-pane__edge-to"
              size="small"
              data-field="edge-to"
              value={edgeDraft.to}
              disabled={isSandboxShowcase}
              onChange={(e) => setEdgeDraft((d) => ({ ...d, to: e.target.value }))}
              aria-label={t('sceneDetail.edgeTo')}
            >
              <option value="">{t('sceneDetail.edgeToPlaceholder')}</option>
              {otherScenes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.title ?? n.id}
                </option>
              ))}
            </Select>
            <Select
              size="small"
              data-field="edge-type"
              value={edgeDraft.type}
              disabled={isSandboxShowcase}
              onChange={(e) =>
                setEdgeDraft((d) => ({ ...d, type: e.target.value as SceneEdge['type'] }))
              }
              aria-label={t('sceneDetail.edgeType')}
            >
              {EDGE_TYPES.map((ty) => (
                <option key={ty} value={ty}>
                  {edgeTypeLabel(ty, t)}
                </option>
              ))}
            </Select>
            <Button
              size="small"
              data-action="add-edge"
              disabled={isSandboxShowcase || edgeAddBlocked}
              onClick={onAddEdge}
            >
              {t('sceneDetail.addEdge')}
            </Button>
          </div>
        )}
      </SceneDetailSection>

      <SceneDetailSection
        id="issues"
        title={t('sceneDetail.section.issues')}
        hint={t('sceneDetail.hint.issues')}
      >
        {!validationOverlayOn && !spatialValidationEnabled ? (
          <div className="scene-detail-pane__issues-off" data-issues-state="off">
            <p className="scene-detail-pane__empty">
              {t('sceneDetail.issuesOff')}
              <span className="scene-detail-pane__muted">{t('sceneDetail.issuesOffHint')}</span>
            </p>
            <Button size="small" data-action="enable-validation" onClick={onEnableValidation}>
              {t('sceneDetail.enableValidation')}
            </Button>
          </div>
        ) : nodeIssues.length === 0 && nodeSpatialIssues.length === 0 ? (
          <p className="scene-detail-pane__empty" data-issues-state="none">
            {t('sceneDetail.noIssues')}
          </p>
        ) : (
          <>
            {nodeIssues.some(isTwistFairnessIssue) && twistAudit.isTwist && (
              <ValidationTwistFairnessSection
                audit={twistAudit}
                onBindDisguiser={onBindDisguiser}
                readOnly={isSandboxShowcase}
              />
            )}
            <ul className="scene-detail-pane__list" data-issues-state="list">
              {nodeIssues.map((i, idx) => (
                <li
                  key={`${i.code}-${idx}`}
                  className={`scene-detail-pane__issue scene-detail-pane__issue--${i.severity}`}
                  data-issue-code={i.code}
                  data-issue-severity={i.severity}
                >
                  <p className="scene-detail-pane__issue-message">{i.message}</p>
                  {i.suggestion && (
                    <p className="scene-detail-pane__issue-suggestion">{i.suggestion}</p>
                  )}
                </li>
              ))}
              {nodeSpatialIssues.map((sp) => {
                const ovState = resolveSpatialIssueOverrideState(sp, sceneGraph.art_overrides);
                const effectiveSev = ovState.exempted ? 'info' : sp.severity;
                const heading =
                  sp.issueCode === 'spatial-secret-leak'
                    ? t('structure.spatial.secretLeakTitle')
                    : t('structure.spatial.travelConflictTitle');
                return (
                  <li
                    key={sp.id}
                    className={
                      ovState.exempted
                        ? 'scene-detail-pane__issue scene-detail-pane__issue--spatial-override'
                        : `scene-detail-pane__issue scene-detail-pane__issue--${effectiveSev}`
                    }
                    data-issue-code={sp.issueCode}
                    data-issue-severity={effectiveSev}
                    data-spatial-exempted={ovState.exempted ? 'true' : 'false'}
                  >
                    <p className="scene-detail-pane__issue-spatial-title">{heading}</p>
                    <p className="scene-detail-pane__issue-message">
                      {sanitizeSpatialUserText(sp.message, resolvedLocale)}
                    </p>
                    {sp.suggestion && !ovState.exempted && (
                      <p className="scene-detail-pane__issue-suggestion">
                        {sanitizeSpatialUserText(sp.suggestion, resolvedLocale)}
                      </p>
                    )}
                    <SpatialOverridePopover
                      issue={sp}
                      artOverrides={sceneGraph.art_overrides}
                      readOnly={isSandboxShowcase}
                    />
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </SceneDetailSection>
    </>
  );
});

export interface SceneDetailReferenceTabProps {
  node: SceneNode;
  acts: ResolvedAct[];
  episode: EpisodeOutline | null;
  emotionalBeats: string[];
  pacingBeats: string[];
  writeBridgeActions: ReactNode;
  t: Translate;
}

export const SceneDetailReferenceTab = memo(function SceneDetailReferenceTab({
  node,
  acts,
  episode,
  emotionalBeats,
  pacingBeats,
  writeBridgeActions,
  t,
}: SceneDetailReferenceTabProps) {
  return (
    <>
      <AtlasSceneEntry actualsceneId={node.id} />
      {acts.length > 0 && (
        <SceneDetailSection
          id="act"
          title={t('sceneDetail.section.act')}
          hint={t('sceneDetail.hint.act')}
        >
          <ul className="scene-detail-pane__list">
            {acts.map((a) => (
              <li key={a.phaseId} className="scene-detail-pane__act" data-phase-id={a.phaseId}>
                {a.title}
              </li>
            ))}
          </ul>
        </SceneDetailSection>
      )}
      {episode && (
        <SceneDetailSection
          id="beat"
          title={t('sceneDetail.section.beat')}
          hint={t('sceneDetail.hint.beat')}
        >
          <div className="scene-detail-pane__beat-block">
            <p className="scene-detail-pane__subheading">{t('sceneDetail.emotionalBeats')}</p>
            {emotionalBeats.length === 0 ? (
              <p className="scene-detail-pane__empty">{t('sceneDetail.noBeats')}</p>
            ) : (
              <ul className="scene-detail-pane__list" data-beat-kind="emotional">
                {emotionalBeats.map((b, idx) => (
                  <li key={`e-${idx}`} className="scene-detail-pane__beat">
                    {b}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="scene-detail-pane__beat-block">
            <p className="scene-detail-pane__subheading">{t('sceneDetail.pacingBeats')}</p>
            {pacingBeats.length === 0 ? (
              <p className="scene-detail-pane__empty">{t('sceneDetail.noBeats')}</p>
            ) : (
              <ul className="scene-detail-pane__list" data-beat-kind="pacing">
                {pacingBeats.map((b, idx) => (
                  <li key={`p-${idx}`} className="scene-detail-pane__beat">
                    {b}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </SceneDetailSection>
      )}
      <SceneDetailSection
        id="retention"
        title={t('sceneDetail.section.retention')}
        hint={t('sceneDetail.hint.retention')}
      >
        <dl className="scene-detail-pane__meta">
          <div className="scene-detail-pane__meta-row">
            <dt>{t('sceneDetail.presentationOrder')}</dt>
            <dd data-meta="presentationOrder">
              {formatPresentationOrder(node.presentationOrder, t('sceneDetail.identityPending'))}
              <span className="scene-detail-pane__muted">{t('sceneDetail.poDragHint')}</span>
            </dd>
          </div>
          {node.storyTimeLabel && (
            <div className="scene-detail-pane__meta-row">
              <dt>{t('sceneDetail.storyTimeLabel')}</dt>
              <dd data-meta="storyTimeLabel">{node.storyTimeLabel}</dd>
            </div>
          )}
          {node.episodeId && (
            <div className="scene-detail-pane__meta-row">
              <dt>{t('sceneDetail.episode')}</dt>
              <dd data-meta="episodeId">{formatEpisodeMembership(episode, node.episodeId, t)}</dd>
            </div>
          )}
          {node.actRef && (
            <div className="scene-detail-pane__meta-row">
              <dt>{t('sceneDetail.actRef')}</dt>
              <dd data-meta="actRef">{node.actRef}</dd>
            </div>
          )}
        </dl>
        {writeBridgeActions}
      </SceneDetailSection>
    </>
  );
});
