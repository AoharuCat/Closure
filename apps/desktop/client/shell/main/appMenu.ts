import { Menu, app, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import {
  CRAFT_KB_SUPPORTED_LOCALES,
  normalizeCraftKbLocale,
  setActiveCraftKbLocale,
  type CraftKbLocale,
} from '@closure/storage-engine/db/craftKbPaths';
import {
  buildMacosApplicationMenuTemplate,
  type MacosEditHistoryAction,
} from './platform/macosMenu';

/**
 * Native Electron Application Menu — 10-Locale Support (Closure 0.5.0+)
 *
 * Covers all 10 LTR locales (`zh-CN`, `zh-TW`, `en-US`, `ja-JP`, `ko-KR`,
 * `es-ES`, `fr-FR`, `de-DE`, `pt-BR`, `ru-RU`), supports dynamic refresh on
 * preference change and OS system-locale adaptation, and pairs with
 * `setActiveCraftKbLocale` so bundled craft-kb reads follow the active locale.
 */

export const APP_MENU_SUPPORTED_LOCALES = CRAFT_KB_SUPPORTED_LOCALES;
export type AppMenuLocale = CraftKbLocale;

export interface AppMenuLabels {
  readonly appAbout: string;
  readonly appSettings: string;
  readonly appServices: string;
  readonly appHide: string;
  readonly appHideOthers: string;
  readonly appShowAll: string;
  readonly appQuit: string;
  readonly file: string;
  readonly closeWindow: string;
  readonly quit: string;
  readonly edit: string;
  readonly undo: string;
  readonly redo: string;
  readonly cut: string;
  readonly copy: string;
  readonly paste: string;
  readonly pasteAndMatchStyle: string;
  readonly delete: string;
  readonly selectAll: string;
  readonly view: string;
  readonly reload: string;
  readonly forceReload: string;
  readonly toggleDevTools: string;
  readonly resetZoom: string;
  readonly zoomIn: string;
  readonly zoomOut: string;
  readonly toggleFullScreen: string;
  readonly window: string;
  readonly minimize: string;
  readonly zoom: string;
  readonly bringAllToFront: string;
  readonly help: string;
  readonly documentation: string;
}

export const APP_MENU_LABELS: Readonly<Record<AppMenuLocale, AppMenuLabels>> = Object.freeze({
  'zh-CN': {
    appAbout: '关于 Closure',
    appSettings: '设置…',
    appServices: '服务',
    appHide: '隐藏 Closure',
    appHideOthers: '隐藏其他',
    appShowAll: '全部显示',
    appQuit: '退出 Closure',
    file: '文件',
    closeWindow: '关闭窗口',
    quit: '退出',
    edit: '编辑',
    undo: '撤销',
    redo: '重做',
    cut: '剪切',
    copy: '复制',
    paste: '粘贴',
    pasteAndMatchStyle: '粘贴并匹配样式',
    delete: '删除',
    selectAll: '全选',
    view: '视图',
    reload: '重新加载',
    forceReload: '强制重新加载',
    toggleDevTools: '开发者工具',
    resetZoom: '实际大小',
    zoomIn: '放大',
    zoomOut: '缩小',
    toggleFullScreen: '切换全屏',
    window: '窗口',
    minimize: '最小化',
    zoom: '缩放',
    bringAllToFront: '前置全部窗口',
    help: '帮助',
    documentation: '使用指南',
  },
  'zh-TW': {
    appAbout: '關於 Closure',
    appSettings: '設定…',
    appServices: '服務',
    appHide: '隱藏 Closure',
    appHideOthers: '隱藏其他',
    appShowAll: '全部顯示',
    appQuit: '結束 Closure',
    file: '檔案',
    closeWindow: '關閉視窗',
    quit: '結束',
    edit: '編輯',
    undo: '復原',
    redo: '重做',
    cut: '剪下',
    copy: '複製',
    paste: '貼上',
    pasteAndMatchStyle: '貼上並符合樣式',
    delete: '刪除',
    selectAll: '全選',
    view: '檢視',
    reload: '重新載入',
    forceReload: '強制重新載入',
    toggleDevTools: '開發者工具',
    resetZoom: '實際大小',
    zoomIn: '放大',
    zoomOut: '縮小',
    toggleFullScreen: '切換全螢幕',
    window: '視窗',
    minimize: '最小化',
    zoom: '縮放',
    bringAllToFront: '將此程式所有視窗移至最前',
    help: '說明',
    documentation: '使用指南',
  },
  'en-US': {
    appAbout: 'About Closure',
    appSettings: 'Settings…',
    appServices: 'Services',
    appHide: 'Hide Closure',
    appHideOthers: 'Hide Others',
    appShowAll: 'Show All',
    appQuit: 'Quit Closure',
    file: 'File',
    closeWindow: 'Close Window',
    quit: 'Quit',
    edit: 'Edit',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    pasteAndMatchStyle: 'Paste and Match Style',
    delete: 'Delete',
    selectAll: 'Select All',
    view: 'View',
    reload: 'Reload',
    forceReload: 'Force Reload',
    toggleDevTools: 'Toggle Developer Tools',
    resetZoom: 'Actual Size',
    zoomIn: 'Zoom In',
    zoomOut: 'Zoom Out',
    toggleFullScreen: 'Toggle Full Screen',
    window: 'Window',
    minimize: 'Minimize',
    zoom: 'Zoom',
    bringAllToFront: 'Bring All to Front',
    help: 'Help',
    documentation: 'Documentation',
  },
  'ja-JP': {
    appAbout: 'Closure について',
    appSettings: '設定…',
    appServices: 'サービス',
    appHide: 'Closure を隠す',
    appHideOthers: 'ほかを隠す',
    appShowAll: 'すべてを表示',
    appQuit: 'Closure を終了',
    file: 'ファイル',
    closeWindow: 'ウィンドウを閉じる',
    quit: '終了',
    edit: '編集',
    undo: '取り消す',
    redo: 'やり直す',
    cut: '切り取り',
    copy: 'コピー',
    paste: '貼り付け',
    pasteAndMatchStyle: 'ペーストしてスタイルを合わせる',
    delete: '削除',
    selectAll: 'すべて選択',
    view: '表示',
    reload: '再読み込み',
    forceReload: '強制再読み込み',
    toggleDevTools: '開発者ツール',
    resetZoom: '実際のサイズ',
    zoomIn: '拡大',
    zoomOut: '縮小',
    toggleFullScreen: 'フルスクリーン切替',
    window: 'ウィンドウ',
    minimize: '最小化',
    zoom: '拡大／縮小',
    bringAllToFront: 'すべてを手前に移動',
    help: 'ヘルプ',
    documentation: 'ユーザーガイド',
  },
  'ko-KR': {
    appAbout: 'Closure 정보',
    appSettings: '설정…',
    appServices: '서비스',
    appHide: 'Closure 가리기',
    appHideOthers: '기타 가리기',
    appShowAll: '모두 보기',
    appQuit: 'Closure 종료',
    file: '파일',
    closeWindow: '창 닫기',
    quit: '종료',
    edit: '편집',
    undo: '실행 취소',
    redo: '다시 실행',
    cut: '잘라내기',
    copy: '복사',
    paste: '붙여넣기',
    pasteAndMatchStyle: '붙여넣고 스타일 일치',
    delete: '삭제',
    selectAll: '모두 선택',
    view: '보기',
    reload: '새로 고침',
    forceReload: '강제 새로 고침',
    toggleDevTools: '개발자 도구',
    resetZoom: '실제 크기',
    zoomIn: '확대',
    zoomOut: '축소',
    toggleFullScreen: '전체 화면 전환',
    window: '창',
    minimize: '최소화',
    zoom: '확대/축소',
    bringAllToFront: '모두 앞으로 가져오기',
    help: '도움말',
    documentation: '사용 가이드',
  },
  'es-ES': {
    appAbout: 'Acerca de Closure',
    appSettings: 'Ajustes…',
    appServices: 'Servicios',
    appHide: 'Ocultar Closure',
    appHideOthers: 'Ocultar otros',
    appShowAll: 'Mostrar todo',
    appQuit: 'Salir de Closure',
    file: 'Archivo',
    closeWindow: 'Cerrar ventana',
    quit: 'Salir',
    edit: 'Editar',
    undo: 'Deshacer',
    redo: 'Rehacer',
    cut: 'Cortar',
    copy: 'Copiar',
    paste: 'Pegar',
    pasteAndMatchStyle: 'Pegar con el mismo estilo',
    delete: 'Eliminar',
    selectAll: 'Seleccionar todo',
    view: 'Ver',
    reload: 'Recargar',
    forceReload: 'Forzar recarga',
    toggleDevTools: 'Herramientas de desarrollo',
    resetZoom: 'Tamaño real',
    zoomIn: 'Acercar',
    zoomOut: 'Alejar',
    toggleFullScreen: 'Pantalla completa',
    window: 'Ventana',
    minimize: 'Minimizar',
    zoom: 'Zoom',
    bringAllToFront: 'Traer todo al frente',
    help: 'Ayuda',
    documentation: 'Documentación',
  },
  'fr-FR': {
    appAbout: 'À propos de Closure',
    appSettings: 'Réglages…',
    appServices: 'Services',
    appHide: 'Masquer Closure',
    appHideOthers: 'Masquer les autres',
    appShowAll: 'Tout afficher',
    appQuit: 'Quitter Closure',
    file: 'Fichier',
    closeWindow: 'Fermer la fenêtre',
    quit: 'Quitter',
    edit: 'Édition',
    undo: 'Annuler',
    redo: 'Rétablir',
    cut: 'Couper',
    copy: 'Copier',
    paste: 'Coller',
    pasteAndMatchStyle: 'Coller et adapter le style',
    delete: 'Supprimer',
    selectAll: 'Tout sélectionner',
    view: 'Affichage',
    reload: 'Recharger',
    forceReload: 'Forcer le rechargement',
    toggleDevTools: 'Outils de développement',
    resetZoom: 'Taille réelle',
    zoomIn: 'Zoom avant',
    zoomOut: 'Zoom arrière',
    toggleFullScreen: 'Plein écran',
    window: 'Fenêtre',
    minimize: 'Réduire',
    zoom: 'Agrandir',
    bringAllToFront: 'Tout ramener au premier plan',
    help: 'Aide',
    documentation: 'Documentation',
  },
  'de-DE': {
    appAbout: 'Über Closure',
    appSettings: 'Einstellungen…',
    appServices: 'Dienste',
    appHide: 'Closure ausblenden',
    appHideOthers: 'Andere ausblenden',
    appShowAll: 'Alle einblenden',
    appQuit: 'Closure beenden',
    file: 'Datei',
    closeWindow: 'Fenster schließen',
    quit: 'Beenden',
    edit: 'Bearbeiten',
    undo: 'Rückgängig',
    redo: 'Wiederholen',
    cut: 'Ausschneiden',
    copy: 'Kopieren',
    paste: 'Einfügen',
    pasteAndMatchStyle: 'Einfügen und Stil anpassen',
    delete: 'Löschen',
    selectAll: 'Alles auswählen',
    view: 'Ansicht',
    reload: 'Neu laden',
    forceReload: 'Erzwungen neu laden',
    toggleDevTools: 'Entwicklertools',
    resetZoom: 'Originalgröße',
    zoomIn: 'Vergrößern',
    zoomOut: 'Verkleinern',
    toggleFullScreen: 'Vollbild umschalten',
    window: 'Fenster',
    minimize: 'Minimieren',
    zoom: 'Zoomen',
    bringAllToFront: 'Alle nach vorne bringen',
    help: 'Hilfe',
    documentation: 'Dokumentation',
  },
  'pt-BR': {
    appAbout: 'Sobre o Closure',
    appSettings: 'Configurações…',
    appServices: 'Serviços',
    appHide: 'Ocultar Closure',
    appHideOthers: 'Ocultar outros',
    appShowAll: 'Mostrar tudo',
    appQuit: 'Sair do Closure',
    file: 'Arquivo',
    closeWindow: 'Fechar janela',
    quit: 'Sair',
    edit: 'Editar',
    undo: 'Desfazer',
    redo: 'Refazer',
    cut: 'Recortar',
    copy: 'Copiar',
    paste: 'Colar',
    pasteAndMatchStyle: 'Colar e combinar estilo',
    delete: 'Excluir',
    selectAll: 'Selecionar tudo',
    view: 'Exibir',
    reload: 'Recarregar',
    forceReload: 'Forçar recarregamento',
    toggleDevTools: 'Ferramentas do desenvolvedor',
    resetZoom: 'Tamanho real',
    zoomIn: 'Aumentar zoom',
    zoomOut: 'Diminuir zoom',
    toggleFullScreen: 'Tela cheia',
    window: 'Janela',
    minimize: 'Minimizar',
    zoom: 'Zoom',
    bringAllToFront: 'Trazer tudo para a frente',
    help: 'Ajuda',
    documentation: 'Documentação',
  },
  'ru-RU': {
    appAbout: 'О Closure',
    appSettings: 'Настройки…',
    appServices: 'Службы',
    appHide: 'Скрыть Closure',
    appHideOthers: 'Скрыть остальные',
    appShowAll: 'Показать все',
    appQuit: 'Выйти из Closure',
    file: 'Файл',
    closeWindow: 'Закрыть окно',
    quit: 'Выход',
    edit: 'Правка',
    undo: 'Отменить',
    redo: 'Повторить',
    cut: 'Вырезать',
    copy: 'Копировать',
    paste: 'Вставить',
    pasteAndMatchStyle: 'Вставить без форматирования',
    delete: 'Удалить',
    selectAll: 'Выделить всё',
    view: 'Вид',
    reload: 'Перезагрузить',
    forceReload: 'Принудительно перезагрузить',
    toggleDevTools: 'Инструменты разработчика',
    resetZoom: 'Исходный размер',
    zoomIn: 'Увеличить',
    zoomOut: 'Уменьшить',
    toggleFullScreen: 'Полноэкранный режим',
    window: 'Окно',
    minimize: 'Свернуть',
    zoom: 'Масштаб',
    bringAllToFront: 'Все окна на передний план',
    help: 'Справка',
    documentation: 'Руководство',
  },
});

const AI_LANGUAGE_DISPLAY_NAMES: Readonly<Record<AppMenuLocale, string>> = Object.freeze({
  'zh-CN': 'Simplified Chinese (简体中文)',
  'zh-TW': 'Traditional Chinese (繁體中文)',
  'en-US': 'English',
  'ja-JP': 'Japanese (日本語)',
  'ko-KR': 'Korean (한국어)',
  'es-ES': 'Spanish (Español)',
  'fr-FR': 'French (Français)',
  'de-DE': 'German (Deutsch)',
  'pt-BR': 'Brazilian Portuguese (Português do Brasil)',
  'ru-RU': 'Russian (Русский)',
});

function detectElectronSystemLocale(explicitSystemLocale?: string | null): string {
  if (explicitSystemLocale && explicitSystemLocale.trim().length > 0) {
    return explicitSystemLocale.trim();
  }
  try {
    if (typeof app?.getLocale === 'function') {
      const detected = app.getLocale();
      if (detected && detected.trim().length > 0) return detected.trim();
    }
  } catch {
    // Electron app may not be ready in isolated unit tests.
  }
  return Intl.DateTimeFormat().resolvedOptions().locale || 'en-US';
}

/**
 * Resolve the effective native application menu locale from the user preference
 * (`'system'` or an explicit locale code) and the OS system locale.
 */
export function resolveAppMenuLocale(
  preferenceLocale?: string | null,
  systemLocale?: string | null,
): AppMenuLocale {
  const pref = typeof preferenceLocale === 'string' ? preferenceLocale.trim() : '';
  if (!pref || pref.toLowerCase() === 'system') {
    return normalizeCraftKbLocale(detectElectronSystemLocale(systemLocale));
  }
  return normalizeCraftKbLocale(pref);
}

/**
 * Main-process AI collaboration language directive helper (mirrors renderer `locales.ts`).
 * Ready for prompt assembly when interface language or project writing language changes.
 */
export function buildMainAiCollaborationLanguageDirective(
  preferenceLocale?: string | null,
  projectLanguage?: string | null,
  systemLocale?: string | null,
): string {
  const uiLocale = resolveAppMenuLocale(preferenceLocale, systemLocale);
  const uiName = AI_LANGUAGE_DISPLAY_NAMES[uiLocale];
  const hasProjectLang = typeof projectLanguage === 'string' && projectLanguage.trim().length > 0;
  const normalizedProject = hasProjectLang ? normalizeCraftKbLocale(projectLanguage) : null;

  if (normalizedProject && normalizedProject !== uiLocale) {
    const projectName = AI_LANGUAGE_DISPLAY_NAMES[normalizedProject];
    return [
      `[Collaboration Language] Communicate with the author (explanations, planning, feedback, tool summaries) in ${uiName} [${uiLocale}].`,
      `Write and revise novel manuscript prose, dialogue, and chapter drafts in ${projectName} [${normalizedProject}] unless the author explicitly requests another language.`,
    ].join(' ');
  }

  return `[Collaboration Language] Communicate with the author and generate creative writing assistance in ${uiName} [${uiLocale}] unless the author or manuscript explicitly uses another language.`;
}

export interface BuildApplicationMenuOptions {
  readonly locale?: string | null;
  readonly systemLocale?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly isDev?: boolean;
  readonly appName?: string;
  readonly onOpenSettings?: () => void;
  readonly onOpenHelp?: () => void;
  readonly onMenuEditAction?: (action: MacosEditHistoryAction) => void;
  readonly getMainWindow?: () => BrowserWindow | null;
}

/**
 * Build a localized Electron application menu template for any of the 10 Closure locales.
 */
export function buildApplicationMenuTemplate(
  options: BuildApplicationMenuOptions = {},
): MenuItemConstructorOptions[] {
  const effectiveLocale = resolveAppMenuLocale(options.locale, options.systemLocale);
  const labels = APP_MENU_LABELS[effectiveLocale];
  const platform = options.platform ?? process.platform;
  const isMac = platform === 'darwin';
  const isDev = options.isDev ?? false;

  if (isMac) {
    return buildMacosApplicationMenuTemplate({
      labels,
      appName: options.appName,
      isDev,
      onOpenSettings: options.onOpenSettings,
      onOpenHelp: options.onOpenHelp,
      onMenuEditAction: options.onMenuEditAction,
      getMainWindow: options.getMainWindow,
    });
  }

  const template: MenuItemConstructorOptions[] = [];

  template.push({
    label: labels.file,
    submenu: [
      { role: 'close', label: labels.closeWindow },
      { type: 'separator' },
      { role: 'quit', label: labels.quit },
    ],
  });

  template.push({
    label: labels.edit,
    submenu: [
      { role: 'undo', label: labels.undo },
      { role: 'redo', label: labels.redo },
      { type: 'separator' },
      { role: 'cut', label: labels.cut },
      { role: 'copy', label: labels.copy },
      { role: 'paste', label: labels.paste },
      { role: 'delete', label: labels.delete },
      { type: 'separator' },
      { role: 'selectAll', label: labels.selectAll },
    ],
  });

  const viewSubmenu: MenuItemConstructorOptions[] = [
    ...(isDev
      ? ([
          { role: 'reload', label: labels.reload },
          { role: 'forceReload', label: labels.forceReload },
          { role: 'toggleDevTools', label: labels.toggleDevTools },
          { type: 'separator' },
        ] as MenuItemConstructorOptions[])
      : []),
    { role: 'resetZoom', label: labels.resetZoom },
    { role: 'zoomIn', label: labels.zoomIn },
    { role: 'zoomOut', label: labels.zoomOut },
    { type: 'separator' },
    { role: 'togglefullscreen', label: labels.toggleFullScreen },
  ];

  template.push({
    label: labels.view,
    submenu: viewSubmenu,
  });

  template.push({
    label: labels.window,
    submenu: [
      { role: 'minimize', label: labels.minimize },
      { role: 'close', label: labels.closeWindow },
    ],
  });

  template.push({
    role: 'help',
    label: labels.help,
    submenu: [
      {
        label: labels.documentation,
        ...(options.onOpenHelp ? { click: options.onOpenHelp } : {}),
      },
    ],
  });

  return template;
}

export interface ApplyApplicationMenuOptions extends BuildApplicationMenuOptions {
  /** Also sync `setActiveCraftKbLocale(effectiveLocale)` so bundled craft-kb reads follow UI locale (default: true). */
  readonly syncCraftKbLocale?: boolean;
  /** Optional menu adapter override for unit tests. */
  readonly menuApi?: Pick<typeof Menu, 'buildFromTemplate' | 'setApplicationMenu'>;
}

export type ApplicationMenuCallbacks = Pick<
  BuildApplicationMenuOptions,
  'onOpenSettings' | 'onOpenHelp' | 'onMenuEditAction' | 'getMainWindow'
>;

let currentAppliedLocale: AppMenuLocale | null = null;
let defaultApplicationMenuCallbacks: ApplicationMenuCallbacks | undefined;

/**
 * Register shared application-menu callbacks once from `main/index.ts` so subsequent
 * locale hot-refreshes (`applyApplicationMenu({ locale, isDev })` in `configIpc.ts`)
 * automatically retain `Cmd+,`, Help, and Edit menu handlers without widening `configIpc.ts`.
 */
export function setApplicationMenuCallbacks(callbacks: ApplicationMenuCallbacks | undefined): void {
  defaultApplicationMenuCallbacks = callbacks;
}

/** Return the locale last applied to the Electron application menu (if any). */
export function getAppliedAppMenuLocale(): AppMenuLocale | null {
  return currentAppliedLocale;
}

/**
 * Build and apply the localized Electron native application menu.
 * Safe to call repeatedly whenever user locale preferences change.
 */
export function applyApplicationMenu(options: ApplyApplicationMenuOptions = {}): {
  readonly locale: AppMenuLocale;
  readonly template: MenuItemConstructorOptions[];
} {
  const effectiveLocale = resolveAppMenuLocale(options.locale, options.systemLocale);
  const template = buildApplicationMenuTemplate({
    ...defaultApplicationMenuCallbacks,
    ...options,
    locale: effectiveLocale,
  });

  if (options.syncCraftKbLocale !== false) {
    setActiveCraftKbLocale(effectiveLocale);
  }

  const menuApi = options.menuApi ?? Menu;
  if (
    typeof menuApi?.buildFromTemplate === 'function' &&
    typeof menuApi?.setApplicationMenu === 'function'
  ) {
    const menu = menuApi.buildFromTemplate(template);
    menuApi.setApplicationMenu(menu);
  }

  currentAppliedLocale = effectiveLocale;
  return { locale: effectiveLocale, template };
}
