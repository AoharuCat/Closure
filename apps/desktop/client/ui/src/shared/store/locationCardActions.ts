import {
  canonical,
  type AssetCard,
  type CreativeFieldKey,
  type fieldMetadataSchema,
} from '@closure/shared-contracts';
import type { z } from 'zod';
import type {
  AtlasLocationAuthorInput,
  AtlasLocationCardAuthorInput,
  AtlasLocationCardSource,
  AtlasLocationLifecycleDelivery,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { atlasWorkspaceApi as api } from '../api/atlasWorkspace';
import { randomUUID } from '../util/id';
import { sameProjectPath } from './projectRunBusy';
import type { FieldStackEntry } from './creativeFieldsSlice';
import type { ProjectMeta } from './types';

type WithoutBasis<T> = T extends unknown
  ? Omit<T, 'operationId' | 'baseRevision' | 'sourceRevision' | 'expectedSourceRevision'>
  : never;
export type LocationCardAction =
  | WithoutBasis<AtlasLocationCardAuthorInput>
  | WithoutBasis<AtlasLocationAuthorInput>;
export type LocationCardHistory = {
  action: LocationCardAction | null;
  expectedLocations: unknown;
  operationId: string;
  actorId: string;
  correlationId: string;
  cardReceiptId: string;
};
type Pending = {
  operationId: string;
  action: LocationCardAction;
  source: AtlasLocationCardSource;
  before: unknown;
  authoredAction?: LocationCardAction;
  delivery?: AtlasLocationLifecycleDelivery;
  history?: { direction: 'undo' | 'redo'; entry: FieldStackEntry };
};
export type LocationCardState = {
  drafts: Record<string, AssetCard>;
  draftBases: Record<string, AssetCard>;
  busy: boolean;
  pending?: Pending;
  error?: string;
  notice?: 'unknown' | 'pending_external' | 'read-failed' | 'changed' | 'merge-no-inverse';
  lastConfirmed?: {
    operationId: string;
    actorId: string;
    correlationId: string;
    cardReceiptId: string;
  };
};
export const emptyLocationCards: LocationCardState = { drafts: {}, draftBases: {}, busy: false };
export interface LocationCardSlice {
  locationCardsByProject: Record<string, LocationCardState>;
  saveLocationCard(card: AssetCard, before?: AssetCard): void;
  authorLocationCard(action: LocationCardAction): Promise<boolean>;
  reconcileLocationCard(useCurrentReadback?: boolean): Promise<boolean>;
  discardLocationDrafts(): void;
  resumeLocationCard(): Promise<boolean>;
  retryLocationDrafts(): Promise<boolean>;
  runLocationCardHistory(direction: 'undo' | 'redo', entry: FieldStackEntry): Promise<boolean>;
}
type Host = LocationCardSlice & {
  currentProject: ProjectMeta | null;
  creativeFields: Partial<Record<CreativeFieldKey, unknown>>;
  fieldMetadata: Partial<Record<CreativeFieldKey, z.infer<typeof fieldMetadataSchema>>>;
  fieldUndoStack: FieldStackEntry[];
  fieldRedoStack: FieldStackEntry[];
};
const locations = (value: unknown): unknown[] =>
  Array.isArray(value)
    ? value.filter(
        (card) =>
          card !== null &&
          typeof card === 'object' &&
          (card as Record<string, unknown>).type === 'location',
      )
    : [];
export const locationHistoryChanged = (before: unknown, after: unknown): boolean =>
  canonical(locations(before)) !== canonical(locations(after));
const findCard = (value: unknown, id: string): AssetCard | undefined =>
  Array.isArray(value)
    ? value.find(
        (card): card is AssetCard =>
          card !== null && typeof card === 'object' && card.id === id && card.type === 'location',
      )
    : undefined;
const cardOnly = (
  action: LocationCardAction,
): action is WithoutBasis<AtlasLocationCardAuthorInput> =>
  action.kind === 'replace-card' || action.kind === 'create-card' || action.kind === 'copy-card';

/** Client requests/drafts only. Native originals and receipts remain the authority. */
export function createLocationCardActions(
  set: (patch: Partial<Host>) => void,
  get: () => Host,
  subscribe: (listener: (state: Host) => void) => () => void,
): LocationCardSlice {
  let epoch = 0;
  let currentPath = get()?.currentProject?.path;
  subscribe((state) => {
    if (state.currentProject?.path !== currentPath) {
      currentPath = state.currentProject?.path;
      epoch++;
    }
  });
  const state = (path: string) => get().locationCardsByProject[path] ?? emptyLocationCards;
  const update = (path: string, patch: Partial<LocationCardState>) =>
    set({
      locationCardsByProject: {
        ...get().locationCardsByProject,
        [path]: { ...state(path), ...patch },
      },
    });
  const current = (path: string, token: number) =>
    token === epoch && sameProjectPath(get().currentProject?.path, path);
  const call = (source: AtlasLocationCardSource, path: string) => ({
    projectPath: path,
    requestId: randomUUID(),
    sessionId: source.session.sessionId,
  });
  const sourceFor = async (path: string, token: number) => {
    const source = await api.locationCardSource({ projectPath: path, requestId: randomUUID() });
    if (
      !current(path, token) ||
      !sameProjectPath(source.session.projectPath, path) ||
      source.workspace.projectId !== source.session.projectId ||
      (get().currentProject?.projectId &&
        source.session.projectId !== get().currentProject?.projectId)
    )
      throw new Error('atlas:location-project-changed');
    // Never silently rebase a form onto a newer canonical card array.
    if (canonical(source.document.asset_cards) !== canonical(get().creativeFields.asset_cards))
      throw new Error('atlas:location-cards-changed-refresh-required');
    return source;
  };
  const inverse = (
    pending: Pending,
    after: unknown,
    delivery: AtlasLocationLifecycleDelivery,
  ): LocationCardAction | null => {
    const action = pending.authoredAction ?? pending.action;
    if (action.kind === 'replace-card') {
      const card = findCard(pending.before, action.locationId);
      return card ? { kind: 'replace-card', locationId: card.id, card } : null;
    }
    if (action.kind === 'delete')
      return delivery.card
        ? {
            kind: 'restore',
            deleteOperationId: pending.operationId,
            deleteReceiptId: delivery.card.receiptId,
          }
        : null;
    if (action.kind === 'create-card' || action.kind === 'create-bind')
      return { kind: 'delete', locationId: action.card.id };
    if (action.kind === 'copy-card') return { kind: 'delete', locationId: action.newLocationId };
    if (action.kind === 'restore') {
      const added = locations(after).filter(
        (card) => !findCard(pending.before, (card as AssetCard).id),
      );
      return added.length === 1 ? { kind: 'delete', locationId: (added[0] as AssetCard).id } : null;
    }
    // Native exposes no unmerge. A renderer snapshot is not a map inverse.
    return null;
  };
  const readback = async (
    path: string,
    token: number,
    pending: Pending,
    useCurrentReadback = false,
  ): Promise<boolean> => {
    const delivery = pending.delivery;
    if (!delivery?.card) return false;
    const read = await api.locationCardReadback({
      ...call(pending.source, path),
      operationId: pending.operationId,
    });
    if (read.status !== 'read' && read.status !== 'changed') {
      update(path, {
        notice: 'read-failed',
        error: read.status === 'failed' ? read.reason : read.status,
      });
      return false;
    }
    if (
      read.operationId !== pending.operationId ||
      read.correlationId !== delivery.correlationId ||
      read.cardReceiptId !== delivery.card.receiptId ||
      read.projectId !== pending.source.session.projectId ||
      read.workId !== pending.source.workId
    )
      throw new Error('atlas:location-readback-identity-mismatch');
    if (!current(path, token)) return false;
    // Hydrate actual confirmed readback, including unrelated raw members. No schema normalization.
    set({
      creativeFields: { ...get().creativeFields, asset_cards: read.document.asset_cards },
      ...(read.document.field_metadata
        ? { fieldMetadata: read.document.field_metadata as Host['fieldMetadata'] }
        : {}),
    });
    if (delivery.status !== 'settled') {
      update(path, {
        notice: delivery.status === 'pending_external' ? 'pending_external' : 'unknown',
      });
      return false;
    }
    if (read.status === 'changed' && !useCurrentReadback) {
      update(path, { notice: 'changed', error: 'atlas:location-readback-changed' });
      return false;
    }
    const history: FieldStackEntry = {
      field: 'asset_cards',
      data: pending.before,
      location: {
        action:
          read.status === 'changed' ? null : inverse(pending, read.document.asset_cards, delivery),
        expectedLocations: locations(read.document.asset_cards),
        operationId: pending.operationId,
        actorId: pending.source.session.actorId,
        correlationId: read.correlationId,
        cardReceiptId: read.cardReceiptId,
      },
    };
    const host = get();
    if (pending.history) {
      const { direction, entry } = pending.history;
      const from = direction === 'undo' ? host.fieldUndoStack : host.fieldRedoStack;
      // History can change while awaiting Main. Never remove a different entry.
      if (!from.includes(entry)) throw new Error('atlas:location-history-changed');
      set(
        direction === 'undo'
          ? {
              fieldUndoStack: from.filter((item) => item !== entry),
              fieldRedoStack: [...host.fieldRedoStack, history],
            }
          : {
              fieldRedoStack: from.filter((item) => item !== entry),
              fieldUndoStack: [...host.fieldUndoStack, history].slice(-30),
            },
      );
    } else
      set({ fieldUndoStack: [...host.fieldUndoStack, history].slice(-30), fieldRedoStack: [] });
    const drafts = { ...state(path).drafts },
      draftBases = { ...state(path).draftBases };
    const action = pending.authoredAction ?? pending.action;
    if (action.kind === 'replace-card') {
      if (canonical(drafts[action.locationId]) === canonical(action.card)) {
        delete drafts[action.locationId];
        delete draftBases[action.locationId];
      } else if (drafts[action.locationId]) draftBases[action.locationId] = action.card;
    }
    update(path, {
      drafts,
      draftBases,
      pending: undefined,
      error: undefined,
      lastConfirmed: {
        operationId: pending.operationId,
        actorId: pending.source.session.actorId,
        correlationId: read.correlationId,
        cardReceiptId: read.cardReceiptId,
      },
      notice: action.kind === 'merge' ? 'merge-no-inverse' : undefined,
    });
    return true;
  };
  const deliver = async (
    path: string,
    token: number,
    pending: Pending,
    delivery: AtlasLocationLifecycleDelivery,
  ) => {
    if (delivery.operationId !== pending.operationId)
      throw new Error('atlas:location-operation-mismatch');
    pending = { ...pending, delivery };
    update(path, {
      pending,
      notice:
        delivery.status === 'pending_external'
          ? 'pending_external'
          : delivery.status === 'unknown'
            ? 'unknown'
            : undefined,
      error: delivery.status === 'settled' ? undefined : delivery.reason,
    });
    if (delivery.status === 'failed-no-effect') {
      update(path, { pending: undefined });
      return false;
    }
    return readback(path, token, pending);
  };
  const perform = async (
    path: string,
    token: number,
    action: LocationCardAction,
    history?: Pending['history'],
    original?: Pending,
  ): Promise<boolean> => {
    const source = await sourceFor(path, token);
    if (
      action.kind === 'replace-card' &&
      state(path).draftBases[action.locationId] &&
      canonical(findCard(source.document.asset_cards, action.locationId)) !==
        canonical(state(path).draftBases[action.locationId])
    )
      throw new Error('atlas:location-draft-source-conflict');
    if (
      history?.entry.location &&
      (source.session.actorId !== history.entry.location.actorId ||
        canonical(locations(source.document.asset_cards)) !==
          canonical(history.entry.location.expectedLocations))
    )
      throw new Error('atlas:location-history-source-conflict');
    const pending: Pending = {
      operationId: randomUUID(),
      action: structuredClone(action),
      source,
      before: structuredClone(original ? original.before : source.document.asset_cards),
      ...(original ? { authoredAction: original.authoredAction ?? original.action } : {}),
      ...(history ? { history } : {}),
    };
    update(path, { pending });
    try {
      const basis = { operationId: pending.operationId, baseRevision: source.workspace.revision };
      const delivery = cardOnly(action)
        ? await api.locationCardAuthor({
            ...call(source, path),
            intent: { ...basis, sourceRevision: source.sourceRevision, ...action },
          })
        : await api.locationLifecycle({
            ...call(source, path),
            operation: { ...basis, expectedSourceRevision: source.sourceRevision, ...action },
          });
      return await deliver(path, token, pending, delivery);
    } catch (error) {
      // Transport refusal may follow a physical effect; retain the original id.
      update(path, {
        notice: 'unknown',
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
  const guarded = async (
    run: (path: string, token: number) => Promise<boolean>,
    readOnly = false,
  ): Promise<boolean> => {
    const path = get().currentProject?.path;
    if (!path || state(path).busy || (!readOnly && get().fieldMetadata.asset_cards?.locked))
      return false;
    const token = epoch;
    update(path, { busy: true, error: undefined });
    try {
      return await run(path, token);
    } catch (error) {
      update(path, { error: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      update(path, { busy: false });
    }
  };
  const drain = async (path: string, token: number): Promise<boolean> => {
    let wrote = false;
    while (current(path, token) && !state(path).pending) {
      const card = Object.values(state(path).drafts)[0];
      if (!card) return wrote;
      if (!(await perform(path, token, { kind: 'replace-card', locationId: card.id, card })))
        return false;
      wrote = true;
    }
    return wrote;
  };
  return {
    locationCardsByProject: {},
    saveLocationCard(card, before) {
      const path = get().currentProject?.path;
      if (!path || card.type !== 'location' || get().fieldMetadata.asset_cards?.locked) return;
      const base =
        state(path).draftBases[card.id] ??
        before ??
        findCard(get().creativeFields.asset_cards, card.id);
      update(path, {
        drafts: { ...state(path).drafts, [card.id]: card },
        draftBases: {
          ...state(path).draftBases,
          ...(base ? { [card.id]: structuredClone(base) } : {}),
        },
      });
      if (!state(path).busy && !state(path).pending) void guarded(drain);
    },
    authorLocationCard: (action) =>
      guarded(async (path, token) => {
        if (state(path).pending || Object.keys(state(path).drafts).length) return false;
        return perform(path, token, action);
      }),
    retryLocationDrafts: () => guarded(drain),
    discardLocationDrafts() {
      const path = get().currentProject?.path;
      if (path && !state(path).busy && !state(path).pending)
        update(path, { drafts: {}, draftBases: {}, error: undefined });
    },
    reconcileLocationCard: (useCurrentReadback = false) =>
      guarded(async (path, token) => {
        const pending = state(path).pending;
        if (!pending) return false;
        // Reacquire only the real Main locator after navigation. Keep the original operation.
        const source = await api.locationCardSource({ projectPath: path, requestId: randomUUID() });
        if (
          !current(path, token) ||
          source.session.projectId !== pending.source.session.projectId ||
          source.workId !== pending.source.workId ||
          source.session.actorId !== pending.source.session.actorId
        )
          throw new Error('atlas:location-original-owner-changed');
        const retained = { ...pending, source: { ...pending.source, session: source.session } };
        update(path, { pending: retained });
        if (retained.delivery?.status === 'settled')
          return readback(path, token, retained, useCurrentReadback);
        const delivery = await api.reconcileLocationLifecycle({
          ...call(retained.source, path),
          operationId: retained.operationId,
        });
        if (delivery.status === 'not-found') {
          update(path, { notice: 'unknown', error: 'atlas:location-original-not-found' });
          return false;
        }
        return deliver(path, token, retained, delivery);
      }, true),
    resumeLocationCard: () =>
      guarded(async (path, token) => {
        const pending = state(path).pending;
        if (pending?.delivery?.status !== 'pending_external' || !pending.delivery.card)
          return false;
        return perform(
          path,
          token,
          {
            kind: 'resume',
            previousOperationId: pending.operationId,
            cardReceiptId: pending.delivery.card.receiptId,
          },
          pending.history,
          pending,
        );
      }),
    runLocationCardHistory: (direction, entry) =>
      guarded(async (path, token) => {
        if (
          state(path).pending ||
          Object.keys(state(path).drafts).length ||
          !entry.location?.action
        )
          return false;
        return perform(path, token, entry.location.action, { direction, entry });
      }),
  };
}
