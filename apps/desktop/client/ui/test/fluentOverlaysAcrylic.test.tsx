/** W1-C: the shared Fluent overlay wrappers carry the in-app Acrylic class (design §4.2). */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogTitle,
  FluentProvider,
  MenuItem,
  MenuList,
  MenuTrigger,
  PopoverTrigger,
  webLightTheme,
} from '@fluentui/react-components';
import {
  DialogSurface,
  Menu,
  MenuPopover,
  Popover,
  PopoverSurface,
} from '../src/shared/components/fluent/overlays';

const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 800 }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('shared overlay wrappers', () => {
  it('DialogSurface stays opaque (Win11 ContentDialog) and keeps the caller className', () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <Dialog open>
          <DialogSurface className="settings-dialog" aria-label="Sample">
            <DialogBody>
              <DialogTitle>Sample</DialogTitle>
              <DialogContent>content</DialogContent>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      </FluentProvider>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Sample' });
    expect(dialog).toHaveClass('settings-dialog');
    expect(dialog).not.toHaveClass('closure-acrylic');
  });

  it('MenuPopover and PopoverSurface carry closure-acrylic', () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <Menu open>
          <MenuTrigger disableButtonEnhancement>
            <button type="button">menu</button>
          </MenuTrigger>
          <MenuPopover data-testid="menu-popover">
            <MenuList>
              <MenuItem>One</MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
        <Popover open>
          <PopoverTrigger disableButtonEnhancement>
            <button type="button">pop</button>
          </PopoverTrigger>
          <PopoverSurface data-testid="popover-surface" className="extra">
            body
          </PopoverSurface>
        </Popover>
      </FluentProvider>,
    );
    expect(screen.getByTestId('menu-popover')).toHaveClass('closure-acrylic');
    expect(screen.getByTestId('popover-surface')).toHaveClass('closure-acrylic', 'extra');
  });
});
