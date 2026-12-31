import type { CharacterAssetCard } from '@closure/shared-contracts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GraphCommandController,
  GraphEdge,
  GraphWriteResult,
  QualifiedGraphResult,
} from '../src/features/characterGraph/domain/types';
import { RelationshipDetail } from '../src/features/characterGraph/RelationshipDetail';
import {
  buildCharacterLoreIndex,
  findCharacterLoreAtOffset,
  findCharacterLoreAtPointer,
} from '../src/features/editor/characterLoreHoverExtension';

describe('characterLoreHoverExtension (dot-separated names & pointer fallback)', () => {
  it('indexes dot-separated short names and derivedTerms, drops cross-card collisions, and preserves hidden masquerade precedence', () => {
    const cards: CharacterAssetCard[] = [
      {
        id: 'char-mira',
        type: 'character',
        name: '米拉·科瓦尔',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
        namingProfile: {
          derivedTerms: ['米拉小姐', '灰枭'],
        },
      },
      {
        id: 'char-irina',
        type: 'character',
        name: '伊琳娜·科瓦尔',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
      {
        id: 'char-beata',
        type: 'character',
        name: '贝娅塔·卢比茨',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
        masqueradeIdentities: [
          {
            personaId: 'p-owl',
            codename: '灰枭',
            layer: 'hidden_mastermind',
            isolationAnchors: [],
            knownByCharacterIds: [],
            status: 'tightly_hidden',
          },
        ],
      },
      {
        id: 'char-collision-primary',
        type: 'character',
        name: '卢比茨',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
    ];

    const index = buildCharacterLoreIndex(cards);

    // (a) Full dot-separated name resolves on short given name without polluting fallback aliases
    const miraHit = findCharacterLoreAtOffset('灯下，米拉低头核对账本。', 4, index);
    expect(miraHit?.entry.cardId).toBe('char-mira');
    expect(miraHit?.matchedTerm).toBe('米拉');
    expect(miraHit?.entry.aliases).toEqual([]);

    const miraDerivedHit = findCharacterLoreAtOffset('门外传来米拉小姐的脚步声。', 5, index);
    expect(miraDerivedHit?.entry.cardId).toBe('char-mira');
    expect(miraDerivedHit?.matchedTerm).toBe('米拉小姐');

    // (b) Shared surname '科瓦尔' colliding across >= 2 cards is dropped; non-colliding given name resolves
    expect(index.bindings.some((b) => b.term === '科瓦尔')).toBe(false);
    expect(findCharacterLoreAtOffset('科瓦尔站在窗边。', 1, index)).toBeNull();
    expect(findCharacterLoreAtOffset('伊琳娜转身合上卷宗。', 1, index)?.entry.cardId).toBe(
      'char-irina',
    );

    // Derived segment matching another card's explicit primary name resolves strictly to that explicit card
    const explicitHit = findCharacterLoreAtOffset('卢比茨推门而入。', 1, index);
    expect(explicitHit?.entry.cardId).toBe('char-collision-primary');
    expect(findCharacterLoreAtOffset('贝娅塔记下时间。', 1, index)?.entry.cardId).toBe(
      'char-beata',
    );

    // (c) Derived term colliding with another card's hidden masquerade preserves anti-spoiler precedence
    const masqHit = findCharacterLoreAtOffset('暗线签收人写着灰枭。', 8, index);
    expect(masqHit?.entry.cardId).toBe('char-beata');
    expect(masqHit?.matchedTerm).toBe('灰枭');
    expect(masqHit?.matchedHiddenMasquerade).toBe(true);
  });

  it('falls back to caretRangeFromPoint when caretPositionFromPoint returns a non-text node', () => {
    const index = buildCharacterLoreIndex([
      {
        id: 'char-mira',
        type: 'character',
        name: '米拉·科瓦尔',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
      },
    ]);
    const textNode = document.createTextNode('夜风里，米拉收起怀表。');
    const div = document.createElement('div');
    div.appendChild(textNode);

    const docAny = document as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const origPos = docAny.caretPositionFromPoint;
    const origRange = docAny.caretRangeFromPoint;
    const rangeSpy = vi.fn(
      () => ({ startContainer: textNode, startOffset: 5 }) as unknown as Range,
    );

    docAny.caretPositionFromPoint = vi.fn(() => ({ offsetNode: div, offset: 0 }));
    docAny.caretRangeFromPoint = rangeSpy;
    try {
      const hit = findCharacterLoreAtPointer(120, 80, div, index);
      expect(rangeSpy).toHaveBeenCalledWith(120, 80);
      expect(hit?.entry.cardId).toBe('char-mira');
      expect(hit?.matchedTerm).toBe('米拉');
    } finally {
      if (origPos === undefined) delete docAny.caretPositionFromPoint;
      else docAny.caretPositionFromPoint = origPos;
      if (origRange === undefined) delete docAny.caretRangeFromPoint;
      else docAny.caretRangeFromPoint = origRange;
    }
  });
});

describe('RelationshipDetail delete flow (A-B2 regression)', () => {
  afterEach(() => {
    cleanup();
  });

  const baseContext = {
    projectId: 'proj-1',
    mode: 'authored' as const,
    horizonRef: 'latest',
    storyTimeRef: 'latest',
    povRef: 'author',
    sourceRevision: 'src-1',
    projectionRevision: 'proj-rev-1',
    semanticRevision: 3,
  };

  const baseEdge: GraphEdge = {
    id: 'edge-1',
    from: 'char-a',
    to: 'char-b',
    relationType: 'ally',
    label: '旧友',
    sourceRefs: [],
    locked: false,
    qualificationKey: 'qk-edge-1',
    domain: 'authored',
    actuality: 'established',
    evidenceState: 'supported',
    evidence: [],
  };

  const baseResult: QualifiedGraphResult = {
    requestId: 'req-1',
    context: baseContext,
    qualification: { kind: 'producer-qualified', contextKey: 'ctx-1' },
    scope: { kind: 'local', focusNodeIds: ['char-a'], depth: 1 },
    completeness: 'complete',
    nodes: [
      {
        id: 'char-a',
        assetCardId: 'char-a',
        label: '林岚',
        type: 'character',
        aliases: [],
        status: 'available',
        locked: false,
        qualificationKey: 'qk-a',
      },
      {
        id: 'char-b',
        assetCardId: 'char-b',
        label: '周澈',
        type: 'character',
        aliases: [],
        status: 'available',
        locked: false,
        qualificationKey: 'qk-b',
      },
    ],
    edges: [baseEdge],
    diagnostics: [],
    work: { visitedNodes: 2, examinedEdges: 1, sourceReads: 0 },
  };

  function makeCommands(outcome: GraphWriteResult, recordOnExecute: boolean) {
    let snapshot: {
      operations: Array<{
        operationId: string;
        projectId: string;
        status: GraphWriteResult['status'];
        operationKind: 'remove-edge';
        targetId: string;
        targetKind: 'edge';
        canUndo: boolean;
      }>;
      layouts: never[];
    } = { operations: [], layouts: [] };
    const listeners = new Set<() => void>();
    const execute = vi.fn(async () => {
      if (recordOnExecute) {
        snapshot = {
          operations: [
            {
              operationId: 'op-del-1',
              projectId: baseContext.projectId,
              status: outcome.status,
              operationKind: 'remove-edge',
              targetId: baseEdge.id,
              targetKind: 'edge',
              canUndo: false,
            },
          ],
          layouts: [],
        };
        for (const listener of listeners) listener();
      }
      return outcome;
    });
    const controller = {
      execute,
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as unknown as GraphCommandController;
    return { controller, execute };
  }

  function renderDetail(controller: GraphCommandController) {
    const onDraft = vi.fn();
    const onClose = vi.fn();
    const t = (key: string) => key;
    render(
      <RelationshipDetail
        edge={baseEdge}
        result={baseResult}
        commands={controller}
        navigation={{ openEvidence: vi.fn(async () => 'opened' as const) }}
        t={t}
        draft={{}}
        onDraft={onDraft}
        onSubmit={vi.fn()}
        onSubmissionResult={vi.fn()}
        canRetainDraft={true}
        onClose={onClose}
        onRefresh={vi.fn(async () => {})}
        newOperationId={() => 'op-del-1'}
      />,
    );
    return { onDraft, onClose };
  }

  it('deletes in 2 clicks without an accordion header button and closes on applied', async () => {
    const { controller, execute } = makeCommands(
      {
        status: 'applied',
        projectId: baseContext.projectId,
        operationId: 'op-del-1',
        semanticRevision: 4,
      },
      true,
    );
    const { onDraft, onClose } = renderDetail(controller);

    fireEvent.click(screen.getByRole('tab', { name: 'edit' }));
    const deleteButtons = screen.getAllByRole('button', { name: 'deleteRelationship' });
    expect(deleteButtons).toHaveLength(1);

    fireEvent.click(deleteButtons[0]);
    fireEvent.click(screen.getByRole('button', { name: 'confirmDeleteRelationship' }));

    await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'op-del-1',
        delta: { op: 'remove-edge', edgeId: 'edge-1' },
      }),
    );
    await waitFor(() => {
      expect(onDraft).toHaveBeenCalledWith({});
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('surfaces rejected/conflict/unknown notices even when the operation is in snapshot', async () => {
    const { controller } = makeCommands(
      {
        status: 'conflict',
        projectId: baseContext.projectId,
        operationId: 'op-del-1',
        semanticRevision: 4,
        message: 'stale',
      },
      true,
    );
    const { onClose } = renderDetail(controller);

    fireEvent.click(screen.getByRole('tab', { name: 'edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'deleteRelationship' }));
    fireEvent.click(screen.getByRole('button', { name: 'confirmDeleteRelationship' }));

    expect(await screen.findByText('conflict')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'deleteRelationship' })).toBeTruthy();
  });

  it('maps unknown delete outcome to unknownResult notice without closing', async () => {
    const { controller } = makeCommands(
      {
        status: 'unknown',
        projectId: baseContext.projectId,
        operationId: 'op-del-1',
        message: 'timeout',
      },
      true,
    );
    const { onClose } = renderDetail(controller);

    fireEvent.click(screen.getByRole('tab', { name: 'edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'deleteRelationship' }));
    fireEvent.click(screen.getByRole('button', { name: 'confirmDeleteRelationship' }));

    expect((await screen.findAllByText('unknownResult')).length).toBeGreaterThanOrEqual(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});
