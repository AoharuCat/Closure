import { useAppStore } from '../../shared/store/appStore';
import { useSourceUpdatesStore } from '../../shared/store/sourceUpdatesStore';
import { formatShortcut } from '../../shared/platform/macosShortcuts';
import { dispatchOnboardingAction } from '../tour/tourStore';
import { isBatchWritingBlocked } from '../writing/batchWritingGuard';

function buildStartBatchWritingAction(): (() => void) | undefined {
  if (isBatchWritingBlocked(useAppStore.getState())) return undefined;
  return () => {
    const live = useAppStore.getState();
    if (isBatchWritingBlocked(live)) return;
    live.setActivePage('writing');
    live.setBatchWritingDialogOpen(true);
  };
}

export type CommandCategory = 'creative' | 'navigate' | 'workspace' | 'system';

export type CommandEntry = {
  id: string;
  label: string;
  category?: CommandCategory;
  aliases?: string[];
  /** Optional keyboard shortcut hint displayed on the right. */
  shortcut?: string;
  handler: () => void;
};

/**
 * Build the full command list from the current app state.
 * Called each time the palette opens so commands reflect live state.
 * High-frequency creative & navigation commands come first; system maintenance
 * (Settings / Check for Updates / About) sits at the bottom (M-P2-24).
 */
export function buildCommandRegistry(actions: {
  hasProject?: boolean;
  t: (key: string) => string;
  openSettings: () => void;
  openAbout: () => void;
  openGuide?: () => void;
  reopenFullOnboarding?: () => void;
  openWhatsNewGuide?: () => void;
  openShowcaseTour?: () => void;
  checkForUpdate: () => void;
  toggleProjectTree: () => void;
  toggleBottomPanel: () => void;
  newProject: () => void;
  openProject: () => void;
  saveFile: () => void;
  closeFile: () => void;
  reopenClosed: () => void;
  exportProject?: () => void;
  saveVersion?: () => void;
  startBatchWriting?: () => void;
  navigate?: (
    page:
      | 'projects'
      | 'overview'
      | 'outline'
      | 'structure'
      | 'writing'
      | 'writing_rules'
      | 'setting'
      | 'character_graph'
      | 'world_map'
      | 'world_sandbox'
      | 'materials'
      | 'craft'
      | 'decon'
      | 'assets'
      | 'image_gen',
  ) => void;
  showSidebar?: (panel: 'explorer' | 'search' | 'timeline') => void;
  showWorkbench?: () => void;
  openSourceUpdates?: () => void;
}): CommandEntry[] {
  const { t, hasProject = true } = actions;
  const cmds: CommandEntry[] = [];

  // 1. Creative & file operations (highest daily frequency)
  if (hasProject) {
    cmds.push({
      id: 'save',
      label: t('topbar.save'),
      category: 'creative',
      shortcut: formatShortcut({ mod: true, key: 'S' }),
      handler: actions.saveFile,
    });
  }
  cmds.push(
    {
      id: 'newProject',
      label: t('topbar.newProject'),
      category: 'creative',
      shortcut: formatShortcut({ mod: true, key: 'N' }),
      handler: actions.newProject,
    },
    {
      id: 'openProject',
      label: t('topbar.openProject'),
      category: 'creative',
      shortcut: formatShortcut({ mod: true, key: 'O' }),
      handler: actions.openProject,
    },
  );
  if (hasProject && actions.saveVersion) {
    cmds.push({
      id: 'saveVersion',
      label: t('statusBar.saveVersion'),
      category: 'creative',
      handler: actions.saveVersion,
    });
  }
  if (hasProject && actions.exportProject) {
    cmds.push({
      id: 'export',
      label: t('topbar.export'),
      category: 'creative',
      handler: actions.exportProject,
    });
  }
  const batchAction = actions.startBatchWriting ?? buildStartBatchWritingAction();
  if (hasProject && batchAction) {
    cmds.push({
      id: 'startBatchWriting',
      label: t('writing.batchLaunch.triggerLabel'),
      category: 'creative',
      aliases: ['batch', '连写', '批量', '多章'],
      handler: batchAction,
    });
  }
  if (hasProject) {
    cmds.push(
      {
        id: 'closeTab',
        label: t('fileEditor.close'),
        category: 'creative',
        shortcut: formatShortcut({ mod: true, key: 'W' }),
        handler: actions.closeFile,
      },
      {
        id: 'reopenClosed',
        label: t('fileEditor.reopenClosed'),
        category: 'creative',
        shortcut: formatShortcut({ mod: true, shift: true, key: 'T' }),
        handler: actions.reopenClosed,
      },
    );
  }

  // 2. Navigation jumps (core writing workflow first when a project is open)
  if (actions.navigate) {
    const navItems = hasProject
      ? ([
          ['writing', 'nav.writing', ['chapter']],
          ['writing_rules', 'nav.writing_rules', ['rules', 'style', 'prose']],
          ['outline', 'nav.outline', ['story']],
          // CR-10-07（09-27 F2 审查）：structure 不再别名「timeline」——nav.timeline（侧栏）
          // 是版本历史（逐页方案 §7.15 命名），结构页的叙事时间线/因果图用「storyline」消歧。
          ['structure', 'nav.structure', ['storyline']],
          ['overview', 'nav.overview', ['home']],
          ['setting', 'nav.setting', ['world']],
          ['character_graph', 'characterGraph.title', ['relationships', 'characters']],
          ['world_map', 'atlas.title', ['map', 'atlas']],
          ['world_sandbox', 'nav.worldSandbox', ['world', 'sandbox', 'undercurrent', 'tables']],
          ['assets', 'nav.assets', ['media']],
          ['materials', 'nav.materials', ['reference']],
          ['craft', 'nav.craft', ['method']],
          ['decon', 'nav.decon', ['analysis']],
          ['image_gen', 'nav.imageGen', ['image']],
        ] as const)
      : ([
          ['projects', 'nav.bookshelf', ['home', 'bookshelf', 'projects']],
          ['materials', 'nav.materials', ['reference']],
          ['decon', 'nav.decon', ['analysis']],
          ['craft', 'nav.craft', ['method']],
        ] as const);
    for (const [id, key, aliases] of navItems) {
      cmds.push({
        id: `page:${id}`,
        label: t(key),
        category: 'navigate',
        aliases: [...aliases],
        handler: () => actions.navigate!(id),
      });
    }
  }
  if (hasProject && (actions.openSourceUpdates || actions.navigate)) {
    cmds.push({
      id: 'sourceUpdates',
      label: t('sourceUpdates.title'),
      category: 'navigate',
      aliases: [
        '作品资料',
        '来源更新',
        '派生更新',
        '资料更新',
        'project sources',
        'source updates',
        'sources',
        'sync',
      ],
      handler:
        actions.openSourceUpdates ??
        (() => {
          actions.navigate?.('writing');
          useSourceUpdatesStore.getState().showSourceUpdates('batch');
        }),
    });
  }

  // 3. Workspace & sidebars (project-scoped only)
  if (hasProject) {
    if (actions.showWorkbench) {
      cmds.push({
        id: 'workbench',
        label: t('workspace.agentPanel'),
        category: 'workspace',
        aliases: ['assistant', 'agent'],
        handler: actions.showWorkbench,
      });
    }
    cmds.push(
      {
        id: 'toggleTree',
        label: t('topbar.toggleProjectTree'),
        category: 'workspace',
        shortcut: formatShortcut({ mod: true, key: 'B' }),
        handler: actions.toggleProjectTree,
      },
      {
        id: 'toggleBottom',
        label: t('topbar.toggleBottomPanel'),
        category: 'workspace',
        shortcut: formatShortcut({ mod: true, key: 'J' }),
        handler: actions.toggleBottomPanel,
      },
    );
    if (actions.showSidebar) {
      for (const [id, key] of [
        ['explorer', 'nav.explorer'],
        ['search', 'nav.search'],
        ['timeline', 'nav.timeline'],
      ] as const) {
        cmds.push({
          id: `sidebar:${id}`,
          label: t(key),
          category: 'workspace',
          aliases: [id],
          handler: () => actions.showSidebar!(id),
        });
      }
    }
  }

  // 4. Settings, guidance & system maintenance (at the bottom)
  const settingsLabel = t('topbar.settings');
  const isAsciiEnglish =
    /^[\x00-\x7F]+$/.test(settingsLabel) && settingsLabel !== 'topbar.settings';
  const resolveLabel = (key: string, fallback: string): string => {
    const raw = t(key);
    if (!raw || raw === key || raw.includes(key)) return fallback;
    return raw;
  };
  cmds.push({
    id: 'settings',
    label: t('topbar.settings'),
    category: 'system',
    handler: actions.openSettings,
  });
  const resolvedTourLabel = resolveLabel(
    'guide.v2.openShowcaseTour',
    isAsciiEnglish ? 'Open Magical Girl Rice Shower Live Tour' : '打开《魔法少女米浴》实景导览',
  );
  cmds.push({
    id: 'showcaseTour',
    label: resolvedTourLabel,
    category: 'system',
    aliases: [
      '打开《魔法少女米浴》实景导览',
      '打开示范工程 6 站导览',
      'Open Magical Girl Rice Shower Live Tour',
      'Open 6-Stop Demo Tour',
      '魔法少女米浴',
      '实景导览',
      '示范沙盒',
      'showcase',
      'tour',
      'sandbox',
      'rice shower',
    ],
    handler:
      actions.openShowcaseTour ?? (() => dispatchOnboardingAction({ type: 'start-showcase-tour' })),
  });
  const resolvedWhatsNewLabel = resolveLabel(
    'guide.v3.openWhatsNew',
    isAsciiEnglish ? 'Open Feature Overview (What’s New)' : '打开全功能速览（新版导览）',
  );
  cmds.push({
    id: 'whatsNewGuide',
    label: resolvedWhatsNewLabel,
    category: 'system',
    aliases: [
      '全功能速览',
      '新版功能导览',
      '查看全功能速览',
      '0.5.0 新版功能导览',
      'Feature Overview',
      'What’s New',
      "What's New",
      'whats new',
      'whats-new',
      'features',
      '功能导览',
    ],
    handler: actions.openWhatsNewGuide ?? (() => useAppStore.getState().openWhatsNewGuide()),
  });
  const openFullOnboardingHandler = actions.reopenFullOnboarding ?? actions.openGuide;
  if (openFullOnboardingHandler) {
    const legacyGuideLabel = resolveLabel(
      'guide.reopen',
      isAsciiEnglish ? 'Reopen first-launch setup wizard' : '重新打开首启配置向导',
    );
    const resolvedWizardLabel = isAsciiEnglish
      ? resolveLabel('guide.v2.reopenWizard', legacyGuideLabel)
      : resolveLabel('guide.v2.reopenWizard', '重新打开首启配置向导');
    cmds.push({
      id: 'guide',
      label: resolvedWizardLabel,
      category: 'system',
      aliases: [
        legacyGuideLabel,
        '重新打开首启配置向导',
        '重新打开新手引导向导',
        '新手引导',
        'Reopen first-launch setup wizard',
        'Reopen First-Run Setup Wizard',
        'Reopen Onboarding Guide',
        'onboarding',
        'wizard',
      ],
      handler: openFullOnboardingHandler,
    });
  }
  cmds.push(
    {
      id: 'checkUpdate',
      label: t('topbar.checkForUpdate'),
      category: 'system',
      handler: actions.checkForUpdate,
    },
    { id: 'about', label: t('topbar.about'), category: 'system', handler: actions.openAbout },
  );
  return cmds;
}

/** Simple fuzzy match: all query chars must appear in order. Returns score (lower = better) or -1 for no match. */
export function fuzzyMatch(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let qi = 0;
  let score = 0;
  let lastIdx = -1;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      score += ti - lastIdx > 1 ? ti - lastIdx : 0;
      lastIdx = ti;
      qi++;
    }
  }
  return qi === q.length ? score : -1;
}
