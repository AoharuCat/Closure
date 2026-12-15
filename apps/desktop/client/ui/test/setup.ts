// jsdom localStorage polyfill — 确保模块级代码能正常访问
if (
  typeof globalThis.localStorage === 'undefined' ||
  typeof globalThis.localStorage.getItem !== 'function'
) {
  const store = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  } as Storage;
}

import type { TestingLibraryMatchers } from '@testing-library/jest-dom/matchers';
import { afterAll, beforeEach, expect } from 'vitest';

// Vitest 5 shares this surface across sync, async and asymmetric assertions.
declare module 'vitest' {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>
    extends TestingLibraryMatchers<unknown, R> {}
}

// 09-01 B4（chat 图片附件）：jsdom 的 crypto 无 subtle（sha256Hex 用 WebCrypto）——
// 缺时补 node webcrypto（superset：getRandomValues 面保留，既有测试零影响）。
if (typeof (globalThis.crypto as { subtle?: unknown } | undefined)?.subtle === 'undefined') {
  const { webcrypto } = await import('node:crypto');
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    configurable: true,
    writable: true,
  });
}

const isDomEnvironment = typeof window !== 'undefined' && typeof HTMLElement !== 'undefined';

if (isDomEnvironment) {
  // jsdom VM contexts (vmThreads/vmForks) do not inherit Node's newer Web Stream
  // or structuredClone globals; fill any missing ones from Node built-ins so
  // tests behave identically to threads/forks while keeping full VM isolation.
  if (typeof globalThis.ReadableStream === 'undefined') {
    const webStreams = await import('node:stream/web');
    for (const key of [
      'ReadableStream',
      'WritableStream',
      'TransformStream',
      'ByteLengthQueuingStrategy',
      'CountQueuingStrategy',
      'TextEncoderStream',
      'TextDecoderStream',
    ] as const) {
      if (
        typeof (globalThis as Record<string, unknown>)[key] === 'undefined' &&
        key in webStreams
      ) {
        Object.defineProperty(globalThis, key, {
          value: (webStreams as Record<string, unknown>)[key],
          configurable: true,
          writable: true,
        });
      }
    }
  }
  if (typeof globalThis.MessageChannel === 'undefined') {
    const wt = await import('node:worker_threads');
    for (const key of ['MessageChannel', 'MessagePort', 'BroadcastChannel'] as const) {
      if (typeof (globalThis as Record<string, unknown>)[key] === 'undefined' && key in wt) {
        Object.defineProperty(globalThis, key, {
          value: (wt as Record<string, unknown>)[key],
          configurable: true,
          writable: true,
        });
      }
    }
  }
  if (typeof globalThis.structuredClone === 'undefined') {
    const { deserialize, serialize } = await import('node:v8');
    Object.defineProperty(globalThis, 'structuredClone', {
      value: <T>(value: T): T => deserialize(serialize(value)) as T,
      configurable: true,
      writable: true,
    });
  }

  const [
    { configure },
    domMatchers,
    { createKeyborg, disposeKeyborg },
    { loadLocale: preloadI18nLocale },
  ] = await Promise.all([
    import('@testing-library/react'),
    import('@testing-library/jest-dom/matchers'),
    import('keyborg'),
    import('../src/shared/i18n/useI18n'),
  ]);
  const i18nPreloadPromise = Promise.all([preloadI18nLocale('zh-CN'), preloadI18nLocale('en-US')]);

  // Align @testing-library async queries (findBy* / waitFor) with vitest.config.ts
  // parallel-worker headroom so cold React.lazy chunk imports and Fluent portals
  // don't flake under heavy CPU contention (testTimeout is 30_000ms).
  configure({ asyncUtilTimeout: 10_000 });

  expect.extend(domMatchers);

  // Fluent/Tabster instruments native focus while user-event replaces focus with
  // a getter-only descriptor. Keep one real Keyborg owner for the test module so
  // component cleanup/remount does not reinstall it onto that getter. Restore the
  // native descriptor before final disposal; this does not mock focus behavior.
  const nativeFocusDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'focus')!;
  const testKeyborg = createKeyborg(window);
  const keyborgFocusDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'focus')!;
  afterAll(() => {
    Object.defineProperty(HTMLElement.prototype, 'focus', nativeFocusDescriptor);
    disposeKeyborg(testKeyborg);
  });

  // user-event leaves a getter-only descriptor behind. Restore the persistent
  // owner's instrumented descriptor: restoring raw native focus would bypass
  // Keyborg's programmatic-focus marker while its existing core stays alive,
  // preventing Tabster from activating the modal and hiding its background.
  // Also dispose any stale Tabster window singleton left over after a prior test's
  // cleanup() so its dangling 250ms Modalizer `_hiddenUpdateTimer` cannot fire mid-test
  // and stamp `aria-hidden="true"` onto newly opened dialogs in the next test.
  beforeEach(() => {
    const hasMountedContent = Array.from(document.body.children).some(
      (child) => !child.hasAttribute('data-tabster-dummy'),
    );
    if (!hasMountedContent) {
      const staleTabster = (window as unknown as { __tabsterInstance?: { dispose?: () => void } })
        .__tabsterInstance;
      staleTabster?.dispose?.();
    }
    Object.defineProperty(HTMLElement.prototype, 'focus', {
      ...keyborgFocusDescriptor,
      configurable: true,
    });
  });

  if (typeof HTMLElement.prototype.scrollIntoView !== 'function') {
    HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  }

  // Fluent MessageBar reflow uses window.ResizeObserver. jsdom has no layout
  // observer; keep its ownership lifecycle without synthesizing geometry/events.
  class JsdomResizeObserver implements ResizeObserver {
    private readonly targets = new Set<Element>();
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }
  const installResizeObserver = () => {
    for (const surface of [globalThis, window]) {
      if (typeof surface.ResizeObserver !== 'function') {
        Object.defineProperty(surface, 'ResizeObserver', {
          value: JsdomResizeObserver,
          configurable: true,
          writable: true,
        });
      }
    }
  };
  installResizeObserver();
  beforeEach(installResizeObserver);

  // Await baseline zh-CN & en-US precompiled JSON bundles (started in parallel
  // with DOM setup above) so synchronous component/translator tests read them on
  // frame 1 while keeping the remaining 8 locales lazy-loaded on demand.
  await i18nPreloadPromise;
} else if (process.env.CLOSURE_PRELOAD_I18N === '1') {
  const { loadLocale: preloadI18nLocale } = await import('../src/shared/i18n/useI18n');
  await Promise.all([preloadI18nLocale('zh-CN'), preloadI18nLocale('en-US')]);
}
