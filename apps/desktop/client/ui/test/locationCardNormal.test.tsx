import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { assetCardSchema, type AssetCard } from '@closure/shared-contracts';
import { createEmptyAtlas } from '@closure/shared-contracts/atlas';
import type {
  AtlasLocationAuthorInput,
  AtlasLocationCardAuthorInput,
  AtlasLocationLifecycleDelivery,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { SettingPage } from '../src/features/setting/SettingPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useSettingStore } from '../src/shared/store/settingStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';

// The existing renderer/preload boundary is controlled. Main/native behavior is
// covered by LOCATION-MAIN-NORMAL-01 and the retained native HUMAN01-03 fixture.
const path = '/location-normal';
const card = (id: string, name = id) =>
  assetCardSchema.parse({ id, type: 'location', name, status: 'active' });
function bridge(initial: AssetCard[]) {
  let cards = structuredClone(initial),
    counter = 1;
  let gate: Promise<void> | undefined, release: (() => void) | undefined;
  let loseReply = false,
    readFails = false;
  const originals = new Map<string, AtlasLocationLifecycleDelivery>();
  const deleted = new Map<string, AssetCard>();
  const sourceRevision = () => counter.toString(16).padStart(64, '0');
  const session = {
    projectPath: path,
    projectId: 'project-location',
    actorId: 'fixture-main-author',
    sessionId: 'fixture-main-session',
  };
  const source = vi.fn(async () => ({
    session,
    workspace: createEmptyAtlas(session.projectId),
    workId: 'fixture-work',
    sourceRevision: sourceRevision(),
    document: { asset_cards: structuredClone(cards), field_metadata: {} },
  }));
  const author = vi.fn(async ({ intent }: { intent: AtlasLocationCardAuthorInput }) => {
    await gate;
    expect(intent.sourceRevision).toBe(sourceRevision());
    if (intent.kind === 'create-card') cards.push(intent.card);
    if (intent.kind === 'copy-card')
      cards.push({
        ...cards.find((value) => value.id === intent.sourceLocationId)!,
        id: intent.newLocationId,
      });
    if (intent.kind === 'replace-card')
      cards = cards.map((value) => (value.id === intent.locationId ? intent.card : value));
    counter++;
    const result: AtlasLocationLifecycleDelivery = {
      operationId: intent.operationId,
      correlationId: 'native:' + intent.operationId,
      status: 'settled',
      map: null,
      card: {
        receiptId: 'receipt:' + intent.operationId,
        occurrenceKey: 'occurrence:' + intent.operationId,
        afterCardsHash: 'actual-fixture-hash',
      },
    };
    originals.set(intent.operationId, result);
    if (loseReply) {
      loseReply = false;
      throw new Error('reply unavailable after effect');
    }
    return result;
  });
  const readback = vi.fn(async ({ operationId }: { operationId: string }) => {
    if (readFails) {
      readFails = false;
      return {
        status: 'failed',
        operationId,
        cardReceiptId: originals.get(operationId)?.card?.receiptId ?? null,
        reason: 'read unavailable',
      };
    }
    const result = originals.get(operationId)!;
    return {
      status: 'read',
      operationId,
      correlationId: result.correlationId,
      projectId: session.projectId,
      workId: 'fixture-work',
      cardReceiptId: result.card!.receiptId,
      projectSourceRevision: 'project-only-revision',
      document: { asset_cards: structuredClone(cards), field_metadata: {} },
    };
  });
  const reconcile = vi.fn(
    async ({ operationId }: { operationId: string }) =>
      originals.get(operationId) ?? { status: 'not-found' },
  );
  const lifecycle = vi.fn(async ({ operation }: { operation: AtlasLocationAuthorInput }) => {
    expect(operation.expectedSourceRevision).toBe(sourceRevision());
    if (operation.kind === 'delete') {
      deleted.set(
        operation.operationId,
        structuredClone(cards.find((value) => value.id === operation.locationId)!),
      );
      cards = cards.filter((value) => value.id !== operation.locationId);
    } else if (operation.kind === 'restore') cards.push(deleted.get(operation.deleteOperationId)!);
    else if (operation.kind === 'merge')
      cards = cards.filter((value) => value.id !== operation.oldId);
    else throw new Error('Unexpected fixture lifecycle kind');
    counter++;
    const result: AtlasLocationLifecycleDelivery = {
      operationId: operation.operationId,
      correlationId: 'native:' + operation.operationId,
      status: 'settled',
      map: null,
      card: {
        receiptId: 'receipt:' + operation.operationId,
        occurrenceKey: 'occurrence:' + operation.operationId,
        afterCardsHash: 'actual-fixture-hash',
      },
    };
    originals.set(operation.operationId, result);
    return result;
  });
  const syncField = vi.fn(async () => undefined);
  (window as any).closureDesktop = {
    setting: { syncField },
    atlas: {
      locationCardSource: source,
      locationCardAuthor: author,
      locationCardReadback: readback,
      reconcileLocationLifecycle: reconcile,
      locationLifecycle: lifecycle,
      locationReferences: vi.fn(async () => ({
        projectId: session.projectId,
        workId: 'fixture-work',
        sourceRevision: 'catalog-only',
        authorSourceRevision: sourceRevision(),
        mapRevision: 0,
        references: [],
        unqualifiedBindingIds: [],
      })),
    },
  };
  return {
    source,
    author,
    readback,
    reconcile,
    lifecycle,
    syncField,
    session,
    hold() {
      gate = new Promise<void>((done) => {
        release = done;
      });
    },
    release() {
      release?.();
      gate = undefined;
    },
    loseReply() {
      loseReply = true;
    },
    failRead() {
      readFails = true;
    },
  };
}
function seed(cards: AssetCard[]) {
  useAppStore.setState({
    currentProject: { projectId: 'project-location', name: 'P', path, type: 'novel' },
    resolvedLocale: 'en-US',
  });
  useAppStore.setState({
    creativeFields: { asset_cards: structuredClone(cards) },
    fieldMetadata: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
    locationCardsByProject: {},
    openFiles: [],
  });
  useSettingStore.setState({
    settingView: { selectedCardId: cards[0]?.id ?? null, tab: 'cards', typeFilter: 'all' },
    settingViewHydratedPath: path,
  });
}
beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  useConfirmStore.getState().resolveConfirm(false);
  useAppStore.setState({
    currentProject: null,
    locationCardsByProject: {},
    creativeFields: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
  });
  delete (window as any).closureDesktop;
});

it('LOCATION-CARD-NORMAL-01 visible rename and full replacement preserve drafts until native readback and use exact combined source', async () => {
  const original = assetCardSchema.parse({
    ...card('harbor'),
    details: { body: 'remove' },
    tier: 'core',
  });
  seed([original]);
  const port = bridge([original]);
  port.hold();
  const { container } = render(<SettingPage />);
  const input = container.querySelector('.card-form-name') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'New harbor' } });
  fireEvent.blur(input);
  await waitFor(() => expect(port.author).toHaveBeenCalledTimes(1));
  expect(useAppStore.getState().creativeFields.asset_cards).toEqual([original]);
  expect(useAppStore.getState().locationCardsByProject[path].drafts.harbor.name).toBe('New harbor');
  // Another field edit while the first save waits retains the complete latest draft.
  act(() => {
    useAppStore.getState().saveLocationCard(card('harbor', 'Final harbor'));
  });
  await act(async () => {
    port.release();
  });
  await waitFor(() => expect(useAppStore.getState().locationCardsByProject[path].busy).toBe(false));
  expect(port.author).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().creativeFields.asset_cards).toEqual([
    card('harbor', 'Final harbor'),
  ]);
  expect(port.author.mock.calls[1][0].intent).toMatchObject({
    kind: 'replace-card',
    sourceRevision: '2'.padStart(64, '0'),
  });
  expect(port.syncField).not.toHaveBeenCalled();
  expect(useAppStore.getState().fieldUndoStack.at(-1)?.location).toMatchObject({
    actorId: port.session.actorId,
    cardReceiptId: expect.any(String),
  });
  const undo = useAppStore.getState().fieldUndoStack.at(-1)!;
  await act(async () => {
    expect(await useAppStore.getState().runLocationCardHistory('undo', undo)).toBe(true);
  });
  expect((useAppStore.getState().creativeFields.asset_cards as AssetCard[])[0]).toMatchObject({
    name: 'New harbor',
    tier: 'core',
  });
  const redo = useAppStore.getState().fieldRedoStack.at(-1)!;
  await act(async () => {
    expect(await useAppStore.getState().runLocationCardHistory('redo', redo)).toBe(true);
  });
  expect(useAppStore.getState().creativeFields.asset_cards).toEqual([
    card('harbor', 'Final harbor'),
  ]);
  expect(port.author).toHaveBeenCalledTimes(4);
  expect(port.syncField).not.toHaveBeenCalled();
});

it('LOCATION-CARD-NORMAL-02 normal create and visible copy use explicit identities and raw location history cannot bypass native', async () => {
  seed([]);
  const port = bridge([]);
  const { container } = render(<SettingPage />);
  fireEvent.click(container.querySelector('[data-setting-new-card]')!);
  await screen.findByRole('menu');
  const item = document.body.querySelector('[data-new-card-type="location"]')!;
  fireEvent.click(item);
  await waitFor(() => expect(port.author).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(useAppStore.getState().locationCardsByProject[path].busy).toBe(false));
  const created = (useAppStore.getState().creativeFields.asset_cards as AssetCard[])[0];
  expect(port.author.mock.calls[0][0].intent).toMatchObject({
    kind: 'create-card',
    card: { id: created.id },
  });
  await waitFor(() =>
    expect(useSettingStore.getState().settingView.selectedCardId).toBe(created.id),
  );
  await waitFor(() => expect(container.querySelector('[data-card-form-more]')).not.toBeNull());
  fireEvent.click(container.querySelector('[data-card-form-more]')!);
  await screen.findByRole('menu');
  fireEvent.click(document.body.querySelector('[data-card-form-action="copy-card"]')!);
  await waitFor(() => expect(port.author).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(useAppStore.getState().locationCardsByProject[path].busy).toBe(false));
  const copied = port.author.mock.calls[1][0].intent;
  expect(copied).toMatchObject({ kind: 'copy-card', sourceLocationId: created.id });
  if (copied.kind !== 'copy-card') throw new Error('Expected copy intent');
  expect(copied.newLocationId).not.toBe(created.id);
  const actual = structuredClone(useAppStore.getState().creativeFields.asset_cards);
  act(() => {
    useAppStore.getState().updateField('asset_cards', []);
  });
  expect(useAppStore.getState().creativeFields.asset_cards).toEqual(actual);
  useAppStore.setState({
    fieldUndoStack: [{ field: 'asset_cards', data: [] }],
    fieldRedoStack: [],
  });
  act(() => {
    useAppStore.getState().undoField(['asset_cards']);
  });
  expect(useAppStore.getState().creativeFields.asset_cards).toEqual(actual);
  expect(useAppStore.getState().fieldUndoStack).toHaveLength(1);
  expect(port.syncField).not.toHaveBeenCalled();
  // Normal merge and delete stay visible and use the real typed producer contract.
  await waitFor(() =>
    expect(useSettingStore.getState().settingView.selectedCardId).toBe(copied.newLocationId),
  );
  await waitFor(() => expect(container.querySelector('[data-card-form-more]')).not.toBeNull());
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(container.querySelector('[data-card-form-more]')!);
  await screen.findByRole('menu');
  fireEvent.click(document.body.querySelector('[data-card-form-action="merge"]')!);
  const merge = container.querySelector('[data-location-card-merge]') as HTMLElement;
  fireEvent.change(within(merge).getByRole('combobox'), { target: { value: created.id } });
  fireEvent.click(within(merge).getByRole('button', { name: 'Merge location' }));
  await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
  await act(async () => {
    useConfirmStore.getState().resolveConfirm(true);
  });
  await waitFor(() => expect(port.lifecycle).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(useAppStore.getState().locationCardsByProject[path].busy).toBe(false));
  expect(port.lifecycle.mock.calls[0][0].operation).toMatchObject({
    kind: 'merge',
    oldId: copied.newLocationId,
    survivorId: created.id,
  });
  expect(useAppStore.getState().canUndoField(['asset_cards'])).toBe(false);
  await waitFor(() =>
    expect(useSettingStore.getState().settingView.selectedCardId).toBe(created.id),
  );
  await waitFor(() => expect(container.querySelector('[data-card-form-more]')).not.toBeNull());
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(container.querySelector('[data-card-form-more]')!);
  await screen.findByRole('menu');
  fireEvent.click(document.body.querySelector('[data-card-form-action="delete"]')!);
  await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
  await act(async () => {
    useConfirmStore.getState().resolveConfirm(true);
  });
  await waitFor(() => expect(useAppStore.getState().creativeFields.asset_cards).toEqual([]));
  const undoDelete = useAppStore.getState().fieldUndoStack.at(-1)!;
  await act(async () => {
    expect(await useAppStore.getState().runLocationCardHistory('undo', undoDelete)).toBe(true);
  });
  expect(port.lifecycle.mock.calls.at(-1)![0].operation).toMatchObject({
    kind: 'restore',
    deleteOperationId: undoDelete.location!.operationId,
    deleteReceiptId: undoDelete.location!.cardReceiptId,
  });
  expect(useAppStore.getState().creativeFields.asset_cards).toHaveLength(1);
  expect(port.syncField).not.toHaveBeenCalled();
});

it('LOCATION-CARD-NORMAL-03 lost reply reconciles same original and receipt readback retry never resends a write', async () => {
  const original = card('harbor');
  seed([original]);
  const port = bridge([original]);
  port.loseReply();
  act(() => {
    useAppStore.getState().saveLocationCard(card('harbor', 'Confirmed later'));
  });
  await waitFor(() => expect(useAppStore.getState().locationCardsByProject[path].busy).toBe(false));
  const pending = useAppStore.getState().locationCardsByProject[path].pending!;
  expect(useAppStore.getState().creativeFields.asset_cards).toEqual([original]);
  port.failRead();
  await act(async () => {
    await useAppStore.getState().reconcileLocationCard();
  });
  expect(port.reconcile).toHaveBeenCalledWith(
    expect.objectContaining({
      operationId: pending.operationId,
      sessionId: port.session.sessionId,
    }),
  );
  expect(useAppStore.getState().locationCardsByProject[path].notice).toBe('read-failed');
  await act(async () => {
    await useAppStore.getState().reconcileLocationCard();
  });
  expect(port.author).toHaveBeenCalledTimes(1);
  expect(port.reconcile).toHaveBeenCalledTimes(1);
  expect(port.readback).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().creativeFields.asset_cards).toEqual([
    card('harbor', 'Confirmed later'),
  ]);
  expect(useAppStore.getState().locationCardsByProject[path].pending).toBeUndefined();
});
