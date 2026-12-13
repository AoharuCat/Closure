import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CytoscapeOptions, LayoutOptions } from 'cytoscape';
import { GraphCanvas } from '../src/features/characterGraph/GraphCanvas';
import {
  buildGraphLayoutOptions,
  mountCytoscape,
  type CanvasGraph,
  type CyCore,
  type CyElement,
} from '../src/features/characterGraph/engine/cytoscapeAdapter';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

function createStubCyCore() {
  const elements = new Map<
    string,
    { data: Record<string, unknown>; pos: { x: number; y: number } }
  >();
  const layoutCalls: LayoutOptions[] = [];
  const styleCalls: unknown[] = [];
  const styleUpdateSpy = vi.fn();
  const resizeSpy = vi.fn();
  const fitSpy = vi.fn();
  const destroySpy = vi.fn();
  let panState = { x: 0, y: 0 };
  let zoomState = 1;

  const makeElement = (id: string): CyElement => ({
    id: () => id,
    empty: () => !elements.has(id),
    data: () => (elements.get(id)?.data ?? { id, domainId: '' }) as ReturnType<CyElement['data']>,
    json: ({ data }) => {
      const entry = elements.get(id);
      if (entry) entry.data = { ...entry.data, ...data };
    },
    position: ((value?: { x: number; y: number }) => {
      const entry = elements.get(id);
      if (value) {
        if (entry) entry.pos = { ...value };
        return undefined as unknown as { x: number; y: number };
      }
      return entry?.pos ?? { x: 0, y: 0 };
    }) as CyElement['position'],
    remove: () => {
      elements.delete(id);
    },
  });

  const core: CyCore = {
    add: (defs) => {
      for (const def of defs) {
        const id = String(def.data.id);
        elements.set(id, { data: { ...def.data }, pos: { x: 0, y: 0 } });
      }
    },
    getElementById: (id) => makeElement(id),
    elements: () => ({
      forEach: (fn) => {
        for (const id of [...elements.keys()]) fn(makeElement(id));
      },
    }),
    batch: (fn) => fn(),
    layout: (opts) => {
      layoutCalls.push(opts);
      return { run: vi.fn(), stop: vi.fn() };
    },
    style: (sheet) => {
      styleCalls.push(sheet);
      return { update: styleUpdateSpy };
    },
    on: vi.fn(),
    off: vi.fn(),
    pan: ((val?: { x: number; y: number }) => {
      if (val) {
        panState = { ...val };
        return undefined as unknown as { x: number; y: number };
      }
      return { ...panState };
    }) as CyCore['pan'],
    zoom: ((val?: number) => {
      if (typeof val === 'number') {
        zoomState = val;
        return undefined as unknown as number;
      }
      return zoomState;
    }) as CyCore['zoom'],
    fit: fitSpy,
    resize: resizeSpy,
    destroy: destroySpy,
  };

  return { core, layoutCalls, styleCalls, styleUpdateSpy, resizeSpy, fitSpy, destroySpy };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('characterGraph hot theme update & 0-edge isolated layout', () => {
  it('uses circle/grid layout for 0-edge isolated graphs and breadthfirst when edges exist', () => {
    const smallIsolated: CanvasGraph = {
      nodes: [
        { id: 'n1', label: 'A', orphan: true },
        { id: 'n2', label: 'B', orphan: true },
        { id: 'n3', label: 'C', orphan: true },
      ],
      edges: [],
    };
    expect(buildGraphLayoutOptions(smallIsolated).name).toBe('circle');

    const largeIsolated: CanvasGraph = {
      nodes: Array.from({ length: 8 }, (_, idx) => ({
        id: `n${idx}`,
        label: `N${idx}`,
        orphan: true,
      })),
      edges: [],
    };
    expect(buildGraphLayoutOptions(largeIsolated).name).toBe('grid');

    const connected: CanvasGraph = {
      nodes: [
        { id: 'n1', label: 'A', orphan: false },
        { id: 'n2', label: 'B', orphan: false },
      ],
      edges: [{ id: 'e1', from: 'n1', to: 'n2', label: 'ally', uncertain: false }],
    };
    expect(buildGraphLayoutOptions(connected).name).toBe('breadthfirst');

    const stub = createStubCyCore();
    const handle = mountCytoscape(
      () => stub.core,
      document.createElement('div'),
      { text: '#111', surface: '#fff', line: '#777', accent: '#2563eb', font: 'sans-serif' },
      { selectNode: vi.fn(), selectEdge: vi.fn(), moveNode: vi.fn() },
    );
    handle.update(smallIsolated, {}, undefined, true);
    expect(stub.layoutCalls.at(-1)?.name).toBe('circle');
    handle.destroy();
  });

  it('hot-updates cy.style on theme switch without destroying Cytoscape instance and runs rAF resize + silent fit', () => {
    const stub = createStubCyCore();
    const factory = vi.fn((_opts: CytoscapeOptions) => stub.core);
    const pendingRafs = new Map<number, FrameRequestCallback>();
    let rafId = 1;
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      const id = rafId++;
      pendingRafs.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.fn((id: number) => {
      pendingRafs.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);

    const graph: CanvasGraph = {
      nodes: [
        { id: 'char-rice-shower', label: '米浴', orphan: false },
        { id: 'char-mihono-bourbon', label: '美浦波旁', orphan: false },
      ],
      edges: [
        {
          id: 'edge-1',
          from: 'char-mihono-bourbon',
          to: 'char-rice-shower',
          label: '密约护短',
          uncertain: false,
        },
      ],
    };
    const moveViewportSpy = vi.fn();
    const callbacks = {
      selectNode: vi.fn(),
      selectEdge: vi.fn(),
      moveNode: vi.fn(),
      moveViewport: moveViewportSpy,
    };

    const view = render(
      <ClosureFluentProvider>
        <GraphCanvas
          factory={factory}
          graph={graph}
          positions={{}}
          autoFitKey="dual:actual:ep-03:all:2:1"
          themeKey="light:default"
          callbacks={callbacks}
          t={(k) => k}
        />
      </ClosureFluentProvider>,
    );

    expect(factory).toHaveBeenCalledTimes(1);
    expect(stub.destroySpy).not.toHaveBeenCalled();
    expect(stub.styleCalls).toHaveLength(0);
    stub.resizeSpy.mockClear();
    stub.fitSpy.mockClear();
    moveViewportSpy.mockClear();

    // Switch theme: MUST hot-update cy.style(...) without destroying or rebuilding Cytoscape!
    view.rerender(
      <ClosureFluentProvider>
        <GraphCanvas
          factory={factory}
          graph={graph}
          positions={{}}
          autoFitKey="dual:actual:ep-03:all:2:1"
          themeKey="dark:default"
          callbacks={callbacks}
          t={(k) => k}
        />
      </ClosureFluentProvider>,
    );

    expect(factory).toHaveBeenCalledTimes(1);
    expect(stub.destroySpy).not.toHaveBeenCalled();
    expect(stub.styleCalls).toHaveLength(1);
    expect(stub.styleUpdateSpy).toHaveBeenCalledTimes(1);
    expect(pendingRafs.size).toBe(1);

    // Flush rAF: must execute resize() + silent fit() with zero dirty moveViewport callback
    for (const [id, cb] of [...pendingRafs.entries()]) {
      pendingRafs.delete(id);
      cb(16);
    }
    expect(stub.resizeSpy).toHaveBeenCalled();
    expect(stub.fitSpy).toHaveBeenCalledWith(undefined, 56);
    expect(moveViewportSpy).not.toHaveBeenCalled();

    // Trigger another theme switch and unmount before rAF fires -> pending rAF must be cancelled cleanly
    view.rerender(
      <ClosureFluentProvider>
        <GraphCanvas
          factory={factory}
          graph={graph}
          positions={{}}
          autoFitKey="dual:actual:ep-03:all:2:1"
          themeKey="light:sakura"
          callbacks={callbacks}
          t={(k) => k}
        />
      </ClosureFluentProvider>,
    );
    expect(pendingRafs.size).toBe(1);
    view.unmount();
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(stub.destroySpy).toHaveBeenCalledTimes(1);
  });
});
