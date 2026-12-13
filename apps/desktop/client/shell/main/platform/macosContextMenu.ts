/**
 * 10-Locale Native Electron Context Menu (Spellcheck Suggestions + macOS Look Up + Edit).
 *
 * Reuses `APP_MENU_LABELS` for Cut / Copy / Paste / Paste and Match Style / Select All,
 * adds 10-locale Look Up & Add to Dictionary labels, and refuses to popup empty menus.
 */

import {
  Menu,
  type BrowserWindow,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
} from 'electron';
import { APP_MENU_LABELS, resolveAppMenuLocale, type AppMenuLocale } from '../appMenu';

export interface ContextMenuExtraLabels {
  readonly lookUp: string;
  readonly addToDictionary: string;
}

export const CONTEXT_MENU_EXTRA_LABELS: Readonly<Record<AppMenuLocale, ContextMenuExtraLabels>> =
  Object.freeze({
    'zh-CN': { lookUp: '查询“{word}”', addToDictionary: '添加到词典' },
    'zh-TW': { lookUp: '查詢「{word}」', addToDictionary: '加到詞典' },
    'en-US': { lookUp: 'Look Up “{word}”', addToDictionary: 'Add to Dictionary' },
    'ja-JP': { lookUp: '“{word}” を調べる', addToDictionary: '辞書に追加' },
    'ko-KR': { lookUp: '“{word}” 찾아보기', addToDictionary: '사전에 추가' },
    'es-ES': { lookUp: 'Consultar «{word}»', addToDictionary: 'Añadir al diccionario' },
    'fr-FR': { lookUp: 'Rechercher « {word} »', addToDictionary: 'Ajouter au dictionnaire' },
    'de-DE': { lookUp: '„{word}“ nachschlagen', addToDictionary: 'Zum Wörterbuch hinzufügen' },
    'pt-BR': { lookUp: 'Pesquisar “{word}”', addToDictionary: 'Adicionar ao dicionário' },
    'ru-RU': { lookUp: 'Найти «{word}»', addToDictionary: 'Добавить в словарь' },
  });

export interface ContextMenuWebContentsLike {
  isDestroyed?(): boolean;
  replaceMisspelling?(word: string): void;
  showDefinitionForSelection?(): void;
  session?: {
    addWordToSpellCheckerDictionary?(word: string): boolean;
  };
  on?(
    event: 'context-menu',
    listener: (event: unknown, params: Partial<ContextMenuParams>) => void,
  ): void;
  removeListener?(
    event: 'context-menu',
    listener: (event: unknown, params: Partial<ContextMenuParams>) => void,
  ): void;
}

export interface ContextMenuWindowLike {
  isDestroyed?(): boolean;
  webContents?: ContextMenuWebContentsLike;
}

export interface BuildNativeContextMenuOptions {
  readonly locale?: string | null;
  readonly systemLocale?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly webContents?: ContextMenuWebContentsLike;
}

const MAX_SPELLING_SUGGESTIONS = 5;
const MAX_LOOKUP_SELECTION_LENGTH = 64;

function truncateLookUpLabel(selection: string): string {
  return selection.length > 24 ? `${selection.slice(0, 23)}…` : selection;
}

/**
 * Builds a localized context menu template from Electron `ContextMenuParams`.
 * Returns an empty array when no applicable actions exist (callers MUST NOT popup an empty menu).
 */
export function buildNativeContextMenuTemplate(
  params: Partial<ContextMenuParams> | null | undefined,
  options: BuildNativeContextMenuOptions = {},
): MenuItemConstructorOptions[] {
  if (!params || typeof params !== 'object') return [];

  const locale = resolveAppMenuLocale(options.locale, options.systemLocale);
  const labels = APP_MENU_LABELS[locale];
  const extra = CONTEXT_MENU_EXTRA_LABELS[locale];
  const platform = options.platform ?? process.platform;
  const wc = options.webContents;

  const isEditable = params.isEditable === true;
  const selectionText = typeof params.selectionText === 'string' ? params.selectionText.trim() : '';
  const misspelledWord =
    typeof params.misspelledWord === 'string' ? params.misspelledWord.trim() : '';
  const suggestions = Array.isArray(params.dictionarySuggestions)
    ? params.dictionarySuggestions
        .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
        .slice(0, MAX_SPELLING_SUGGESTIONS)
    : [];
  const editFlags = params.editFlags ?? ({} as Partial<ContextMenuParams['editFlags']>);

  const template: MenuItemConstructorOptions[] = [];

  // 1. Spellcheck suggestions (editable fields with a misspelled token)
  if (isEditable && misspelledWord.length > 0) {
    for (const suggestion of suggestions) {
      template.push({
        label: suggestion,
        click: () => {
          if (wc?.isDestroyed?.()) return;
          wc?.replaceMisspelling?.(suggestion);
        },
      });
    }
    if (typeof wc?.session?.addWordToSpellCheckerDictionary === 'function') {
      if (suggestions.length > 0) {
        template.push({ type: 'separator' });
      }
      template.push({
        label: extra.addToDictionary,
        click: () => {
          if (wc?.isDestroyed?.()) return;
          wc.session?.addWordToSpellCheckerDictionary?.(misspelledWord);
        },
      });
    }
  }

  // 2. macOS-native Look Up (`showDefinitionForSelection`) for short non-multiline selections
  if (
    platform === 'darwin' &&
    selectionText.length > 0 &&
    selectionText.length <= MAX_LOOKUP_SELECTION_LENGTH &&
    !/[\r\n]/.test(selectionText) &&
    typeof wc?.showDefinitionForSelection === 'function'
  ) {
    if (template.length > 0) template.push({ type: 'separator' });
    template.push({
      label: extra.lookUp.replace('{word}', truncateLookUpLabel(selectionText)),
      click: () => {
        if (wc?.isDestroyed?.()) return;
        wc.showDefinitionForSelection?.();
      },
    });
  }

  // 3. Edit actions
  const editItems: MenuItemConstructorOptions[] = [];
  if (isEditable) {
    if (editFlags.canCut) {
      editItems.push({ role: 'cut', label: labels.cut });
    }
    if (editFlags.canCopy || selectionText.length > 0) {
      editItems.push({ role: 'copy', label: labels.copy });
    }
    if (editFlags.canPaste !== false) {
      editItems.push({ role: 'paste', label: labels.paste });
      if (platform === 'darwin') {
        editItems.push({ role: 'pasteAndMatchStyle', label: labels.pasteAndMatchStyle });
      }
    }
    if (editFlags.canSelectAll) {
      if (editItems.length > 0) editItems.push({ type: 'separator' });
      editItems.push({ role: 'selectAll', label: labels.selectAll });
    }
  } else if (selectionText.length > 0 && editFlags.canCopy !== false) {
    editItems.push({ role: 'copy', label: labels.copy });
  }

  if (editItems.length > 0) {
    if (template.length > 0) template.push({ type: 'separator' });
    template.push(...editItems);
  }

  return template;
}

export interface AttachNativeContextMenuOptions {
  readonly getLocale: () => string | null | undefined;
  readonly platform?: NodeJS.Platform;
  readonly menuApi?: Pick<typeof Menu, 'buildFromTemplate'>;
}

/**
 * Attaches the 10-locale native context menu listener to a BrowserWindow's `webContents`.
 * Returns an idempotent detach function.
 */
export function attachNativeContextMenu(
  win: ContextMenuWindowLike,
  options: AttachNativeContextMenuOptions,
): () => void {
  const wc = win?.webContents;
  if (!wc || typeof wc.on !== 'function') return () => {};

  const menuApi = options.menuApi ?? Menu;
  const listener = (_event: unknown, params: Partial<ContextMenuParams>): void => {
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
    const template = buildNativeContextMenuTemplate(params, {
      locale: options.getLocale(),
      platform: options.platform,
      webContents: wc,
    });
    if (template.length === 0) return;
    if (typeof menuApi?.buildFromTemplate !== 'function') return;
    const menu = menuApi.buildFromTemplate(template);
    menu.popup({ window: win as unknown as BrowserWindow });
  };

  wc.on('context-menu', listener);
  return () => {
    wc.removeListener?.('context-menu', listener);
  };
}
