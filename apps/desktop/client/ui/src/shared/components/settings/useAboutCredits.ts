import { useLayoutEffect, useRef, useState } from 'react';

/** Both About entry points return to the initiating control and reading position. */
export function useAboutCredits() {
  const [creditsOpen, setCreditsOpen] = useState(false);
  const entryRef = useRef<HTMLButtonElement>(null);
  const origin = useRef<{ scroller: HTMLElement | null; top: number } | null>(null);
  useLayoutEffect(() => {
    if (creditsOpen || !origin.current) return;
    entryRef.current?.focus({ preventScroll: true });
    if (origin.current.scroller) origin.current.scroller.scrollTop = origin.current.top;
    origin.current = null;
  }, [creditsOpen]);
  const openCredits = () => {
    const scroller =
      entryRef.current?.closest<HTMLElement>('.settings-dialog-page, .about-dialog-content') ??
      null;
    origin.current = { scroller, top: scroller?.scrollTop ?? 0 };
    if (scroller) scroller.scrollTop = 0;
    setCreditsOpen(true);
  };
  return { creditsOpen, entryRef, openCredits, closeCredits: () => setCreditsOpen(false) };
}
