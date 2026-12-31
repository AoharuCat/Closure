import type {
  ActorAgendaClock,
  DualTrackCharacterGraphSnapshot,
  DualTrackGraphEdge,
  WorldSimV2OverrideAction,
} from '@closure/shared-contracts';
import { AddRelationshipForm, type AddRelationshipDraft } from './AddRelationshipForm';
import { ActorChessDetail, type ActorChessDetailNpcBlueprint } from './ActorChessDetail';
import type {
  AuthoredEdgePatch,
  GraphCommandController,
  GraphContext,
  QualifiedGraphResult,
} from './domain/types';
import { RelationshipDetail } from './RelationshipDetail';
import type { DualTrackEnrichedEdge } from './GraphViewState';
import type { GraphCharacterChoices, GraphNavigationPort, GraphTranslator } from './uiTypes';

export interface DrawerActorMeta {
  tier?: 'S' | 'A' | 'B' | 'C';
  locked?: boolean;
  subtitle?: string;
  blueprint?: ActorChessDetailNpcBlueprint;
}

export interface CharacterDetailDrawerProps {
  adding: boolean;
  addition?: AddRelationshipDraft;
  addSubmissionId?: string;
  dualActive: boolean;
  context: GraphContext;
  edge: DualTrackEnrichedEdge | null;
  selectedActorId: string | null;
  effectiveResult: QualifiedGraphResult;
  dualSnapshot: DualTrackCharacterGraphSnapshot | null;
  dualAllEdges: readonly DualTrackGraphEdge[];
  actorClockById: ReadonlyMap<string, ActorAgendaClock>;
  actorMetaById?: ReadonlyMap<string, DrawerActorMeta>;
  characterChoices: GraphCharacterChoices;
  characterChoiceLabels: ReadonlyMap<string, string>;
  commands?: GraphCommandController;
  navigation: GraphNavigationPort;
  drafts: Record<string, AuthoredEdgePatch>;
  draftsAvailable: boolean;
  maxEdgeDrafts: number;
  observerName?: string;
  resolveActorName: (actorId: string) => string;
  resolveEpisodeLabel: (episodeId?: string) => string | null;
  onAdditionDraft: (value: AddRelationshipDraft | undefined) => void;
  onAdditionSubmit: (operationId: string, draft: AddRelationshipDraft) => void;
  onDraft: (edgeId: string, value: AuthoredEdgePatch) => void;
  onSubmit: (edgeId: string, operationId: string, patch: AuthoredEdgePatch) => void;
  onSubmissionResult: (operationId: string, status: string) => void;
  onOpenCard: (actorId: string) => void;
  onSelectEdge: (edgeId: string) => void;
  onOverrideActorClock?: (clockId: string, action: WorldSimV2OverrideAction) => void;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  newOperationId: () => string;
  t: GraphTranslator;
}

/**
 * Single 360px right-side detail rail hosting exactly one shared <DetailPane>
 * at a time (AddRelationshipForm / RelationshipDetail / ActorChessDetail).
 */
export function CharacterDetailDrawer(props: CharacterDetailDrawerProps) {
  const { t, effectiveResult } = props;

  if (
    props.adding &&
    props.addition &&
    props.commands &&
    !props.dualActive &&
    props.context.mode === 'authored'
  ) {
    return (
      <AddRelationshipForm
        key={props.addition.edgeId}
        context={effectiveResult.context}
        characters={props.characterChoices}
        characterChoiceLabels={props.characterChoiceLabels}
        commands={props.commands}
        draft={props.addition}
        submissionId={props.addSubmissionId}
        onDraft={props.onAdditionDraft}
        onSubmit={props.onAdditionSubmit}
        onSubmissionResult={props.onSubmissionResult}
        onClose={props.onClose}
        onRefresh={props.onRefresh}
        newOperationId={props.newOperationId}
        t={t}
      />
    );
  }

  if (!props.adding && props.edge) {
    const edge = props.edge;
    return (
      <RelationshipDetail
        key={edge.id}
        edge={edge}
        result={effectiveResult}
        commands={props.dualActive ? undefined : props.commands}
        navigation={props.navigation}
        t={t}
        draft={Object.hasOwn(props.drafts, edge.id) ? props.drafts[edge.id] : {}}
        canRetainDraft={
          props.draftsAvailable &&
          (Object.hasOwn(props.drafts, edge.id) ||
            Object.keys(props.drafts).length < props.maxEdgeDrafts)
        }
        onDraft={(value) => props.onDraft(edge.id, value)}
        onSubmit={(operationId, patch) => props.onSubmit(edge.id, operationId, patch)}
        onSubmissionResult={props.onSubmissionResult}
        discrepancy={edge.dramaticDiscrepancy}
        observerName={props.observerName}
        displayOrigin={edge.displayOrigin}
        onClose={props.onClose}
        onRefresh={props.onRefresh}
        newOperationId={props.newOperationId}
      />
    );
  }

  if (!props.adding && !props.edge && props.selectedActorId) {
    const actorId = props.selectedActorId;
    const actorNode = props.dualSnapshot?.nodes.find((n) => n.actorId === actorId);
    const actorClock = props.actorClockById.get(actorId);
    const actorMeta = props.actorMetaById?.get(actorId);
    const discrepancies = props.dualSnapshot
      ? props.dualSnapshot.dramaticDiscrepancies.filter(
          (d) => d.fromActorId === actorId || d.toActorId === actorId,
        )
      : [];
    const relatedEdges = props.dualAllEdges.filter(
      (e) => e.fromActorId === actorId || e.toActorId === actorId,
    );

    return (
      <ActorChessDetail
        key={actorId}
        actorId={actorId}
        actorName={props.resolveActorName(actorId)}
        tier={actorClock?.tier ?? actorNode?.tier ?? actorMeta?.tier}
        clock={actorClock}
        recentMoves={actorNode?.recentMoves}
        blueprint={actorMeta?.blueprint}
        discrepancies={discrepancies}
        relatedEdges={relatedEdges}
        resolveActorName={props.resolveActorName}
        resolveEpisodeLabel={props.resolveEpisodeLabel}
        isLocked={Boolean(actorMeta?.locked)}
        onOpenCard={props.onOpenCard}
        onSelectEdge={props.onSelectEdge}
        onOverrideClock={
          actorClock && props.onOverrideActorClock
            ? (action) => props.onOverrideActorClock!(actorClock.clockId, action)
            : undefined
        }
        onClose={props.onClose}
        t={t}
      />
    );
  }

  return null;
}
