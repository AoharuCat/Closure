import { ensureI18nDomains } from '../../shared/i18n/useI18n';
import type { ActivePage } from '../../shared/store/appStore';

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

export const IDLE_PRELOAD_SETTLE_MS = 1200;
export const IDLE_PRELOAD_GAP_MS = 150;
export const IDLE_PRELOAD_SEQUENCE: readonly ActivePage[] = [
  'writing',
  'outline',
  'setting',
  'structure',
  'character_graph',
  'world_map',
  'world_sandbox',
  'overview',
];

export function isTestEnvironment(): boolean {
  const mode = (import.meta as { env?: { MODE?: string } }).env?.MODE;
  if (mode === 'test') return true;
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
}

/** Runs `fn` synchronously in test environments or after `delayMs` in browser; returns cleanup. */
export function schedulePostPaintTask(delayMs: number, fn: () => void): () => void {
  if (isTestEnvironment() || typeof window === 'undefined') {
    fn();
    return () => {};
  }
  const timer = window.setTimeout(fn, delayMs);
  return () => window.clearTimeout(timer);
}

const loaderMemo = new Map<string, Promise<unknown>>();
const pagePreloadMemo = new Map<ActivePage, Promise<void>>();

function memoizeLoader<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const cached = loaderMemo.get(key);
  if (cached) return cached as Promise<T>;
  const pending = loader().catch((err) => {
    loaderMemo.delete(key);
    throw err;
  });
  loaderMemo.set(key, pending);
  return pending;
}

function loadDefault<T>(
  key: string,
  deps: () => Promise<unknown>[],
  loadMod: () => Promise<T>,
): Promise<{ default: T }> {
  return memoizeLoader(key, async () => {
    const [mod] = await Promise.all([loadMod(), ...deps()]);
    return { default: mod };
  });
}

export const loadWorldSandboxPage = () =>
  loadDefault(
    'world_sandbox',
    () => [ensureI18nDomains(['world']), import('../../features/world-state/world-state.css')],
    () => import('../../features/world-state/WorldSandboxPage').then((m) => m.WorldSandboxPage),
  );
export const loadOverviewPage = () =>
  loadDefault(
    'overview',
    () => [
      ensureI18nDomains(['outline']),
      import('../../shared/styles/editor/outline.css'),
      import('../../features/foreshadow/foreshadow.css'),
    ],
    () => import('../../features/overview/OverviewPage').then((m) => m.OverviewPage),
  );
export const loadOutlineEditor = () =>
  loadDefault(
    'outline',
    () => [
      ensureI18nDomains(['outline', 'setting']),
      import('../../shared/styles/editor/outline.css'),
      import('../../shared/styles/editor/calendar-rules.css'),
      import('../../features/foreshadow/foreshadow.css'),
    ],
    () => import('../../features/editor/OutlineEditor').then((m) => m.OutlineEditor),
  );
export const loadImageGenEditor = () =>
  loadDefault(
    'image_gen',
    () => [
      ensureI18nDomains(['visualStudio']),
      import('../../shared/styles/editor/image-studio.css'),
    ],
    () =>
      import('../../features/editor/visualAssets/studio/ImageStudioEditor').then(
        (m) => m.ImageStudioEditor,
      ),
  );
export const loadAssetsPanel = () =>
  loadDefault(
    'assets',
    () => [ensureI18nDomains(['visualStudio'])],
    () => import('../../features/assets/AssetsPanel').then((m) => m.AssetsPanel),
  );

export const loadStructurePage = () =>
  loadDefault(
    'structure',
    () => [
      ensureI18nDomains(['outline', 'setting']),
      import('../../features/structure/structure.css'),
      import('../../features/structure/scene-detail-pane.css'),
      import('../../shared/styles/editor/calendar-rules.css'),
      import('../../features/foreshadow/foreshadow.css'),
    ],
    () => import('../../features/structure/StructurePage').then((m) => m.StructurePage),
  );

export const loadSettingPage = () =>
  loadDefault(
    'setting',
    () => [
      ensureI18nDomains(['setting']),
      import('../../features/setting/setting.css'),
      import('../../shared/styles/editor/file.css'),
      import('../../shared/styles/editor/tiptap.css'),
    ],
    () => import('../../features/setting/SettingPage').then((m) => m.SettingPage),
  );

export const loadCharacterGraphWorkspace = () =>
  loadDefault(
    'character_graph',
    () => [
      ensureI18nDomains(['world', 'setting']),
      import('../../features/characterGraph/characterGraph.css'),
    ],
    () =>
      import('../../features/characterGraph/CharacterGraphWorkspace').then(
        (m) => m.CharacterGraphWorkspace,
      ),
  );

export const loadCharacterGraphCanvas = () =>
  memoizeLoader(
    'character_graph:canvas',
    () => import('../../features/characterGraph/GraphCanvas'),
  );

export const loadAtlasWorkspace = () =>
  loadDefault(
    'world_map',
    () => [ensureI18nDomains(['atlas']), import('../../features/atlas/atlas.css')],
    () => import('../../features/atlas/AtlasWorkspace').then((m) => m.AtlasWorkspace),
  );

export const loadWritingPage = () =>
  loadDefault(
    'writing',
    () => [
      import('../../features/writing/writing.css'),
      import('../../shared/styles/editor/file.css'),
      import('../../shared/styles/editor/tiptap.css'),
    ],
    () => import('../../features/writing/WritingPage').then((m) => m.WritingPage),
  );

export const loadWritingRulesPage = () =>
  loadDefault(
    'writing_rules',
    () => [ensureI18nDomains(['decon'])],
    () => import('../../features/writing-rules/WritingRulesPage').then((m) => m.WritingRulesPage),
  );

export const loadFileTabBar = () =>
  loadDefault(
    'file_tab_bar',
    () => [ensureI18nDomains(['visualStudio']), import('../../shared/styles/editor/file.css')],
    () => import('../../features/editor/FileTabBar').then((m) => m.FileTabBar),
  );

const fileEditorDeps = () => [
  ensureI18nDomains(['visualStudio']),
  import('../../shared/styles/editor/file.css'),
  import('../../shared/styles/editor/tiptap.css'),
  import('../../shared/styles/editor/script.css'),
];

export const loadFileEditor = () =>
  loadDefault('file_editor', fileEditorDeps, () =>
    import('../../features/editor/FileEditor').then((m) => m.FileEditor),
  );

export const loadSplitFileEditor = () =>
  loadDefault('split_file_editor', fileEditorDeps, () =>
    import('../../features/editor/SplitFileEditor').then((m) => m.SplitFileEditor),
  );

const loadGlobalPage = (page: 'materials' | 'craft' | 'decon') =>
  memoizeLoader(page, () =>
    Promise.all([
      ensureI18nDomains([page === 'decon' ? 'decon' : 'craft']),
      import('../../features/materials/materials.css'),
      ...(page === 'craft'
        ? [import('../../features/craft/craft.css'), import('../../features/craft/CraftPage')]
        : page === 'decon'
          ? [import('../../features/decon/decon.css'), import('../../features/decon/DeconPage')]
          : [import('../../features/materials/MaterialsPage')]),
    ]),
  );

const PAGE_PRELOADERS: Partial<Record<ActivePage, () => Promise<unknown>>> = {
  overview: loadOverviewPage,
  outline: loadOutlineEditor,
  structure: loadStructurePage,
  setting: loadSettingPage,
  character_graph: () => Promise.all([loadCharacterGraphWorkspace(), loadCharacterGraphCanvas()]),
  world_map: loadAtlasWorkspace,
  world_sandbox: loadWorldSandboxPage,
  writing: loadWritingPage,
  writing_rules: loadWritingRulesPage,
  image_gen: loadImageGenEditor,
  assets: loadAssetsPanel,
  materials: () => loadGlobalPage('materials'),
  craft: () => loadGlobalPage('craft'),
  decon: () => loadGlobalPage('decon'),
};

export function preloadWorkspacePage(page: ActivePage): Promise<void> {
  const canonical: ActivePage = page === 'novel' || page === 'script' ? 'overview' : page;
  const cached = pagePreloadMemo.get(canonical);
  if (cached) return cached;
  const run = PAGE_PRELOADERS[canonical];
  if (!run) return Promise.resolve();
  const pending = run()
    .then(() => undefined)
    .catch(() => {
      pagePreloadMemo.delete(canonical);
    });
  pagePreloadMemo.set(canonical, pending);
  return pending;
}

export function scheduleIdlePagePreload(projectKey: string | undefined): () => void {
  if (!projectKey || isTestEnvironment() || typeof window === 'undefined') return () => {};
  const idleWindow = window as IdleWindow;
  let cancelled = false;
  let timerId: number | null = null;
  let idleId: number | null = null;

  const runNext = (index: number) => {
    if (cancelled || index >= IDLE_PRELOAD_SEQUENCE.length) return;
    const invoke = () => {
      idleId = null;
      timerId = null;
      if (cancelled) return;
      void preloadWorkspacePage(IDLE_PRELOAD_SEQUENCE[index]!).finally(() => {
        if (cancelled) return;
        timerId = window.setTimeout(() => runNext(index + 1), IDLE_PRELOAD_GAP_MS);
      });
    };
    if (typeof idleWindow.requestIdleCallback === 'function') {
      idleId = idleWindow.requestIdleCallback(invoke, { timeout: 1000 });
    } else {
      timerId = window.setTimeout(invoke, 200);
    }
  };

  timerId = window.setTimeout(() => runNext(0), IDLE_PRELOAD_SETTLE_MS);
  return () => {
    cancelled = true;
    if (timerId !== null) window.clearTimeout(timerId);
    if (idleId !== null && typeof idleWindow.cancelIdleCallback === 'function') {
      idleWindow.cancelIdleCallback(idleId);
    }
  };
}
