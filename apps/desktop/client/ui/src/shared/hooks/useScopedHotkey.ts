/**
 * Scope-aware keyboard shortcut registration hook.
 *
 * Priority order: `global` (10) < `editor` (20) < `dialog` (30) < `modal` (40).
 * Coordinates with `modalStackStore` to prevent lower-priority shortcuts from
 * bleeding through an active blocking modal, automatically suppresses events
 * during IME composition, and ignores editable inputs unless `allowInInput` is
 * explicitly opted in.
 */

import { useEffect, useRef } from 'react';
import { isMacPlatform, matchesKeyCode } from '../platform/macosShortcuts';
import { hasActiveBlockingModal, useModalStackStore } from '../store/modalStackStore';

export type HotkeyScope = 'global' | 'editor' | 'dialog' | 'modal';

const SCOPE_PRIORITY: Record<HotkeyScope, number> = {
  global: 10,
  editor: 20,
  dialog: 30,
  modal: 40,
};

export interface ScopedHotkeyOptions {
  /** Priority layer for conflict resolution (default `'global'`). */
  readonly scope?: HotkeyScope;
  /** Toggle registration on/off without unmounting (default `true`). */
  readonly enabled?: boolean;
  /** Allow firing when an `<input>`, `<textarea>`, `<select>`, or `contentEditable` holds focus (default `false`). */
  readonly allowInInput?: boolean;
  /** Call `event.preventDefault()` when matched (default `true`). */
  readonly preventDefault?: boolean;
  /** Call `event.stopPropagation()` when matched (default `false`). */
  readonly stopPropagation?: boolean;
  /**
   * Optional `modalStackStore` ID for `'dialog'` / `'modal'` scopes.
   * When provided, the hotkey fires only while `modalId` is the top modal.
   */
  readonly modalId?: string;
}

interface ParsedCombo {
  readonly mod: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly key: string;
}

interface HotkeyEntry {
  readonly id: number;
  readonly order: number;
  readonly scope: HotkeyScope;
  readonly combos: readonly ParsedCombo[];
  readonly allowInInput: boolean;
  readonly preventDefault: boolean;
  readonly stopPropagation: boolean;
  readonly modalId?: string;
  readonly handler: (event: KeyboardEvent) => void;
}

const registry = new Map<number, HotkeyEntry>();
let nextEntryId = 1;
let listenerAttached = false;

export function isImeComposingEvent(event: KeyboardEvent): boolean {
  return event.isComposing === true || event.key === 'Process' || event.keyCode === 229;
}

export function isEditableHotkeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function normalizeKeyToken(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === 'esc') return 'escape';
  if (lower === 'space' || lower === 'spacebar') return ' ';
  if (lower === 'return') return 'enter';
  if (lower === 'del') return 'delete';
  if (lower === 'up') return 'arrowup';
  if (lower === 'down') return 'arrowdown';
  if (lower === 'left') return 'arrowleft';
  if (lower === 'right') return 'arrowright';
  return lower;
}

export function parseHotkeyCombo(spec: string): ParsedCombo | null {
  const tokens = spec
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) return null;

  let mod = false;
  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;
  let key = '';

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'mod' || lower === 'cmdorctrl') mod = true;
    else if (lower === 'ctrl' || lower === 'control') ctrl = true;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') meta = true;
    else if (lower === 'alt' || lower === 'option') alt = true;
    else if (lower === 'shift') shift = true;
    else key = normalizeKeyToken(token);
  }

  if (!key) return null;
  return { mod, ctrl, meta, alt, shift, key };
}

function matchesCombo(event: KeyboardEvent, combo: ParsedCombo, isMac: boolean): boolean {
  const eventKey = normalizeKeyToken(event.key);
  const keyMatches =
    eventKey === combo.key ||
    (combo.alt &&
      combo.key.length === 1 &&
      /^[a-z]$/i.test(combo.key) &&
      matchesKeyCode(event, combo.key));
  if (!keyMatches) return false;

  const expectedCtrl = combo.ctrl || (combo.mod && !isMac);
  const expectedMeta = combo.meta || (combo.mod && isMac);

  if (event.ctrlKey !== expectedCtrl) return false;
  if (event.metaKey !== expectedMeta) return false;
  if (event.altKey !== combo.alt) return false;
  if (event.shiftKey !== combo.shift) return false;
  return true;
}

function isEntryEligible(entry: HotkeyEntry, event: KeyboardEvent): boolean {
  if (!entry.allowInInput && isEditableHotkeyTarget(event.target)) {
    return false;
  }

  if (entry.scope === 'global' || entry.scope === 'editor') {
    if (hasActiveBlockingModal()) return false;
    return true;
  }

  if (entry.modalId) {
    return useModalStackStore.getState().isTopModal(entry.modalId);
  }

  return true;
}

function dispatchScopedHotkeys(event: KeyboardEvent): void {
  if (registry.size === 0) return;
  if (isImeComposingEvent(event)) return;

  const isMac = isMacPlatform();
  const candidates = [...registry.values()].sort((a, b) => {
    const prioDiff = SCOPE_PRIORITY[b.scope] - SCOPE_PRIORITY[a.scope];
    if (prioDiff !== 0) return prioDiff;
    return b.order - a.order;
  });

  for (const entry of candidates) {
    if (!entry.combos.some((combo) => matchesCombo(event, combo, isMac))) continue;
    if (!isEntryEligible(entry, event)) continue;
    if (entry.preventDefault) event.preventDefault();
    if (entry.stopPropagation) event.stopPropagation();
    entry.handler(event);
    return;
  }
}

function ensureWindowListener(): void {
  if (listenerAttached || typeof window === 'undefined') return;
  // Use capture phase so scoped hotkeys (dialog/modal/editor) preempt bubble-phase global listeners.
  window.addEventListener('keydown', dispatchScopedHotkeys, true);
  listenerAttached = true;
}

function maybeDetachWindowListener(): void {
  if (!listenerAttached || registry.size > 0 || typeof window === 'undefined') return;
  window.removeEventListener('keydown', dispatchScopedHotkeys, true);
  listenerAttached = false;
}

/**
 * Imperative registration API for non-React callers or tests.
 * Returns an unsubscribe function.
 */
export function registerScopedHotkey(
  comboSpec: string | readonly string[],
  handler: (event: KeyboardEvent) => void,
  options?: ScopedHotkeyOptions,
): () => void {
  const specs = Array.isArray(comboSpec) ? comboSpec : [comboSpec];
  const combos = specs
    .map((spec) => parseHotkeyCombo(spec))
    .filter((parsed): parsed is ParsedCombo => parsed !== null);
  if (combos.length === 0) return () => {};

  const id = nextEntryId++;
  registry.set(id, {
    id,
    order: id,
    scope: options?.scope ?? 'global',
    combos,
    allowInInput: options?.allowInInput ?? false,
    preventDefault: options?.preventDefault ?? true,
    stopPropagation: options?.stopPropagation ?? false,
    modalId: options?.modalId,
    handler,
  });
  ensureWindowListener();

  return () => {
    registry.delete(id);
    maybeDetachWindowListener();
  };
}

/**
 * React hook registering a scope-aware keyboard shortcut.
 */
export function useScopedHotkey(
  comboSpec: string | readonly string[],
  handler: (event: KeyboardEvent) => void,
  options?: ScopedHotkeyOptions,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const enabled = options?.enabled ?? true;
  const scope = options?.scope ?? 'global';
  const allowInInput = options?.allowInInput ?? false;
  const preventDefault = options?.preventDefault ?? true;
  const stopPropagation = options?.stopPropagation ?? false;
  const modalId = options?.modalId;
  const serializedSpecs = typeof comboSpec === 'string' ? comboSpec : comboSpec.join('\u0000');

  useEffect(() => {
    if (!enabled) return;
    const specs = serializedSpecs.includes('\u0000')
      ? serializedSpecs.split('\u0000')
      : [serializedSpecs];
    return registerScopedHotkey(specs, (event) => handlerRef.current(event), {
      scope,
      allowInInput,
      preventDefault,
      stopPropagation,
      modalId,
    });
  }, [enabled, scope, allowInInput, preventDefault, stopPropagation, modalId, serializedSpecs]);
}

/** Test-only cleanup helper. */
export function __resetScopedHotkeysForTests(): void {
  registry.clear();
  maybeDetachWindowListener();
}
