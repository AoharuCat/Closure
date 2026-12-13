/** B1: layout preferences survive restart, while project-specific surfaces reset. */
import { createStore } from 'zustand/vanilla';
import { beforeEach, describe, expect, it } from 'vitest';
import { createPanelsSlice, type PanelsSlice } from '../src/shared/store/panelsSlice';
import { runProjectResets } from '../src/shared/store/resetRegistry';

const makeStore = () => createStore<PanelsSlice>()(createPanelsSlice);
beforeEach(() => {
  localStorage.clear();
});

describe('workspace layout preferences', () => {
  it('starts with files collapsed and the workbench discoverable', () => {
    // M-P1-28: navigationExpanded defaults to null (responsive auto mode) until pinned
    expect(makeStore().getState()).toMatchObject({
      projectTreeOpen: false,
      agentPanelOpen: true,
      navigationExpanded: null,
    });
  });

  it('restores explicit booleans and widths after recreating the store', () => {
    const store = makeStore();
    store.getState().setProjectTreeOpen(true);
    store.getState().setProjectTreeWidth(260);
    store.getState().setAgentPanelOpen(false);
    store.getState().setAgentPanelWidth(410);
    store.getState().setNavigationExpanded(false);
    expect(makeStore().getState()).toMatchObject({
      projectTreeOpen: true,
      projectTreeWidth: 260,
      agentPanelOpen: false,
      agentPanelWidth: 410,
      navigationExpanded: false,
    });
  });

  it('rejects malformed preferences and clamps finite restored widths', () => {
    localStorage.setItem('closure_projectTreeOpen', '"false"');
    localStorage.setItem('closure_agentPanelOpen', 'null');
    localStorage.setItem('closure_navigationExpanded', '{}');
    localStorage.setItem('closure_projectTreeWidth', '-25');
    localStorage.setItem('closure_agentPanelWidth', '"large"');
    const store = makeStore();
    expect(store.getState()).toMatchObject({
      projectTreeOpen: false,
      agentPanelOpen: true,
      navigationExpanded: null,
      projectTreeWidth: 160,
      agentPanelWidth: 360,
    });
    store.getState().setAgentPanelWidth(Number.NaN);
    store.getState().setProjectTreeWidth(Number.POSITIVE_INFINITY);
    expect(store.getState()).toMatchObject({ projectTreeWidth: 160, agentPanelWidth: 360 });
  });

  it('resets project views without losing manual layout preferences', () => {
    const store = makeStore();
    store.getState().setActiveSidebarPanel('search');
    store.getState().setAgentPanelOpen(false);
    store.getState().setNavigationExpanded(true);
    store.setState({
      mainView: 'files',
      agentExpanded: true,
      splitDirection: 'horizontal',
      splitFilePath: '/old.md',
    });
    runProjectResets();
    expect(store.getState()).toMatchObject({
      mainView: 'page',
      agentExpanded: false,
      splitDirection: 'none',
      splitFilePath: null,
      activeSidebarPanel: 'explorer',
      projectTreeOpen: true,
      agentPanelOpen: false,
      navigationExpanded: true,
    });
  });
});
