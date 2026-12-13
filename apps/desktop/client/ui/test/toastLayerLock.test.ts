/** R4 regression: toast feedback must remain above modals with clickable actions.
 * F1 migrates the assertion to the actual Fluent adapter instead of orphan CSS.
 * Pixel stacking is checked by real-app acceptance; jsdom cannot paint layers.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const scales = readFileSync(resolve(here, '../src/shared/styles/scales.css'), 'utf8');
const toast = readFileSync(resolve(here, '../src/shared/components/Toast.tsx'), 'utf8');
const overlays = readFileSync(
  resolve(here, '../src/shared/components/fluent/overlays.tsx'),
  'utf8',
);
function zOf(name: string): number {
  const match = scales.match(new RegExp(`^\\s*--${name}:\\s*(\\d+)`, 'm'));
  expect(match).not.toBeNull();
  return Number(match![1]);
}

describe('Toast/modal layer contract', () => {
  it('places notification above both modal surface and backdrop', () => {
    expect(zOf('z-notification')).toBeGreaterThan(zOf('z-confirm-dialog'));
    expect(toast).toMatch(/toaster:\s*\{[^}]*zIndex: 'var\(--z-notification\)'/);
    expect(overlays).toMatch(/dialog:\s*\{[^}]*zIndex: 'var\(--z-confirm-dialog\)'/);
    expect(overlays).toMatch(/backdrop:\s*\{[^}]*zIndex: 'var\(--z-confirm-dialog\)'/);
  });
  it('passes clicks through empty toaster space and accepts toast actions', () => {
    expect(toast).toMatch(/toaster:\s*\{[^}]*pointerEvents: 'none'/);
    expect(toast).toMatch(/toast:\s*\{[^}]*pointerEvents: 'auto'/);
  });
});
