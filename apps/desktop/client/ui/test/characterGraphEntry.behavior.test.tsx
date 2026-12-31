import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetCard } from '@closure/shared-contracts';
import { CardForm } from '../src/features/setting/CardForm';
import { SideNav } from '../src/features/side-nav/SideNav';
import { buildCommandRegistry } from '../src/features/command-palette/commandRegistry';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const project = {
  projectId: 'work-a',
  name: 'Work A',
  path: '/private/work-a',
  type: 'novel' as const,
};
const card: AssetCard = {
  id: 'card-a',
  name: '同名人物',
  type: 'character',
  status: 'draft',
  tags: [],
  relationships: [],
  sourceRefs: [],
};

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useAppStore.setState({
    currentProject: project,
    resolvedLocale: 'en-US',
    activePage: 'setting',
    mainView: 'page',
    characterGraphTarget: null,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('character graph workspace entry', () => {
  it('navigates from the existing side navigation next to settings without reopening files', () => {
    const selected = vi.fn();
    render(
      <ClosureFluentProvider>
        <SideNav onSelectPage={selected} />
      </ClosureFluentProvider>,
    );
    const entry = screen.getByRole('button', { name: 'Character relationships' });
    const setting = screen.getByRole('button', { name: 'Codex' });
    expect(setting.closest('.icon-rail-slot')?.parentElement?.nextElementSibling).toBe(
      entry.closest('.icon-rail-slot')?.parentElement,
    );
    fireEvent.click(entry);
    expect(useAppStore.getState()).toMatchObject({
      activePage: 'character_graph',
      mainView: 'page',
      characterGraphTarget: null,
    });
    expect(entry).toHaveAttribute('aria-current', 'page');
    expect(selected).toHaveBeenCalledTimes(1);
  });

  it('exposes a command palette route through the existing navigation action', () => {
    const noop = vi.fn();
    const commands = buildCommandRegistry({
      t: (key) => key,
      openSettings: noop,
      openAbout: noop,
      checkForUpdate: noop,
      toggleProjectTree: noop,
      toggleBottomPanel: noop,
      newProject: noop,
      openProject: noop,
      saveFile: noop,
      closeFile: noop,
      reopenClosed: noop,
      navigate: (page) => useAppStore.getState().setActivePage(page),
    });
    const command = commands.find((item) => item.id === 'page:character_graph');
    expect(command?.label).toBe('characterGraph.title');
    command!.handler();
    expect(useAppStore.getState().activePage).toBe('character_graph');
  });

  it('opens an empty character card using its exact card locator without editing its data', () => {
    const save = vi.fn();
    render(
      <ClosureFluentProvider>
        <CardForm card={card} onSave={save} />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View in relationship graph' }));
    expect(useAppStore.getState()).toMatchObject({
      activePage: 'character_graph',
      mainView: 'page',
      characterGraphTarget: { projectPath: project.path, assetCardId: card.id },
    });
    expect(useAppStore.getState().characterGraphTarget).not.toHaveProperty('nodeId');
    expect(save).not.toHaveBeenCalled();
    expect(card.relationships).toEqual([]);
  });

  it('keeps character graph navigation available when the card is read-only', () => {
    render(
      <ClosureFluentProvider>
        <CardForm card={card} onSave={vi.fn()} readOnly />
      </ClosureFluentProvider>,
    );
    expect(screen.getByRole('button', { name: 'View in relationship graph' })).toBeEnabled();
  });

  it('does not offer the character entry on a non-character card', () => {
    const location: AssetCard = {
      id: 'location-a',
      name: '旧城',
      type: 'location',
      status: 'draft',
      tags: [],
      relationships: [],
      sourceRefs: [],
    };
    render(
      <ClosureFluentProvider>
        <CardForm card={location} onSave={vi.fn()} />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByRole('button', { name: 'View in relationship graph' })).toBeNull();
  });

  it('does not open a character graph without a selected work', () => {
    useAppStore.setState({ currentProject: null });
    render(
      <ClosureFluentProvider>
        <CardForm card={card} onSave={vi.fn()} />
      </ClosureFluentProvider>,
    );
    expect(screen.getByRole('button', { name: 'View in relationship graph' })).toBeDisabled();
    expect(useAppStore.getState().characterGraphTarget).toBeNull();
  });

  it('creates a fresh entry request and clears the card target on ordinary navigation', () => {
    const state = useAppStore.getState();
    state.openCharacterGraph(project.path, card.id);
    const first = useAppStore.getState().characterGraphTarget!.requestId;
    state.openCharacterGraph(project.path, card.id);
    expect(useAppStore.getState().characterGraphTarget!.requestId).toBeGreaterThan(first);
    state.setActivePage('overview');
    expect(useAppStore.getState().characterGraphTarget).toBeNull();
  });

  it('resets the transient card target through the actual project-switch subscription', () => {
    useAppStore.getState().openCharacterGraph(project.path, card.id);
    act(() =>
      useAppStore.setState({
        currentProject: {
          ...project,
          projectId: 'work-b',
          name: 'Work B',
          path: '/private/work-b',
        },
      }),
    );
    expect(useAppStore.getState().characterGraphTarget).toBeNull();
    expect(localStorage.getItem('closure_characterGraphTarget')).toBeNull();
  });
});
