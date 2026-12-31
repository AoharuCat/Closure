import { getDesktopNamespace } from '../api/callDesktop';
/**
 * Cross-platform macOS (`Cmd` / `⌘`) & Windows/Linux (`Ctrl`) shortcut utilities.
 *
 * All helpers read the active platform dynamically at call time (never cached at
 * module top level) so runtime bridge changes and unit tests switching
 * `window.closureDesktop.system.platform` between `'darwin'` and `'win32'` take
 * effect immediately without module reloads.
 *
 * Formatted outputs contain key symbols only (zero natural language), keeping
 * 100% parity with the 10-locale i18n guard.
 */

export interface ShortcutSpec {
  readonly mod?: boolean;
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean;
  readonly key: string;
}

/**
 * Resolve whether the current runtime platform is macOS (`darwin`).
 * Priority: explicit `platformOverride` -> `window.closureDesktop?.system?.platform`
 * -> `navigator.platform` / `navigator.userAgent` fallback when bridge is absent.
 */
export function isMacPlatform(platformOverride?: string): boolean {
  const explicit =
    platformOverride ??
    (typeof window !== 'undefined' ? getDesktopNamespace('system')?.platform : undefined);
  if (typeof explicit === 'string' && explicit.length > 0) {
    return explicit.toLowerCase() === 'darwin';
  }
  if (typeof navigator !== 'undefined') {
    const navPlatform = typeof navigator.platform === 'string' ? navigator.platform : '';
    if (navPlatform) return /mac/i.test(navPlatform);
    const ua = typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
    if (ua) return /\bmac(?:intosh| os x)\b/i.test(ua);
  }
  return false;
}

/**
 * Match the platform's primary command modifier (`⌘` on macOS, `Ctrl` elsewhere),
 * rejecting simultaneous `Ctrl+Cmd` chords.
 */
export function isPrimaryMod(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey'>,
  platformOverride?: string,
): boolean {
  return isMacPlatform(platformOverride)
    ? Boolean(e.metaKey && !e.ctrlKey)
    : Boolean(e.ctrlKey && !e.metaKey);
}

/**
 * Match canvas zoom wheel modifier across platforms:
 * accepts both `ctrlKey` (Windows/Linux Ctrl+wheel & macOS trackpad pinch-to-zoom)
 * and `metaKey` (macOS external mouse Cmd+wheel).
 */
export function isZoomWheelMod(e: Pick<WheelEvent, 'ctrlKey' | 'metaKey'>): boolean {
  return Boolean(e.ctrlKey || e.metaKey);
}

/**
 * Match a keyboard letter across Latin layouts (QWERTY, German QWERTZ, French AZERTY),
 * CapsLock, Cyrillic/IME layouts, and macOS Option dead-key/symbol outputs:
 * - ASCII Latin letters (`a`-`z` / `A`-`Z`) match `e.key` directly so `de-DE` QWERTZ
 *   (`z` -> `KeyY`) and `fr-FR` AZERTY (`z` -> `KeyW`) honor the printed letter.
 * - Non-ASCII / dead-key / IME outputs (`'®'`, `'ƒ'`, `'Dead'`, Cyrillic, etc.)
 *   fall back to physical `e.code === \`Key${upper}\``.
 */
export function matchesKeyCode(e: Pick<KeyboardEvent, 'key' | 'code'>, letter: string): boolean {
  if (typeof e.key === 'string' && /^[a-z]$/i.test(e.key)) {
    return e.key.toLowerCase() === letter.toLowerCase();
  }
  const upper = letter.toUpperCase();
  return e.code === `Key${upper}`;
}

/**
 * Match the in-editor Find shortcut (`⌘F` on macOS, `Ctrl+F` elsewhere).
 */
export function isFindShortcut(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'key' | 'code'>,
  platformOverride?: string,
): boolean {
  return isPrimaryMod(e, platformOverride) && !e.altKey && !e.shiftKey && matchesKeyCode(e, 'F');
}

/**
 * Match the in-editor Replace shortcut:
 * - macOS: `⌥⌘F` (`metaKey && altKey && !ctrlKey && !shiftKey && KeyF`), avoiding macOS system `⌘H` (Hide App).
 * - Windows/Linux: `Ctrl+H` (`ctrlKey && !metaKey && !altKey && !shiftKey && KeyH`).
 */
export function isReplaceShortcut(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'key' | 'code'>,
  platformOverride?: string,
): boolean {
  if (isMacPlatform(platformOverride)) {
    return Boolean(e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey && matchesKeyCode(e, 'F'));
  }
  return Boolean(e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && matchesKeyCode(e, 'H'));
}

/**
 * Match file-tab cycling shortcut (`Ctrl+Tab` / `Ctrl+Shift+Tab`) uniformly across
 * all platforms — never hijacking macOS system app-switcher `Cmd+Tab`.
 */
export function isTabCycleShortcut(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'key'>,
): boolean {
  return Boolean(e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab');
}

/**
 * Short display label for the platform primary modifier (`'⌘'` on macOS, `'Ctrl'` elsewhere).
 */
export function formatPrimaryModLabel(platformOverride?: string): string {
  return isMacPlatform(platformOverride) ? '⌘' : 'Ctrl';
}

function normalizeDisplayKey(key: string): string {
  return key.length === 1 ? key.toUpperCase() : key;
}

/**
 * Format a shortcut specification into ordered display tokens (e.g. for `<kbd>` badges).
 * - macOS: `['⌃', '⌥', '⌘', '⇧', key]` (e.g. `['⌘', '⇧', 'P']`, `['⌥', '⌘', 'F']`, `['⌃', 'Tab']`)
 * - Windows/Linux: `['Ctrl', 'Alt', 'Shift', key]` (e.g. `['Ctrl', 'Shift', 'P']`, `['Alt', 'R']`)
 */
export function formatShortcutTokens(spec: ShortcutSpec, platformOverride?: string): string[] {
  const isMac = isMacPlatform(platformOverride);
  const tokens: string[] = [];
  if (isMac) {
    if (spec.ctrl) tokens.push('⌃');
    if (spec.alt) tokens.push('⌥');
    if (spec.mod) tokens.push('⌘');
    if (spec.shift) tokens.push('⇧');
  } else {
    if (spec.ctrl || spec.mod) tokens.push('Ctrl');
    if (spec.alt) tokens.push('Alt');
    if (spec.shift) tokens.push('Shift');
  }
  tokens.push(normalizeDisplayKey(spec.key));
  return tokens;
}

/**
 * Format a shortcut specification into a compact platform-native display string.
 * - macOS: tight Apple symbol concatenation (`⌘S`, `⌘⇧S`, `⌥⌘F`, `⌃Tab`, `⌃⇧Tab`, `⌘⇧P`, `⌥R`)
 * - Windows/Linux: `+`-joined tokens (`Ctrl+S`, `Ctrl+Shift+S`, `Ctrl+H`, `Ctrl+Tab`, `Ctrl+Shift+P`, `Alt+R`)
 */
export function formatShortcut(spec: ShortcutSpec, platformOverride?: string): string {
  const tokens = formatShortcutTokens(spec, platformOverride);
  return isMacPlatform(platformOverride) ? tokens.join('') : tokens.join('+');
}

/**
 * Convenience formatter for the platform-specific Replace shortcut (`⌥⌘F` on macOS, `Ctrl+H` elsewhere).
 */
export function formatReplaceShortcut(platformOverride?: string): string {
  return isMacPlatform(platformOverride)
    ? formatShortcut({ mod: true, alt: true, key: 'F' }, platformOverride)
    : formatShortcut({ mod: true, key: 'H' }, platformOverride);
}
