import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_EDIT_LOCK_ERROR_CODES as SHARED_PROJECT_EDIT_LOCK_ERROR_CODES } from '@closure/shared-contracts';
import type { CardRelationsReadResult } from '@closure/shared-contracts/contracts/character-graph-bridge';
import {
  formatProjectEditError,
  PROJECT_EDIT_LOCK_ERROR_CODES,
  stripElectronIpcInvokePrefix,
} from '../src/shared/utils/projectEditErrorDisplay';
import {
  canEditCardRelationEdge,
  canEditCardRelations,
  isCardLockedOrUnavailable,
  type ReadyCardRelationsSnapshot,
} from '../src/features/setting/cardRelationsController';
import { sanitizeCharacterGraphError } from '../src/features/characterGraph/characterGraphErrors';
import { loadLocale, SUPPORTED_LOCALES, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';

function makeReadySnapshot(
  overrides?: Partial<ReadyCardRelationsSnapshot>,
): ReadyCardRelationsSnapshot {
  return {
    status: 'ready',
    projectId: 'proj-lock-test',
    context: {
      projectId: 'proj-lock-test',
      mode: 'authored',
      horizonRef: 'h-all',
      storyTimeRef: 't-all',
      povRef: 'pov-author',
      sourceRevision: 'src-1',
      projectionRevision: 'proj-1',
      semanticRevision: 1,
    },
    fieldLocked: false,
    cardsLocked: false,
    cards: [
      {
        id: 'card-mc',
        name: 'Protagonist',
        type: 'character',
        status: 'locked',
        locked: true,
        lockScope: 'full_card',
      },
      {
        id: 'card-peer',
        name: 'Rival',
        type: 'character',
        status: 'active',
        locked: true,
        lockScope: 'core_identity',
      },
      {
        id: 'card-pov',
        name: 'Narrator',
        type: 'character',
        status: 'locked',
        locked: true,
        lockScope: 'core_identity',
      },
      {
        id: 'card-deprecated',
        name: 'Old',
        type: 'character',
        status: 'deprecated',
        locked: false,
      },
    ],
    graph: {
      nodes: [
        {
          id: 'n-mc',
          assetCardId: 'card-mc',
          label: 'Protagonist',
          type: 'character',
          locked: true,
        },
        { id: 'n-peer', assetCardId: 'card-peer', label: 'Rival', type: 'character', locked: true },
        {
          id: 'n-pov',
          assetCardId: 'card-pov',
          label: 'Narrator',
          type: 'character',
          locked: true,
        },
        {
          id: 'n-dep',
          assetCardId: 'card-deprecated',
          label: 'Old',
          type: 'character',
          locked: false,
        },
      ],
      edges: [],
    },
    ...overrides,
  } as ReadyCardRelationsSnapshot;
}

describe('projectEditErrorDisplay', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useToastStore.setState({ toasts: [] });
  });

  it('re-exports single-source PROJECT_EDIT_LOCK_ERROR_CODES from @closure/shared-contracts', () => {
    expect(PROJECT_EDIT_LOCK_ERROR_CODES).toBe(SHARED_PROJECT_EDIT_LOCK_ERROR_CODES);
    expect(PROJECT_EDIT_LOCK_ERROR_CODES).toContain('project-edit/episode-locked');
  });

  it('strips Electron IPC invoke prefixes cleanly', () => {
    expect(
      stripElectronIpcInvokePrefix(
        "Error invoking remote method 'field:sync': Error: project-edit/card-locked",
      ),
    ).toBe('project-edit/card-locked');
    expect(
      stripElectronIpcInvokePrefix('Error invoking remote method "setting:save": TypeError: boom'),
    ).toBe('boom');
    expect(stripElectronIpcInvokePrefix('plain error')).toBe('plain error');
  });

  it('translates all lock error codes across all 10 locales without leaking IPC or raw codes', async () => {
    for (const locale of SUPPORTED_LOCALES) {
      await loadLocale(locale);
      const t = (key: string, vars?: Record<string, string | number>) =>
        translate(locale, key, vars);

      for (const code of SHARED_PROJECT_EDIT_LOCK_ERROR_CODES) {
        const raw =
          code === 'project-edit/field-locked'
            ? "Error invoking remote method 'field:sync': Error: project-edit/field-locked:episode_outlines"
            : `Error invoking remote method 'field:sync': Error: ${code}`;
        const formatted = formatProjectEditError(new Error(raw), t);
        expect(formatted, `${locale} ${code}`).toBeTruthy();
        expect(formatted, `${locale} ${code}`).not.toContain('Error invoking remote method');
        expect(formatted, `${locale} ${code}`).not.toContain('project-edit/');
        expect(formatted, `${locale} ${code}`).not.toMatch(/^settingPage\.lockError\./);
        if (code === 'project-edit/field-locked') {
          expect(formatted, `${locale} field interpolation`).toContain('episode_outlines');
        }
      }

      const legacy = formatProjectEditError(
        new Error(
          "Error invoking remote method 'field:sync': Error: Field relationship_graph is locked and cannot be edited",
        ),
        t,
      );
      expect(legacy, `${locale} legacy field-locked`).toContain('relationship_graph');
      expect(legacy, `${locale} legacy field-locked`).not.toContain('Error invoking remote method');
      expect(legacy, `${locale} legacy field-locked`).not.toMatch(/^settingPage\.lockError\./);
    }
  });

  it('strips English parenthetical suffix from real fieldSyncBridge field-locked errors', async () => {
    await loadLocale('zh-CN');
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const fullBackendErr = new Error(
      "Error invoking remote method 'field:sync': Error: project-edit/field-locked:asset_cards (Field asset_cards is locked and cannot be edited)",
    );
    const msg = formatProjectEditError(fullBackendErr, t);
    expect(msg).toBe(
      translate('zh-CN', 'settingPage.lockError.fieldLocked', { field: 'asset_cards' }),
    );
    expect(msg).toContain('asset_cards');
    expect(msg).not.toContain('Field');
    expect(msg).not.toContain('is locked');
    expect(msg).not.toContain('project-edit/');
    expect(msg).not.toContain('Error invoking remote method');

    const bareFallbackErr =
      'field-locked:scene_graph (Field scene_graph is locked and cannot be edited)';
    const bareMsg = formatProjectEditError(bareFallbackErr, t);
    expect(bareMsg).toBe(
      translate('zh-CN', 'settingPage.lockError.fieldLocked', { field: 'scene_graph' }),
    );
    expect(bareMsg).not.toContain('Field');
    expect(bareMsg).not.toContain('is locked');
  });

  it('strips Electron IPC wrapper even for unrecognized errors', () => {
    const t = (key: string) => key;
    const out = formatProjectEditError(
      new Error("Error invoking remote method 'field:sync': Error: unexpected-storage-conflict"),
      t,
    );
    expect(out).toBe('unexpected-storage-conflict');
    expect(out).not.toContain('Error invoking remote method');
  });

  it('integrates with sanitizeCharacterGraphError when rootT is supplied', async () => {
    await loadLocale('zh-CN');
    const graphT = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', `characterGraph.${key}`, vars);
    const rootT = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const msg = sanitizeCharacterGraphError(
      new Error(
        "Error invoking remote method 'character-graph:apply': Error: project-edit/relation-edge-locked",
      ),
      graphT,
      rootT,
    );
    expect(msg).toBe(translate('zh-CN', 'settingPage.lockError.relationEdgeLocked'));
    expect(msg).not.toContain('project-edit/');
    expect(msg).not.toContain('Error invoking remote method');
  });

  it('surfaces localized lock toast instead of raw IPC error from creativeFieldsSlice toggleFieldLock rollback', async () => {
    await loadLocale('zh-CN');
    const toggleFieldLockMock = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method 'field:toggle-lock': Error: project-edit/field-locked:scene_graph",
      );
    });
    vi.stubGlobal('window', {
      closureDesktop: {
        setting: {
          syncField: vi.fn(),
          toggleFieldLock: toggleFieldLockMock,
          applyAgentFieldPatch: vi.fn(),
        },
      },
    });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-toast-test',
        name: 'Lock Test Book',
        path: 'C:/tmp/lock-test-book',
        type: 'novel',
      },
      fieldMetadata: {
        scene_graph: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
      },
    });
    useToastStore.setState({ toasts: [] });

    useAppStore.getState().toggleFieldLock('scene_graph');
    await vi.waitFor(() => {
      expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
    });

    const toastMessage = useToastStore.getState().toasts.at(-1)?.message ?? '';
    expect(toastMessage).not.toContain('Error invoking remote method');
    expect(toastMessage).not.toContain('project-edit/');
    expect(toastMessage).toContain('scene_graph');
    expect(useAppStore.getState().fieldMetadata.scene_graph?.locked).toBe(false);
  });
});

describe('cardRelationsController author-side lock relaxation', () => {
  it('treats locked cards as available and only blocks missing or deprecated cards', () => {
    expect(isCardLockedOrUnavailable(undefined)).toBe(true);
    expect(isCardLockedOrUnavailable({ status: 'deprecated', locked: false })).toBe(true);
    expect(isCardLockedOrUnavailable({ status: 'locked', locked: true })).toBe(false);
    expect(isCardLockedOrUnavailable({ status: 'active', locked: true })).toBe(false);
  });

  it('allows author to edit relations on locked protagonist, peer, node, edge, and perspective card', () => {
    const snapshot = makeReadySnapshot();
    const baseCheck = canEditCardRelations({
      readOnly: false,
      card: { id: 'card-mc', status: 'locked', locked: true },
      snapshot,
      nodeMappingStatus: 'mapped',
      busy: false,
      unresolved: null,
    });
    expect(baseCheck).toEqual({ allowed: true });

    const edgeCheck = canEditCardRelationEdge({
      baseCheck,
      snapshot,
      edge: {
        id: 'edge-1',
        orientation: 'outbound',
        peerNodeId: 'n-peer',
        peerCardId: 'card-peer',
        peerCardName: 'Rival',
        peerFallbackLabel: 'Rival',
        canOpenPeerCard: true,
        missingEndpoint: false,
        relationType: 'rivalry',
        actuality: 'established',
        direction: 'directed',
        assertionKind: 'subjective',
        perspectiveCardId: 'card-pov',
        locked: true,
        hasConflict: false,
      },
    });
    expect(edgeCheck).toEqual({ allowed: true });
  });

  it('still blocks sandbox readOnly, domain fieldLocked, cardsLocked, and deprecated cards', () => {
    const snapshot = makeReadySnapshot();
    expect(
      canEditCardRelations({
        readOnly: true,
        card: { id: 'card-mc', status: 'active', locked: false },
        snapshot,
        nodeMappingStatus: 'mapped',
        busy: false,
        unresolved: null,
      }),
    ).toEqual({ allowed: false, reason: 'cards-locked' });

    expect(
      canEditCardRelations({
        readOnly: false,
        card: { id: 'card-deprecated', status: 'deprecated', locked: false },
        snapshot,
        nodeMappingStatus: 'mapped',
        busy: false,
        unresolved: null,
      }),
    ).toEqual({ allowed: false, reason: 'card-deprecated' });

    expect(
      canEditCardRelations({
        readOnly: false,
        card: { id: 'card-mc', status: 'active', locked: false },
        snapshot: makeReadySnapshot({ fieldLocked: true }) as CardRelationsReadResult,
        nodeMappingStatus: 'mapped',
        busy: false,
        unresolved: null,
      }),
    ).toEqual({ allowed: false, reason: 'field-locked' });

    expect(
      canEditCardRelations({
        readOnly: false,
        card: { id: 'card-mc', status: 'active', locked: false },
        snapshot: makeReadySnapshot({ cardsLocked: true }) as CardRelationsReadResult,
        nodeMappingStatus: 'mapped',
        busy: false,
        unresolved: null,
      }),
    ).toEqual({ allowed: false, reason: 'cards-locked' });

    const baseCheck = canEditCardRelations({
      readOnly: false,
      card: { id: 'card-mc', status: 'active', locked: false },
      snapshot,
      nodeMappingStatus: 'mapped',
      busy: false,
      unresolved: null,
    });
    expect(
      canEditCardRelationEdge({
        baseCheck,
        snapshot,
        edge: {
          id: 'edge-dep',
          orientation: 'outbound',
          peerNodeId: 'n-dep',
          peerCardId: 'card-deprecated',
          peerCardName: 'Old',
          peerFallbackLabel: 'Old',
          canOpenPeerCard: true,
          missingEndpoint: false,
          relationType: 'family',
          actuality: 'established',
          direction: 'directed',
          assertionKind: 'objective',
          hasConflict: false,
        },
      }),
    ).toEqual({ allowed: false, reason: 'card-deprecated' });
  });
});
