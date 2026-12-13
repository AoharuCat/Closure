import type { ElementHandle, Frame, Page } from 'playwright-core';
import type {
  BrowserElementHint,
  BrowserTarget,
} from '@closure/shared-contracts/contracts/browser-research';

/** Installed before site JS in the fresh, owned profile. These restrictions are also
 * backed by the HTTP bridge and dead proxy, not presented as an OS network sandbox. */
export function installPageRestrictions(): void {
  const global = globalThis as unknown as { __closureBrowserRevision?: number };
  if (global.__closureBrowserRevision !== undefined) return;
  global.__closureBrowserRevision = 0;
  new MutationObserver(() => {
    global.__closureBrowserRevision! += 1;
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  document.addEventListener(
    'scroll',
    () => {
      global.__closureBrowserRevision! += 1;
    },
    true,
  );
  const refuse = () => {
    throw new Error('This browser capability is not qualified for research');
  };
  if ('serviceWorker' in navigator)
    Object.defineProperty(navigator.serviceWorker, 'register', {
      value: refuse,
      configurable: false,
    });
  for (const name of [
    'WebSocket',
    'WebTransport',
    'RTCPeerConnection',
    'webkitRTCPeerConnection',
    'Worker',
    'SharedWorker',
  ]) {
    if (name in window) Object.defineProperty(window, name, { value: refuse, configurable: false });
  }
  // Native popup creation can focus a new OS window before the host can hide it.
  // New pages are opened only through the background CDP new_page operation.
  Object.defineProperty(window, 'open', { value: () => null, configurable: false });
  for (const name of ['focus', 'moveTo', 'moveBy', 'resizeTo', 'resizeBy', 'print']) {
    Object.defineProperty(window, name, { value: () => undefined, configurable: false });
  }
  Object.defineProperty(Element.prototype, 'requestFullscreen', {
    value: refuse,
    configurable: false,
  });
  for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
    if (name in window) Object.defineProperty(window, name, { value: refuse, configurable: false });
  }
  document.addEventListener(
    'click',
    (event) => {
      if ((event.target as Element | null)?.closest('input[type=file]')) event.preventDefault();
      const link = (event.target as Element | null)?.closest('a[target]');
      if (link && !['_self', '_parent', '_top', ''].includes(link.getAttribute('target') ?? ''))
        event.preventDefault();
      const anchor = (event.target as Element | null)?.closest('a[href]');
      if (
        anchor &&
        !['http:', 'https:', 'javascript:'].includes((anchor as HTMLAnchorElement).protocol)
      )
        event.preventDefault();
    },
    true,
  );
}

export interface ObservationBinding {
  observationId: string;
  page: Page;
  frame: Frame;
  stamp: string;
  clip?: { x: number; y: number; width: number; height: number };
  screenshot?: { width: number; height: number; cssWidth: number; cssHeight: number };
  refs: Map<
    string,
    {
      handle: ElementHandle<Element>;
      bounds: BrowserElementHint['bounds'];
      role: string;
      name: string;
    }
  >;
}
export async function pageStamp(page: Page, frame: Frame): Promise<string> {
  const state = async (target: Frame) =>
    target.evaluate(() => ({
      url: location.href,
      x: scrollX,
      y: scrollY,
      width: innerWidth,
      height: innerHeight,
      scale: devicePixelRatio,
      revision:
        (globalThis as unknown as { __closureBrowserRevision?: number }).__closureBrowserRevision ??
        0,
    }));
  return JSON.stringify([
    await state(page.mainFrame()),
    frame === page.mainFrame() ? null : await state(frame),
  ]);
}

export async function collectObservation(
  page: Page,
  frame: Frame,
  observationId: string,
): Promise<{
  binding: ObservationBinding;
  elements: BrowserElementHint[];
  text: string;
  structure: {
    hiddenStructureHints: string[];
    textScope: string;
    renderedTextTruncated: boolean;
    omittedInteractiveElements: number;
  };
  viewport: { width: number; height: number; deviceScaleFactor: number };
  scroll: { x: number; y: number };
  handoffReason?: string;
}> {
  const stamp = await pageStamp(page, frame);
  const info = await frame.evaluate(() => {
    const visible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const css = getComputedStyle(element);
      return (
        rect.width > 0 && rect.height > 0 && css.display !== 'none' && css.visibility !== 'hidden'
      );
    };
    const password = [...document.querySelectorAll('input[type=password]')].some(visible);
    const challenge = [...document.querySelectorAll('iframe,[data-browser-handoff]')].some(
      (element) =>
        visible(element) &&
        /captcha|challenge|verify|handoff/i.test(
          `${element.getAttribute('src') ?? ''} ${element.getAttribute('title') ?? ''} ${element.getAttribute('data-browser-handoff') ?? ''}`,
        ),
    );
    const fullText = document.body?.innerText ?? '';
    const text = fullText.slice(0, 200000);
    const words =
      /verify (?:that )?you(?:'re| are) human|checking your browser|人机验证|安全验证|请输入验证码/i.test(
        text.slice(0, 12000),
      );
    const hiddenStructureHints = [
      ...document.querySelectorAll('[hidden],[aria-hidden=true],details:not([open])'),
    ]
      .slice(0, 24)
      .map(
        (element) =>
          `${element.tagName.toLowerCase()}: ${(element.textContent ?? '').trim().slice(0, 120)}`,
      );
    return {
      text,
      renderedTextTruncated: fullText.length > text.length,
      hiddenStructureHints,
      scroll: { x: scrollX, y: scrollY },
      ...(password
        ? { handoffReason: 'Visible login/password field requires user handling' }
        : challenge || words
          ? { handoffReason: 'Possible human verification requires user handling' }
          : {}),
    };
  });
  const viewport = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    deviceScaleFactor: devicePixelRatio,
  }));
  // Pick only viewport candidates in the renderer, avoiding thousands of remote
  // handles for offscreen/hidden menus. This reads layout; it changes no site CSS.
  const selected = await frame.evaluateHandle(() => {
    const nodes = document.querySelectorAll(
      'a,button,input,textarea,select,summary,canvas,[role],[tabindex],iframe',
    );
    const elements: Element[] = [];
    for (const element of nodes) {
      const rect = element.getBoundingClientRect(),
        style = getComputedStyle(element);
      if (
        rect.width &&
        rect.height &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < innerHeight &&
        rect.left < innerWidth &&
        style.visibility !== 'hidden' &&
        style.display !== 'none'
      )
        elements.push(element);
      if (elements.length >= 160) break;
    }
    return { elements, total: nodes.length };
  });
  const nodes = await selected.getProperty('elements');
  const properties = await nodes.getProperties();
  const handles = [...properties.values()]
    .map((handle) => handle.asElement())
    .filter((handle): handle is ElementHandle<Element> => handle !== null);
  const total = await (await selected.getProperty('total')).jsonValue();
  await nodes.dispose();
  await selected.dispose();
  const elements: BrowserElementHint[] = [];
  const refs: ObservationBinding['refs'] = new Map();
  let omitted = total - handles.length;
  for (const handle of handles) {
    const hint = await handle.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (
        !element.isConnected ||
        !rect.width ||
        !rect.height ||
        style.visibility === 'hidden' ||
        style.display === 'none' ||
        rect.bottom <= 0 ||
        rect.right <= 0 ||
        rect.top >= innerHeight ||
        rect.left >= innerWidth
      )
        return null;
      const tag = element.tagName.toLowerCase();
      const inputType = element.getAttribute('type')?.toLowerCase() ?? 'text';
      const implicitRole =
        tag === 'button' || tag === 'summary'
          ? 'button'
          : tag === 'a' && element.hasAttribute('href')
            ? 'link'
            : tag === 'textarea'
              ? 'textbox'
              : tag === 'select'
                ? 'combobox'
                : tag === 'input'
                  ? ['checkbox', 'radio'].includes(inputType)
                    ? inputType
                    : ['submit', 'button', 'reset'].includes(inputType)
                      ? 'button'
                      : 'textbox'
                  : '';
      const labelled = (element.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ')
        .trim();
      const labels =
        'labels' in element
          ? [...((element as HTMLInputElement).labels ?? [])]
              .map((label) => label.textContent ?? '')
              .join(' ')
              .trim()
          : '';
      const value =
        tag === 'input' && ['submit', 'button', 'reset'].includes(inputType)
          ? (element as HTMLInputElement).value
          : undefined;
      return {
        tag,
        role: element.getAttribute('role') ?? implicitRole,
        name: (
          element.getAttribute('aria-label') ??
          (labelled || labels || element.getAttribute('alt') || value || element.textContent) ??
          ''
        )
          .trim()
          .slice(0, 240),
      };
    });
    // PW boundingBox is in main viewport CSS coordinates, including nested iframe offsets.
    const bounds = hint ? await handle.boundingBox() : null;
    if (!hint || !bounds || elements.length >= 160) {
      omitted += 1;
      await handle.dispose();
      continue;
    }
    const ref = `e${elements.length + 1}`;
    elements.push({ ref, ...hint, bounds });
    refs.set(ref, { handle, bounds, role: hint.role, name: hint.name });
  }
  return {
    binding: { observationId, page, frame, stamp, refs },
    elements,
    text: info.text,
    structure: {
      hiddenStructureHints: info.hiddenStructureHints,
      textScope:
        'Rendered document text can include offscreen text; hidden hints are NOT visual evidence',
      renderedTextTruncated: info.renderedTextTruncated,
      omittedInteractiveElements: omitted,
    },
    viewport,
    scroll: info.scroll,
    ...(info.handoffReason ? { handoffReason: info.handoffReason } : {}),
  };
}

export async function resolveTarget(
  binding: ObservationBinding | undefined,
  target: BrowserTarget,
): Promise<{
  point: { x: number; y: number };
  handle?: ElementHandle<Element>;
}> {
  if (
    !binding ||
    binding.observationId !== target.observationId ||
    binding.page.isClosed() ||
    binding.frame.isDetached() ||
    (await pageStamp(binding.page, binding.frame)) !== binding.stamp
  )
    throw new Error('browser-target-stale: observe again');
  if (target.kind === 'point') {
    const size = binding.screenshot;
    if (!size) throw new Error('browser-target-stale: screenshot unavailable');
    if (target.x >= size.width || target.y >= size.height)
      throw new Error('browser-point-outside-current-screenshot');
    return {
      point: {
        x: (target.x * size.cssWidth) / size.width + (binding.clip?.x ?? 0),
        y: (target.y * size.cssHeight) / size.height + (binding.clip?.y ?? 0),
      },
    };
  }
  const candidates =
    target.kind === 'accessible'
      ? [...binding.refs.values()].filter(
          (item) => item.role === target.role && item.name === target.name,
        )
      : [];
  const item =
    target.kind === 'accessible'
      ? candidates.length === 1
        ? candidates[0]
        : undefined
      : binding.refs.get(target.ref);
  if (!item) throw new Error('browser-target-stale: unknown reference');
  const current = await item.handle.boundingBox();
  if (
    !current ||
    Object.entries(current).some(
      ([key, value]) => Math.abs(value - item.bounds[key as keyof typeof current]) > 1,
    )
  ) {
    throw new Error('browser-target-moved: observe again');
  }
  return {
    handle: item.handle,
    point: { x: current.x + current.width / 2, y: current.y + current.height / 2 },
  };
}

export async function disposeBinding(binding: ObservationBinding | undefined): Promise<void> {
  if (binding)
    await Promise.all(
      [...binding.refs.values()].map((item) => item.handle.dispose().catch(() => undefined)),
    );
}
