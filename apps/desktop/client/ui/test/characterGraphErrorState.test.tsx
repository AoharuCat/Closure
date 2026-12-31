import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CharacterGraphElectronAPI } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { CharacterGraphWorkspace } from '../src/features/characterGraph/CharacterGraphWorkspace';
import {
  normalizeOpaqueCytoscapeColor,
  readCanvasTheme,
} from '../src/features/characterGraph/GraphCanvas';
import { buildCytoscapeStylesheet } from '../src/features/characterGraph/engine/cytoscapeAdapter';
import { sanitizeCharacterGraphError } from '../src/features/characterGraph/characterGraphErrors';
import { characterGraphRead } from '../src/shared/api/characterGraph';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const project = {
  projectId: '00000',
  name: '魔法少女米浴',
  path: '/showcase/magical-girl-rice-shower',
  type: 'novel' as const,
  isSandboxShowcase: true,
};

function makeDesktopStub(bootstrapMock: CharacterGraphElectronAPI['bootstrapCharacterGraph']) {
  const unused = vi.fn(async () => {
    throw new Error('unused');
  });
  return {
    characterGraph: {
      bootstrapCharacterGraph: bootstrapMock,
      readCardTemporalState: unused,
      readCharacterGraphSelectionOptions: unused,
      selectCharacterGraphContext: unused,
      resolveCharacterGraphContext: unused,
      queryCharacterGraph: unused,
      cancelCharacterGraphRead: vi.fn(async () => {}),
      openCharacterGraphEvidence: unused,
      openCharacterGraphCharacter: unused,
      readCharacterGraphLayout: unused,
      readCharacterGraphCharacters: unused,
      readCharacterGraphRecovery: unused,
      inspectCharacterGraphMutation: unused,
      applyCharacterGraphMutation: unused,
      undoCharacterGraphMutation: unused,
      reconcileCharacterGraphMutation: unused,
      saveCharacterGraphLayout: unused,
      reconcileCharacterGraphLayout: unused,
      admitCharacterGraphCharacters: unused,
      reconcileCharacterGraphCharacterAdmission: unused,
    },
  };
}

describe('sanitizeCharacterGraphError', () => {
  const t = (key: string, values?: Record<string, string | number>) =>
    values?.reason ? `${key}:${values.reason}` : key;

  it('strips Electron IPC wrapper and maps showcase-sandbox-readonly to sandboxReadonlyReason', () => {
    const err = new Error(
      "Error invoking remote method 'character-graph:bootstrap': Error: showcase-sandbox-readonly",
    );
    expect(sanitizeCharacterGraphError(err, t)).toBe('sandboxReadonlyReason');
  });

  it('strips Electron IPC wrapper, SQLite codes, file paths, and stack traces into errorFallback', () => {
    const ipcCrash = new Error(
      "Error invoking remote method 'character-graph:bootstrap': Error: SQLITE_CANTOPEN: unable to open database\n    at openDb (C:\\workspace\\example\\db.ts:42:9)",
    );
    expect(sanitizeCharacterGraphError(ipcCrash, t)).toBe('errorFallback');
    expect(sanitizeCharacterGraphError(new Error(''), t)).toBe('errorFallback');
    expect(sanitizeCharacterGraphError(null, t)).toBe('errorFallback');
    expect(
      sanitizeCharacterGraphError(
        new Error('TypeError: boom\n    at foo (/Users/dev/x.ts:1:1)'),
        t,
      ),
    ).toBe('errorFallback');
  });

  it('preserves structured native unavailability reasons for known domain states', () => {
    expect(sanitizeCharacterGraphError('author-plan-episode-unavailable', t)).toBe(
      'needOutlineEpisode',
    );
    expect(sanitizeCharacterGraphError('historical-native-owner-unavailable', t)).toBe(
      'historyUnavailable',
    );
    expect(
      sanitizeCharacterGraphError(new Error('character-graph:selection-time-source-changed'), t),
    ).toBe('nativeUnavailableReason:character-graph:selection-time-source-changed');
  });
});

describe('CharacterGraphWorkspace sanitized <PanelError> state', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    useAppStore.setState({
      currentProject: project,
      resolvedLocale: 'zh-CN',
      characterGraphTarget: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders shared <PanelError> and strips raw Electron IPC stack for sandbox-readonly rejections', async () => {
    const bootstrapMock = vi.fn<CharacterGraphElectronAPI['bootstrapCharacterGraph']>(async () => {
      throw new Error(
        "Error invoking remote method 'character-graph:bootstrap': Error: showcase-sandbox-readonly",
      );
    });
    vi.stubGlobal('closureDesktop', makeDesktopStub(bootstrapMock));

    const { container } = render(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.closure-panel-error')).not.toBeNull();
    });
    const text = container.textContent ?? '';
    expect(text).not.toContain('Error invoking remote method');
    expect(text).not.toContain('character-graph:bootstrap');
    expect(text).not.toContain('showcase-sandbox-readonly');

    const retryBtn = screen.getByRole('button', { name: /重试|Retry/i });
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(bootstrapMock).toHaveBeenCalledTimes(2);
    });
  });

  it('renders shared <PanelError> and hides raw SQLite / stack trace details on unexpected IPC failure', async () => {
    const bootstrapMock = vi.fn<CharacterGraphElectronAPI['bootstrapCharacterGraph']>(async () => {
      throw new Error(
        "Error invoking remote method 'character-graph:bootstrap': Error: SQLITE_CANTOPEN: unable to open\n    at openDb (C:\\workspace\\example\\db.ts:12:5)",
      );
    });
    vi.stubGlobal('closureDesktop', makeDesktopStub(bootstrapMock));

    const { container } = render(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.closure-panel-error')).not.toBeNull();
    });
    const text = container.textContent ?? '';
    expect(text).not.toContain('Error invoking remote method');
    expect(text).not.toContain('SQLITE_CANTOPEN');
    expect(text).not.toContain('openDb');
    expect(text).not.toContain('C:\\workspace\\example\\db.ts');
  });
});

describe('P0-3: GraphCanvas opaque Cytoscape edge-label pill normalization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('strips alpha from rgba(), space-slash rgb(), 8/4-digit hex, and rejects color-mix()/transparent', () => {
    expect(normalizeOpaqueCytoscapeColor('rgba(250, 249, 247, 0.8)')).toBe('rgb(250, 249, 247)');
    expect(normalizeOpaqueCytoscapeColor('rgba(30, 33, 32, 0.84)')).toBe('rgb(30, 33, 32)');
    expect(normalizeOpaqueCytoscapeColor('rgb(250 249 247 / 80%)')).toBe('rgb(250, 249, 247)');
    expect(normalizeOpaqueCytoscapeColor('#faf9f7cc')).toBe('#faf9f7');
    expect(normalizeOpaqueCytoscapeColor('#fff8')).toBe('#fff');
    expect(normalizeOpaqueCytoscapeColor('#ffffff')).toBe('#ffffff');
    expect(normalizeOpaqueCytoscapeColor('color-mix(in srgb, #ffffff 80%, transparent)')).toBe('');
    expect(normalizeOpaqueCytoscapeColor('transparent')).toBe('');
  });

  it('never emits rgba(), color-mix(), or #000000 fallback for text-background-color across light/dark material & wallpaper tokens', () => {
    const scenarios: Array<{
      name: string;
      vars: Record<string, string>;
      expectedPill: string;
    }> = [
      {
        name: 'light + native/simulated material (--surface is rgba)',
        vars: {
          '--colorNeutralForeground1': '#1a1c1b',
          '--colorNeutralBackground1': '#faf9f7',
          '--card-bg': '#ffffff',
          '--surface': 'rgba(250, 249, 247, 0.8)',
          '--colorNeutralForeground2': '#464741',
          '--colorBrandForeground1': '#586657',
        },
        expectedPill: '#ffffff',
      },
      {
        name: 'dark + native/simulated material (--surface is rgba)',
        vars: {
          '--colorNeutralForeground1': '#e3e2e0',
          '--colorNeutralBackground1': '#1e2120',
          '--card-bg': '#111312',
          '--surface': 'rgba(30, 33, 32, 0.84)',
          '--colorNeutralForeground2': '#c4c4be',
          '--colorBrandForeground1': '#9ab099',
        },
        expectedPill: '#111312',
      },
      {
        name: 'wallpaper mode (--card-bg is color-mix, falls back to opaque --colorNeutralBackground1)',
        vars: {
          '--colorNeutralForeground1': '#1a1c1b',
          '--colorNeutralBackground1': '#faf9f7',
          '--card-bg': 'color-mix(in srgb, #ffffff 82%, transparent)',
          '--surface': 'rgba(250, 249, 247, 0.8)',
          '--colorNeutralForeground2': '#464741',
          '--colorBrandForeground1': '#586657',
        },
        expectedPill: '#faf9f7',
      },
      {
        name: 'rgba-only fallback strips alpha cleanly to rgb()',
        vars: {
          '--colorNeutralForeground1': '#1a1c1b',
          '--colorNeutralBackground1': '',
          '--card-bg': '',
          '--surface': 'rgba(250, 249, 247, 0.8)',
          '--colorNeutralForeground2': '#464741',
          '--colorBrandForeground1': '#586657',
        },
        expectedPill: 'rgb(250, 249, 247)',
      },
    ];

    for (const scenario of scenarios) {
      vi.spyOn(window, 'getComputedStyle').mockReturnValue({
        getPropertyValue: (key: string) => scenario.vars[key] ?? '',
      } as CSSStyleDeclaration);

      const theme = readCanvasTheme(document.createElement('div'));
      expect(theme.cardSurface, scenario.name).toBe(scenario.expectedPill);

      const sheet = buildCytoscapeStylesheet(theme);
      const pillBlocks = sheet.filter(
        (block) =>
          typeof (block.style as Record<string, unknown>)['text-background-color'] === 'string',
      );

      expect(pillBlocks.length, scenario.name).toBeGreaterThanOrEqual(5);
      for (const block of pillBlocks) {
        const color = String((block.style as Record<string, unknown>)['text-background-color']);
        if (block.selector === 'edge[trackStyle = "undercurrent_dotted"]') {
          expect(color, scenario.name).toMatch(/^(?:#[0-9a-f]{3,6}|rgb\(\d+,\s*\d+,\s*\d+\))$/i);
        } else {
          expect(color, scenario.name).toBe(scenario.expectedPill);
        }
        expect(color, scenario.name).not.toContain('rgba(');
        expect(color, scenario.name).not.toContain('color-mix(');
        expect(color.toLowerCase(), scenario.name).not.toBe('#000000');
      }
    }
  });
});

describe('characterGraphRead abort handling', () => {
  it('swallows late rejection after abort and rejects with AbortError if read settles aborted', async () => {
    const api = makeDesktopStub(vi.fn()).characterGraph as unknown as CharacterGraphElectronAPI;
    const ctrl = new AbortController();
    let rejectLate!: (err: Error) => void;
    const lateRead = new Promise<string>((_, reject) => {
      rejectLate = reject;
    });

    const p = characterGraphRead(
      api,
      { projectId: '00000', requestId: 'req-1' },
      ctrl.signal,
      () => lateRead,
    );
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    rejectLate(new Error('late ipc failure'));
    await Promise.resolve();

    const ctrl2 = new AbortController();
    const p2 = characterGraphRead(
      api,
      { projectId: '00000', requestId: 'req-2' },
      ctrl2.signal,
      () => {
        ctrl2.abort();
        return Promise.resolve('stale');
      },
    );
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
  });
});
