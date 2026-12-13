import { useSyncExternalStore } from 'react';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../../../shared/store/storage';

export type ComposerBeamStyle =
  | 'antigravity'
  | 'aurora'
  | 'sunset'
  | 'amber'
  | 'glacier'
  | 'nebula'
  | 'theme'
  | 'off';

export const DEFAULT_COMPOSER_BEAM_STYLE: ComposerBeamStyle = 'antigravity';

export interface ComposerBeamPaletteOption {
  readonly id: ComposerBeamStyle;
  readonly labelKey: string;
  readonly descKey: string;
  /** CSS custom property color stops (0 raw colors). Empty for `'off'`. */
  readonly stops: readonly string[];
}

export const COMPOSER_BEAM_PALETTES: readonly ComposerBeamPaletteOption[] = [
  {
    id: 'antigravity',
    labelKey: 'agent.beamStyle.antigravity',
    descKey: 'agent.beamStyleDesc.antigravity',
    stops: [
      'var(--composer-beam-antigravity-1)',
      'var(--composer-beam-antigravity-2)',
      'var(--composer-beam-antigravity-3)',
      'var(--composer-beam-antigravity-4)',
      'var(--composer-beam-antigravity-5)',
      'var(--composer-beam-antigravity-6)',
    ],
  },
  {
    id: 'aurora',
    labelKey: 'agent.beamStyle.aurora',
    descKey: 'agent.beamStyleDesc.aurora',
    stops: [
      'var(--composer-beam-aurora-1)',
      'var(--composer-beam-aurora-2)',
      'var(--composer-beam-aurora-3)',
      'var(--composer-beam-aurora-4)',
    ],
  },
  {
    id: 'sunset',
    labelKey: 'agent.beamStyle.sunset',
    descKey: 'agent.beamStyleDesc.sunset',
    stops: [
      'var(--composer-beam-sunset-1)',
      'var(--composer-beam-sunset-2)',
      'var(--composer-beam-sunset-3)',
      'var(--composer-beam-sunset-4)',
    ],
  },
  {
    id: 'amber',
    labelKey: 'agent.beamStyle.amber',
    descKey: 'agent.beamStyleDesc.amber',
    stops: [
      'var(--composer-beam-amber-1)',
      'var(--composer-beam-amber-2)',
      'var(--composer-beam-amber-3)',
      'var(--composer-beam-amber-4)',
    ],
  },
  {
    id: 'glacier',
    labelKey: 'agent.beamStyle.glacier',
    descKey: 'agent.beamStyleDesc.glacier',
    stops: [
      'var(--composer-beam-glacier-1)',
      'var(--composer-beam-glacier-2)',
      'var(--composer-beam-glacier-3)',
      'var(--composer-beam-glacier-4)',
    ],
  },
  {
    id: 'nebula',
    labelKey: 'agent.beamStyle.nebula',
    descKey: 'agent.beamStyleDesc.nebula',
    stops: [
      'var(--composer-beam-nebula-1)',
      'var(--composer-beam-nebula-2)',
      'var(--composer-beam-nebula-3)',
      'var(--composer-beam-nebula-4)',
    ],
  },
  {
    id: 'theme',
    labelKey: 'agent.beamStyle.theme',
    descKey: 'agent.beamStyleDesc.theme',
    stops: ['var(--accent)', 'var(--accent-2)', 'var(--accent-strong)', 'var(--accent)'],
  },
  {
    id: 'off',
    labelKey: 'agent.beamStyle.off',
    descKey: 'agent.beamStyleDesc.off',
    stops: [],
  },
] as const;

const VALID_BEAM_STYLES = new Set<string>(COMPOSER_BEAM_PALETTES.map((p) => p.id));

export function isValidComposerBeamStyle(value: unknown): value is ComposerBeamStyle {
  return typeof value === 'string' && VALID_BEAM_STYLES.has(value);
}

export function getComposerBeamPalette(style: ComposerBeamStyle): ComposerBeamPaletteOption {
  return COMPOSER_BEAM_PALETTES.find((p) => p.id === style) ?? COMPOSER_BEAM_PALETTES[0];
}

const listeners = new Set<() => void>();

function emitChange(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // Never break sibling subscribers.
    }
  }
}

export function getComposerBeamStyle(): ComposerBeamStyle {
  const raw = readTypedStorage(STORAGE_KEYS.composerBeamStyle);
  return isValidComposerBeamStyle(raw) ? raw : DEFAULT_COMPOSER_BEAM_STYLE;
}

export function setComposerBeamStyle(style: ComposerBeamStyle): void {
  const normalized = isValidComposerBeamStyle(style) ? style : DEFAULT_COMPOSER_BEAM_STYLE;
  writeTypedStorage(STORAGE_KEYS.composerBeamStyle, normalized);
  emitChange();
}

export function subscribeComposerBeamStyle(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useComposerBeamStyle(): [ComposerBeamStyle, (style: ComposerBeamStyle) => void] {
  const style = useSyncExternalStore(
    subscribeComposerBeamStyle,
    getComposerBeamStyle,
    () => DEFAULT_COMPOSER_BEAM_STYLE,
  );
  return [style, setComposerBeamStyle];
}
