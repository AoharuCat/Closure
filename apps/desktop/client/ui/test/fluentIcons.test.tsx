import { render } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it } from 'vitest';
import {
  FluentIcon,
  LegacyMenuIcon,
  type FluentIconName,
} from '../src/shared/components/fluent/icons';

describe('FluentIcon slim single-SVG renderer', () => {
  it('renders a single decorative SVG with data-fui-icon and forwards ref', () => {
    const ref = createRef<SVGSVGElement>();
    const { container } = render(
      <FluentIcon ref={ref} name="settings" className="custom-cls" fontSize={18} />,
    );
    const svgs = container.querySelectorAll('svg');
    expect(svgs).toHaveLength(1);
    const svg = svgs[0]!;
    expect(ref.current).toBe(svg);
    expect(svg.getAttribute('data-fui-icon')).toBe('');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('viewBox')).toBe('0 0 20 20');
    expect(svg.getAttribute('font-size')).toBe('18');
    expect(svg.classList.contains('fui-Icon')).toBe(true);
    expect(svg.classList.contains('closure-fui-icon')).toBe(true);
    expect(svg.classList.contains('custom-cls')).toBe(true);
    expect(svg.classList.contains('fui-Icon-regular')).toBe(false);
    expect(svg.classList.contains('fui-Icon-filled')).toBe(false);
    expect(svg.querySelector('path')?.getAttribute('d')).toBeTruthy();
  });

  it('switches path glyph between regular and filled states for active nav/toggle icons', () => {
    const names: FluentIconName[] = [
      'settings',
      'sparkle',
      'eye',
      'shield',
      'book',
      'folder',
      'search',
    ];
    for (const name of names) {
      const reg = render(<FluentIcon name={name} filled={false} />);
      const fill = render(<FluentIcon name={name} filled={true} />);
      const regD = reg.container.querySelector('path')?.getAttribute('d');
      const fillD = fill.container.querySelector('path')?.getAttribute('d');
      expect(regD).toBeTruthy();
      expect(fillD).toBeTruthy();
      expect(fillD).not.toBe(regD);
    }
  });

  it('gracefully falls back to regular path when filled is requested on regular-only icons', () => {
    const reg = render(<FluentIcon name="add" filled={false} />);
    const fill = render(<FluentIcon name="add" filled={true} />);
    expect(fill.container.querySelector('path')?.getAttribute('d')).toBe(
      reg.container.querySelector('path')?.getAttribute('d'),
    );
  });

  it('applies accessible role and aria-label when title is provided', () => {
    const { container } = render(
      <FluentIcon name="info" title="More information" primaryFill="var(--accent)" />,
    );
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('aria-label')).toBe('More information');
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.hasAttribute('aria-hidden')).toBe(false);
    expect(svg.getAttribute('fill')).toBe('var(--accent)');
  });

  it('translates legacy menu ligatures and omits unknown names safely', () => {
    const { container: ok } = render(<LegacyMenuIcon name="auto_awesome" />);
    expect(ok.querySelector('svg[data-fui-icon]')).not.toBeNull();
    const { container: miss } = render(<LegacyMenuIcon name="nonexistent_ligature_xyz" />);
    expect(miss.firstChild).toBeNull();
  });
});
