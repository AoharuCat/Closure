// Optional current-author images must survive the real graph parser without becoming historical disclosures or blocking text actions.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cytoscape, { type Core, type CytoscapeOptions } from 'cytoscape';
import type { GraphNodeAvatar } from '@closure/shared-contracts/contracts/character-graph';
import type { CharacterGraphCharacterChoices } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { CharacterGraphPanel } from '../src/features/characterGraph/CharacterGraphPanel';
import { GraphCanvas } from '../src/features/characterGraph/GraphCanvas';
import { graphAvatarUrl } from '../src/features/characterGraph/GraphAvatar';
import {
  graphContextKey,
  validateGraphResult,
} from '../src/features/characterGraph/domain/projection';
import type {
  GraphContext,
  GraphLayout,
  GraphNode,
  GraphProducerPort,
  GraphRequest,
  QualifiedGraphResult,
} from '../src/features/characterGraph/domain/types';
import {
  mountCytoscape,
  type CanvasGraph,
  type CytoscapeFactory,
} from '../src/features/characterGraph/engine/cytoscapeAdapter';
import type { GraphNavigationPort, GraphTranslator } from '../src/features/characterGraph/uiTypes';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const projectPath = 'C:/private/Work % #';
const hash = 'a'.repeat(64);
const image: GraphNodeAvatar = {
  assetId: 'managed-asset',
  version: 3,
  useRevision: 7,
  relativePath: `assets/images/studio-${hash}.png`,
  sha256: hash,
};
const context: GraphContext = {
  projectId: '12345',
  mode: 'authored',
  horizonRef: 'issued-h',
  storyTimeRef: 'issued-t',
  povRef: 'issued-pov',
  sourceRevision: 'native-source',
  projectionRevision: 'native-projection',
  semanticRevision: 4,
};
function request(mode: GraphContext['mode'] = 'authored'): GraphRequest {
  return {
    requestId: 'view-avatar',
    context: { ...context, mode },
    focusNodeIds: ['node-a'],
    direction: 'both',
    budget: { maxNodes: 2, maxEdges: 2, maxDepth: 1, maxWork: 10 },
  };
}
function response(
  req: GraphRequest,
  avatar: GraphNodeAvatar | undefined = image,
): QualifiedGraphResult {
  const key = graphContextKey(req.context);
  return {
    requestId: req.requestId,
    context: req.context,
    qualification: { kind: 'producer-qualified', contextKey: key },
    scope: { kind: 'local', focusNodeIds: req.focusNodeIds, depth: 1 },
    completeness: 'complete',
    nodes: [
      {
        id: 'node-a',
        assetCardId: 'card-a',
        label: 'Ada, complete character name',
        type: 'character',
        aliases: [],
        status: 'available',
        locked: false,
        qualificationKey: key,
        ...(avatar ? { avatar } : {}),
      },
    ],
    edges: [],
    diagnostics: [],
    work: { visitedNodes: 1, examinedEdges: 0, sourceReads: 1 },
  };
}
const layout: GraphLayout = {
  version: 1,
  projectId: context.projectId,
  revision: 2,
  positions: { 'node-a': { x: 40, y: 80 } },
  hiddenNodeIds: [],
  collapsedNodeIds: [],
  viewport: { x: 7, y: 9, zoom: 1.5 },
};
const t: GraphTranslator = (key, values) =>
  key === 'actionForCharacter' ? `${values?.action} ${values?.name}` : key;
const cores: Core[] = [];
function headlessFactory(capture?: (options: CytoscapeOptions) => void): CytoscapeFactory {
  return (options) => {
    capture?.(options);
    const core = cytoscape({ ...options, headless: true, styleEnabled: false });
    cores.push(core);
    return core;
  };
}
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  cleanup();
  for (const core of cores.splice(0)) if (!core.destroyed()) core.destroy();
  vi.unstubAllGlobals();
});

describe('qualified graph avatar consumer', () => {
  it('preserves the exact optional authored media version through the actual result parser', () => {
    const req = request(),
      raw = response(req),
      parsed = validateGraphResult(req, raw);
    expect(parsed.nodes[0].avatar).toStrictEqual(image);
    expect(parsed.nodes[0].assetCardId).toBe('card-a');
    expect(parsed.nodes[0].id).toBe('node-a');
    expect(parsed.context).toStrictEqual(raw.context);
    expect(parsed.edges).toStrictEqual(raw.edges);
  });

  it('keeps a node with no media fully represented as text', () => {
    const req = request(),
      raw = response(req);
    delete raw.nodes[0].avatar;
    const parsed = validateGraphResult(req, raw);
    expect(parsed.nodes).toStrictEqual(raw.nodes);
    expect(parsed.nodes[0].label).toBe('Ada, complete character name');
    expect(graphAvatarUrl(projectPath, 'authored', parsed.nodes[0])).toBeUndefined();
  });

  it('drops malformed or unsafe optional media without dropping semantic nodes', () => {
    const req = request();
    for (const bad of [
      { ...image, relativePath: '../outside.png' },
      { ...image, relativePath: 'https://example.test/image.png' },
      { ...image, sha256: 'b'.repeat(64) },
      { ...image, version: 0 },
      { ...image, useRevision: Number.NaN },
    ]) {
      const parsed = validateGraphResult(req, response(req, bad));
      expect(parsed.nodes[0].avatar).toBeUndefined();
      expect(parsed.nodes[0].assetCardId).toBe('card-a');
      expect(parsed.completeness).toBe('complete');
    }
  });

  it('removes current author media from history and belief even when a transport sends it', () => {
    for (const mode of ['history', 'belief'] as const) {
      const req = request(mode),
        raw = response(req),
        parsed = validateGraphResult(req, raw);
      expect(parsed.nodes[0].avatar).toBeUndefined();
      expect(parsed.nodes[0].label).toBe(raw.nodes[0].label);
      expect(graphAvatarUrl(projectPath, mode, raw.nodes[0])).toBeUndefined();
    }
  });

  it('keeps non-character and unavailable identity nodes text-only', () => {
    const req = request();
    for (const patch of [
      { type: 'location' as const },
      { status: 'ambiguous' as const },
      { status: 'missing-card' as const },
    ]) {
      const raw = response(req);
      Object.assign(raw.nodes[0], patch);
      const parsed = validateGraphResult(req, raw);
      expect(parsed.nodes[0].avatar).toBeUndefined();
      expect(graphAvatarUrl(projectPath, 'authored', raw.nodes[0])).toBeUndefined();
    }
  });

  it('uses the existing safe URL encoder and requires the actual current-work root', () => {
    const node: GraphNode = response(request()).nodes[0];
    expect(graphAvatarUrl(projectPath, 'authored', node)).toBe(
      `closure-file:///C:/private/Work%20%25%20%23/${image.relativePath}`,
    );
    expect(graphAvatarUrl(undefined, 'authored', node)).toBeUndefined();
  });

  it('shows a decorative avatar beside the full label and keeps card actions usable after image failure', async () => {
    const producer: GraphProducerPort = { query: vi.fn(async (req) => response(req)) };
    const navigation: GraphNavigationPort = {
      openCharacter: vi.fn(async () => 'unavailable' as const),
      openEvidence: vi.fn(async () => 'unavailable' as const),
    };
    const characterChoices: CharacterGraphCharacterChoices = {
      projectId: context.projectId,
      characters: [{ nodeId: 'node-a', card: { id: 'card-a', name: 'Ada', type: 'character' } }],
      unmappedCharacters: [],
    };
    const rendered = render(
      <ClosureFluentProvider>
        <CharacterGraphPanel
          context={context}
          mediaProjectPath={projectPath}
          options={{
            horizons: [{ value: context.horizonRef, label: 'h' }],
            times: [{ value: context.storyTimeRef, label: 't' }],
            viewpoints: [{ value: context.povRef, label: 'pov' }],
          }}
          initialFocusNodeId="node-a"
          producer={producer}
          characterChoices={characterChoices}
          navigation={navigation}
          layout={layout}
          engine={headlessFactory()}
          themeKey="theme"
          t={t}
          onContextChange={async () => {}}
          onRefreshContext={async () => {}}
          newOperationId={() => 'never-generated'}
        />
      </ClosureFluentProvider>,
    );
    await screen.findByRole('button', { name: /^Ada, complete character name/ });
    const img = rendered.container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('alt', '');
    expect(img).toHaveAttribute('aria-hidden', 'true');
    fireEvent.error(img!);
    expect(rendered.container.querySelector('img')).toBeNull();
    expect(screen.getByRole('button', { name: /^Ada, complete character name/ })).toBeEnabled();
    fireEvent.click(
      screen.getByRole('button', { name: 'openCharacter Ada, complete character name' }),
    );
    await waitFor(() =>
      expect(navigation.openCharacter).toHaveBeenCalledWith(
        expect.objectContaining(context),
        'card-a',
        expect.any(Object),
      ),
    );
    expect(screen.queryByText('layoutDirty')).toBeNull();
  });

  it('updates and clears actual Cytoscape image data without changing identity label or retained view state', () => {
    const captured: CytoscapeOptions[] = [],
      callbacks = {
        selectNode: vi.fn(),
        selectEdge: vi.fn(),
        moveNode: vi.fn(),
        moveViewport: vi.fn(),
      };
    const handle = mountCytoscape(
      headlessFactory((options) => captured.push(options)),
      document.createElement('div'),
      {
        text: '#111111',
        surface: '#ffffff',
        line: '#777777',
        accent: '#222222',
        font: 'sans-serif',
      },
      callbacks,
    );
    const base: CanvasGraph = {
      nodes: [{ id: 'node-a', label: 'Full text node', orphan: false }],
      edges: [],
    };
    handle.update(base, layout.positions, layout.viewport);
    const core = cores.at(-1)!;
    for (const avatarUrl of ['orison-file:///first.png', 'orison-file:///second.png', undefined]) {
      handle.update(
        { ...base, nodes: [{ ...base.nodes[0], avatarUrl }] },
        layout.positions,
        layout.viewport,
      );
      const node = core.getElementById('node:node-a');
      expect(node.data('avatarImage')).toBe(avatarUrl ?? '');
      expect(node.data('avatar')).toBe(avatarUrl ? 1 : 0);
      expect(node.data('label')).toBe('Full text node');
      expect(node.position()).toStrictEqual({ x: 40, y: 80 });
      expect(core.pan()).toStrictEqual({ x: 7, y: 9 });
      expect(core.zoom()).toBe(1.5);
    }
    expect(captured[0].style).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          selector: 'node[avatar = 1]',
          style: expect.objectContaining({ 'background-image': 'data(avatarImage)' }),
        }),
      ]),
    );
    expect(callbacks.moveNode).not.toHaveBeenCalled();
    expect(callbacks.moveViewport).not.toHaveBeenCalled();
    handle.destroy();
  });

  it('forwards only the qualified URL map into the existing canvas lifecycle and clears it on update', () => {
    const callbacks = { selectNode: vi.fn(), selectEdge: vi.fn(), moveNode: vi.fn() },
      factory = headlessFactory();
    const graph: CanvasGraph = {
      nodes: [{ id: 'node-a', label: 'Text retained', orphan: false }],
      edges: [],
    };
    const url = graphAvatarUrl(projectPath, 'authored', response(request()).nodes[0])!;
    const rendered = render(
      <GraphCanvas
        factory={factory}
        graph={graph}
        avatars={new Map([['node-a', url]])}
        positions={layout.positions}
        viewport={layout.viewport}
        callbacks={callbacks}
        themeKey="theme"
        t={t}
      />,
    );
    const core = cores.at(-1)!;
    expect(core.getElementById('node:node-a').data('avatarImage')).toBe(url);
    rendered.rerender(
      <GraphCanvas
        factory={factory}
        graph={graph}
        positions={layout.positions}
        viewport={layout.viewport}
        callbacks={callbacks}
        themeKey="theme"
        t={t}
      />,
    );
    expect(cores.at(-1)).toBe(core);
    expect(core.getElementById('node:node-a').data('avatarImage')).toBe('');
    expect(core.getElementById('node:node-a').data('label')).toBe('Text retained');
    rendered.unmount();
    expect(core.destroyed()).toBe(true);
  });
});
