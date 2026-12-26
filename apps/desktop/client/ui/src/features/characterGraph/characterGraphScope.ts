import type { ReactNode } from 'react';
import type {
  ActorAgendaClock,
  DualTrackCharacterGraphSnapshot,
  VisualAssetRecord,
  WorldSimV2OverrideAction,
} from '@closure/shared-contracts';
import type { ActorChessDetailNpcBlueprint } from './ActorChessDetail';
import type { AddRelationshipDraft } from './AddRelationshipForm';
import type {
  AuthoredEdgePatch,
  GraphBudget,
  GraphCommandController,
  GraphCommandSnapshot,
  GraphContext,
  GraphLayout,
  GraphProducerPort,
} from './domain/types';
import { validateGraphLayout } from './domain/selectors';
import type { CytoscapeFactory } from './engine/cytoscapeAdapter';
import type { PolymorphicAvatarCardLike } from './GraphAvatar';
import type { LayoutDelta, LocalLayout } from './GraphViewState';
import type {
  GraphCharacterChoices,
  GraphContextOptions,
  GraphExportPort,
  GraphNavigationPort,
  GraphTranslator,
} from './uiTypes';

export type GraphSelection = Pick<GraphContext, 'mode' | 'horizonRef' | 'storyTimeRef' | 'povRef'>;
export interface GraphFocusSelection {
  cardId: string;
  nodeId: string;
}
export interface GraphActorCardMeta {
  tier?: 'S' | 'A' | 'B' | 'C';
  locked?: boolean;
  subtitle?: string;
  blueprint?: ActorChessDetailNpcBlueprint;
}

const INTERNAL_NODE_ID_PREFIX_RE = /^(?:card-node:|char-|node:)/i;

/**
 * Derive a clean, author-facing character subtitle (occupation / faction / functionalRole)
 * without ever leaking internal graph node IDs (`card-node:...`).
 */
export function buildCharacterGraphSubtitle(
  rawCard: Record<string, unknown> | null | undefined,
): string | undefined {
  if (!rawCard || typeof rawCard !== 'object') return undefined;
  const basics =
    rawCard.basics && typeof rawCard.basics === 'object'
      ? (rawCard.basics as Record<string, unknown>)
      : undefined;
  const candidates = [
    basics?.occupation,
    basics?.faction,
    basics?.functionalRole,
    rawCard.role,
    rawCard.faction,
  ];
  const parts: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || INTERNAL_NODE_ID_PREFIX_RE.test(trimmed)) continue;
    if (!parts.includes(trimmed)) parts.push(trimmed);
    if (parts.length >= 2) break;
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export interface CharacterGraphPanelProps {
  suspended?: boolean;
  demoReadOnly?: boolean;
  context: GraphContext;
  mediaProjectPath?: string;
  options: GraphContextOptions;
  contextControls?: ReactNode;
  timelineBar?: ReactNode;
  hasTimelineControl?: boolean;
  headerExtraEnd?: ReactNode;
  workspaceNotices?: ReactNode;
  dualTrackActive?: boolean;
  dualTrackSnapshot?: DualTrackCharacterGraphSnapshot | null;
  dualTrackLoading?: boolean;
  dualTrackError?: string | null;
  showObserverComparison?: boolean;
  actorClocks?: readonly ActorAgendaClock[];
  actorMetaById?: ReadonlyMap<string, GraphActorCardMeta>;
  assetCards?: readonly PolymorphicAvatarCardLike[];
  visualAssets?: readonly VisualAssetRecord[];
  asOfEpisodeId?: string;
  orderedEpisodeIds?: readonly string[];
  povCharacterId?: string | null;
  bookTitle?: string;
  resolveEpisodeLabel?: (episodeId?: string) => string | null;
  onOverrideActorClock?: (clockId: string, action: WorldSimV2OverrideAction) => void;
  onOpenActorCardDirect?: (actorId: string) => void;
  initialFocusNodeId: string;
  focusNodeId?: string;
  focusCardId?: string;
  onFocusChange?(selection: GraphFocusSelection): void;
  producer: GraphProducerPort;
  characterChoices: GraphCharacterChoices;
  commands?: GraphCommandController;
  navigation: GraphNavigationPort;
  exportPort?: GraphExportPort;
  layout?: GraphLayout;
  engine?: CytoscapeFactory;
  themeKey: string;
  t: GraphTranslator;
  onContextChange(selection: GraphSelection): Promise<void>;
  onRefreshContext(): Promise<void>;
  onRefreshLayout?(): Promise<GraphLayout>;
  newOperationId(): string;
}

export const GRAPH_BUDGET: GraphBudget = {
  maxNodes: 60,
  maxEdges: 160,
  maxDepth: 2,
  maxWork: 1200,
};
export const MAX_ANCHORS = 8;
export const MAX_DRAFT_SCOPES = 8;
export const MAX_EDGE_DRAFTS = 160;
export const EMPTY_COMMANDS: GraphCommandSnapshot = { operations: [], layouts: [] };
export const emptyCommandSnapshot = () => EMPTY_COMMANDS;
export const emptyCommandSubscribe = () => () => {};

export interface ScopeDrafts {
  projectId: string;
  drafts: Record<string, AuthoredEdgePatch>;
  submissions: ReadonlyMap<string, { edgeId: string; patch: AuthoredEdgePatch }>;
  addition?: AddRelationshipDraft;
  addSubmission?: { operationId: string; draft: AddRelationshipDraft };
}

export interface DraftProps {
  drafts: Record<string, AuthoredEdgePatch>;
  draftsAvailable: boolean;
  onDiscardDrafts(): void;
  onDraft(id: string, value: AuthoredEdgePatch): void;
  onSubmit(edgeId: string, operationId: string, patch: AuthoredEdgePatch): void;
  onSubmissionResult(operationId: string, status: string): void;
  addition?: AddRelationshipDraft;
  addSubmissionId?: string;
  onAdditionDraft(value: AddRelationshipDraft | undefined): void;
  onAdditionSubmit(operationId: string, draft: AddRelationshipDraft): void;
}

export interface LayoutProps {
  localLayout: LocalLayout;
  onLayoutChange(delta: LayoutDelta): void;
  onRebaseLayout(): Promise<void>;
  layoutRefreshing: boolean;
}

export function draftScopeKey(context: GraphContext): string {
  return JSON.stringify([
    context.projectId,
    context.mode,
    context.horizonRef,
    context.storyTimeRef,
    context.povRef,
  ]);
}

export function settleDraft(
  scopes: ReadonlyMap<string, ScopeDrafts>,
  operationId: string,
  status: string,
  projectId: string,
): ReadonlyMap<string, ScopeDrafts> {
  if (['pending', 'unknown', 'not-found'].includes(status)) return scopes;
  for (const [key, scope] of scopes) {
    if (scope.projectId !== projectId) continue;
    if (scope.addSubmission?.operationId === operationId) {
      const appliedCurrentDraft =
        status === 'applied' &&
        JSON.stringify(scope.addition) === JSON.stringify(scope.addSubmission.draft);
      return new Map(scopes).set(key, {
        ...scope,
        addSubmission: undefined,
        addition: appliedCurrentDraft ? undefined : scope.addition,
      });
    }
    const submitted = scope.submissions.get(operationId);
    if (!submitted) continue;
    const submissions = new Map(scope.submissions);
    submissions.delete(operationId);
    let drafts = { ...scope.drafts };
    if (status === 'applied') {
      const next = { ...drafts[submitted.edgeId] };
      for (const field of Object.keys(submitted.patch) as (keyof AuthoredEdgePatch)[]) {
        if (JSON.stringify(next[field]) === JSON.stringify(submitted.patch[field]))
          delete next[field];
      }
      if (Object.keys(next).length) drafts = { ...drafts, [submitted.edgeId]: next };
      else delete drafts[submitted.edgeId];
    }
    return new Map(scopes).set(key, { ...scope, submissions, drafts });
  }
  return scopes;
}

export function initialLayout(context: GraphContext, layout?: GraphLayout): GraphLayout {
  return layout?.projectId === context.projectId
    ? validateGraphLayout(layout, context.projectId)
    : {
        version: 1,
        projectId: context.projectId,
        revision: 0,
        positions: {},
        collapsedNodeIds: [],
        hiddenNodeIds: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
}
