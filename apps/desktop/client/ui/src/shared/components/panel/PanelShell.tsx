import './panel.css';
import {
  createContext,
  forwardRef,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from 'react';

/**
 * Unified panel shell (design §11.2).
 *
 * `surface`:
 * - `chrome`   — side/bottom panels sitting on the window material (no own fill);
 * - `layer`    — in-page panels inside the content layer (`.closure-layer`);
 * - `floating` — overlay-like panels (`.closure-acrylic`).
 *
 * The shell names itself after its `PanelHeader` title (aria-labelledby) unless an
 * explicit `aria-label` / `aria-labelledby` is passed. `className` and every other
 * attribute pass through so migrated panels keep their DOM/test selectors.
 */
export type PanelSurface = 'chrome' | 'layer' | 'floating';

type PanelContextValue = { titleId: string; registerTitle: (id: string | null) => void };
const PanelContext = createContext<PanelContextValue | null>(null);
export const usePanelContext = () => useContext(PanelContext);

const SURFACE_CLASS: Record<PanelSurface, string> = {
  chrome: '',
  layer: 'closure-layer',
  floating: 'closure-acrylic',
};

export type PanelShellProps = HTMLAttributes<HTMLElement> & {
  surface?: PanelSurface;
  /** Root element (default `section`). */
  as?: 'section' | 'div' | 'aside' | 'nav';
  /** Fill the parent's height (default true) so `PanelBody` can scroll. */
  fill?: boolean;
  children?: ReactNode;
};

export const PanelShell = forwardRef<HTMLElement, PanelShellProps>(function PanelShell(
  { surface = 'chrome', as: Root = 'section', fill = true, className, children, ...rest },
  ref,
) {
  const titleId = `${useId()}-panel-title`;
  const [registeredTitle, setRegisteredTitle] = useState<string | null>(null);
  const context = useMemo(() => ({ titleId, registerTitle: setRegisteredTitle }), [titleId]);
  const named = rest['aria-label'] !== undefined || rest['aria-labelledby'] !== undefined;
  return (
    <PanelContext.Provider value={context}>
      <Root
        aria-labelledby={!named && registeredTitle ? registeredTitle : undefined}
        {...rest}
        ref={ref as never}
        data-surface={surface}
        className={[
          'closure-panel',
          `closure-panel--${surface}`,
          SURFACE_CLASS[surface],
          fill && 'closure-panel--fill',
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {children}
      </Root>
    </PanelContext.Provider>
  );
});

/** Registers a header title with the enclosing shell (for aria-labelledby). */
export function usePanelTitleId(explicitId?: string): string | undefined {
  const ctx = usePanelContext();
  const register = ctx?.registerTitle;
  const id = explicitId ?? ctx?.titleId;
  useLayoutEffect(() => {
    if (!register || !id) return;
    register(id);
    return () => register(null);
  }, [register, id]);
  return id;
}
