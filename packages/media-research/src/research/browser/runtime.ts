import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Frame, Page } from 'playwright-core';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import {
  browserActionSchema,
  browserObserveOptionsSchema,
  type BrowserAction,
  type BrowserBackend,
  type BrowserObservationResult,
  type BrowserObserveOptions,
  type BrowserOwner,
  type BrowserSessionView,
} from '@closure/shared-contracts/contracts/browser-research';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { resolveResearchBrowserExecutable } from '../managedTools';
import {
  BrowserTerminationError,
  launchOwnedChromium,
  type BrowserLaunchOptions,
  type OwnedChromium,
} from './chromium';
import { assertOwnedBrowserProfileDir, resolveLinuxBrowserProfileDir } from './linuxBrowserSupport';
import { installBrowserNetwork, raceAbort, type BrowserNetworkOptions } from './network';
import type { BrowserPageNetwork } from './cdpNetwork';
import {
  collectObservation,
  disposeBinding,
  installPageRestrictions,
  pageStamp,
  resolveTarget,
  type ObservationBinding,
} from './observation';
import { BrowserSnapshotStore, type BrowserSnapshotRegistry } from './snapshotStore';

const LIMITATIONS = [
  'Owned headed Chromium CDP subset (Windows & macOS interactive takeover; Linux headless); other backends require separate qualification',
  'Screenshots preserve CSS and animation; rendered text/DOM are auxiliary, not proof of visual consumption',
  'Service/shared workers, WebSocket/WebTransport/WebRTC, native popup/file/print/fullscreen controls and downloads are disabled; use new_page for links',
  'HTTP uses the research-session bridge; dead proxy refuses un-intercepted browser requests. This is not a complete OS network sandbox',
  'Default public reading has no account/write grant. Non-GET/HEAD requests require the trusted host effect gate',
  'Point actions inside iframe surfaces require visible frame references; coordinate-only form effect checks cannot inspect a cross-origin surface',
];
interface Session {
  owner: BrowserOwner;
  id: string;
  backend: BrowserBackend;
  state: BrowserSessionView['state'];
  handoffReason?: string;
  controller: AbortController;
  driver?: OwnedChromium;
  launch?: Promise<OwnedChromium>;
  network?: BrowserPageNetwork;
  pages: Map<string, Page>;
  frames: Map<string, Frame>;
  activePageId: string;
  activeFrameId: string;
  binding?: ObservationBinding;
  lastObservationId?: string;
  directory: string;
  profileDir: string;
  issues: BrowserNetworkOptions['issues'];
  busy: boolean;
  humanControlled: boolean;
  shutdown?: Promise<void>;
  shutdownDone?: boolean;
  releaseParent?: () => void;
}

const activeBrowserRuntimes = new Set<BrowserResearchRuntime>();

/**
 * Stop and await teardown of all active browser-research sessions targeting `projectDir`
 * across all live `BrowserResearchRuntime` instances (including `browserResearchHost.runtime`),
 * ensuring Chromium profile locks are released before Windows project delete/rename.
 */
export async function stopProjectBrowserResearchSessions(projectDir: string): Promise<void> {
  const runtimes = [...activeBrowserRuntimes];
  if (runtimes.length === 0) return;
  await Promise.allSettled(runtimes.map((runtime) => runtime.closeProjectSessions(projectDir)));
}
export interface BrowserRuntimeOptions extends BrowserSnapshotRegistry {
  executablePath?: string;
  cloakQualification?: BrowserLaunchOptions['cloakQualification'];
  viewport?: { width: number; height: number };
  allowlist?: readonly string[];
  authorizeRequest?: BrowserNetworkOptions['authorizeRequest'];
  /** Trusted host policy, never supplied as a model parameter. */
  authorizeAction?: (owner: BrowserOwner, action: BrowserAction) => Promise<boolean>;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Test seam uses the same narrow driver; production default is the owned CDP launcher. */
  launch?: typeof launchOwnedChromium;
}

export class BrowserResearchRuntime {
  private readonly sessions = new Map<string, Session>();
  private readonly lifetime = new AbortController();
  private readonly starts = new Map<
    Promise<BrowserObservationResult>,
    { projectDir: string; controller: AbortController }
  >();
  private closeAllPromise?: Promise<void>;
  readonly snapshots: BrowserSnapshotStore;
  constructor(private readonly options: BrowserRuntimeOptions) {
    this.snapshots = new BrowserSnapshotStore(options);
  }

  start(
    owner: BrowserOwner,
    input: { url: string; backend?: BrowserBackend },
    parentSignal: AbortSignal,
    startSignal?: AbortSignal,
  ): Promise<BrowserObservationResult> {
    if (this.lifetime.signal.aborted) return Promise.reject(new Error('browser-runtime-closed'));
    // Track synchronously, BEFORE mkdir or any launcher await can hide a start
    // from the host (which does not have its sessionId yet).
    const projectController = new AbortController();
    const pending = this.startSession(
      owner,
      input,
      AbortSignal.any([parentSignal, this.lifetime.signal, projectController.signal]),
      startSignal,
    );
    activeBrowserRuntimes.add(this);
    this.starts.set(pending, {
      projectDir: normalizeProjectDir(owner.projectDir),
      controller: projectController,
    });
    void pending.then(
      () => {
        this.starts.delete(pending);
        this.pruneFromActiveRuntimes();
      },
      () => {
        this.starts.delete(pending);
        this.pruneFromActiveRuntimes();
      },
    );
    return pending;
  }

  private async startSession(
    owner: BrowserOwner,
    input: { url: string; backend?: BrowserBackend },
    parentSignal: AbortSignal,
    startSignal?: AbortSignal,
  ): Promise<BrowserObservationResult> {
    parentSignal.throwIfAborted();
    startSignal?.throwIfAborted();
    assertSafePath(owner.projectDir);
    if (!owner.projectId || !owner.parentId) throw new Error('browser-owner-required');
    const backend = input.backend ?? 'chrome';
    const id = randomUUID();
    const directory = path.join(owner.projectDir, '.orison', 'browser-research', id);
    const defaultProfileDir = path.join(directory, 'profile');
    const candidateExe =
      backend === 'cloak'
        ? this.options.cloakQualification?.executablePath
        : (this.options.executablePath ??
          (!this.options.launch ? resolveResearchBrowserExecutable(backend) : undefined));
    const profileDir = candidateExe
      ? resolveLinuxBrowserProfileDir({
          executablePath: candidateExe,
          defaultProfileDir,
          sessionId: id,
        }).profileDir
      : defaultProfileDir;
    assertWithinProject(owner.projectDir, directory);
    assertOwnedBrowserProfileDir(owner.projectDir, profileDir, assertWithinProject);
    await mkdir(directory, { recursive: true });
    await mkdir(profileDir, { recursive: true });
    const session: Session = {
      owner: { ...owner, projectDir: path.resolve(owner.projectDir) },
      id,
      backend,
      state: 'running',
      controller: new AbortController(),
      pages: new Map(),
      frames: new Map(),
      activePageId: '',
      activeFrameId: '',
      directory,
      profileDir,
      issues: [],
      busy: true,
      humanControlled: false,
    };
    this.sessions.set(id, session);
    activeBrowserRuntimes.add(this);
    const abort = () => {
      void this.stop(owner, id).catch(() => undefined);
    };
    parentSignal.addEventListener('abort', abort, { once: true });
    startSignal?.addEventListener('abort', abort, { once: true });
    session.releaseParent = () => parentSignal.removeEventListener('abort', abort);
    if (parentSignal.aborted || startSignal?.aborted) abort();
    try {
      session.controller.signal.throwIfAborted();
      await writeFile(
        path.join(directory, 'session.json'),
        JSON.stringify({
          schemaVersion: 1,
          owner: session.owner,
          sessionId: id,
          backend,
          createdAt: new Date().toISOString(),
        }),
        { flag: 'wx' },
      );
      session.controller.signal.throwIfAborted();
      const viewport = this.options.viewport ?? { width: 1280, height: 800 };
      session.launch = (this.options.launch ?? launchOwnedChromium)({
        backend,
        profileDir,
        signal: session.controller.signal,
        ...viewport,
        executablePath: this.options.executablePath,
        cloakQualification: this.options.cloakQualification,
      }).then((driver) => {
        session.driver = driver;
        return driver;
      });
      const driver = await session.launch;
      session.controller.signal.throwIfAborted();
      driver.browser.on('disconnected', () => {
        if (
          !session.controller.signal.aborted &&
          ['running', 'waiting_user'].includes(session.state)
        ) {
          session.state = 'paused';
          session.controller.abort(new Error('browser-process-lost'));
          void this.shutdown(session).catch(() => undefined);
        }
      });
      session.network = await installBrowserNetwork(driver.context, {
        signal: session.controller.signal,
        issues: session.issues,
        allowlist: this.options.allowlist,
        // Only the trusted UI can open this grant. Model actions stay paused
        // throughout takeover; the same guarded transport still checks every URL.
        authorizeRequest: (request) =>
          session.humanControlled
            ? Promise.resolve(true)
            : (this.options.authorizeRequest?.(request) ?? Promise.resolve(false)),
        requestTimeoutMs: this.options.requestTimeoutMs,
        maxResponseBytes: this.options.maxResponseBytes,
      });
      await driver.context.addInitScript(installPageRestrictions);
      driver.context.on('page', (page) => {
        void session.network!.attachPage(page).catch((error) => {
          session.state = 'waiting_user';
          session.handoffReason = `Browser page network interception unavailable: ${String(error)}`;
        });
        page.on('download', (download) => {
          void download.cancel();
        });
        page.on('dialog', (dialog) => {
          void dialog.dismiss();
        });
        page.on('filechooser', (chooser) => {
          void chooser.setFiles([]);
        });
      });
      await this.createPage(session);
      const startedAt = new Date().toISOString();
      await this.perform(session, { kind: 'navigate', url: input.url });
      return await this.capture(session, {
        action: { kind: 'navigate', url: input.url },
        startedAt,
        completedAt: new Date().toISOString(),
      });
    } catch (error) {
      if (session.state !== 'closed')
        session.state = session.controller.signal.aborted ? 'paused' : 'failed';
      const failure = session.issues.length
        ? new Error(
            `${error instanceof Error ? error.message : String(error)}; browser network issues: ${JSON.stringify(session.issues)}`,
            { cause: error },
          )
        : error;
      session.controller.abort(failure);
      try {
        await this.shutdown(session);
      } catch (cleanupError) {
        throw new AggregateError(
          [failure, cleanupError],
          'Browser startup failed and cleanup also failed',
        );
      }
      throw failure;
    } finally {
      startSignal?.removeEventListener('abort', abort);
      session.busy = false;
    }
  }

  list(owner: BrowserOwner): BrowserSessionView[] {
    return [...this.sessions.values()]
      .filter((session) => sameOwner(session.owner, owner))
      .map((session) => this.view(session));
  }

  async act(
    owner: BrowserOwner,
    sessionId: string,
    rawAction: BrowserAction,
    signal: AbortSignal,
  ): Promise<BrowserObservationResult> {
    const action = browserActionSchema.parse(rawAction);
    const session = this.get(owner, sessionId);
    return this.operation(session, signal, async () => {
      this.assertRunning(session);
      // Check for a dynamically appeared password/challenge before the next automatic action.
      const gate = await collectObservation(this.page(session), this.frame(session), randomUUID());
      await disposeBinding(gate.binding);
      if (gate.handoffReason) {
        session.state = 'waiting_user';
        session.handoffReason = gate.handoffReason;
        return this.capture(session);
      }
      const beforeObservationId = session.lastObservationId;
      const startedAt = new Date().toISOString();
      await this.perform(session, action);
      return this.capture(session, {
        action,
        beforeObservationId,
        startedAt,
        completedAt: new Date().toISOString(),
      });
    });
  }

  async observe(
    owner: BrowserOwner,
    sessionId: string,
    signal: AbortSignal,
    rawOptions: BrowserObserveOptions = {},
  ): Promise<BrowserObservationResult> {
    const options = browserObserveOptionsSchema.parse(rawOptions);
    const session = this.get(owner, sessionId);
    return this.operation(session, signal, () => {
      this.assertRunning(session);
      return this.capture(session, undefined, options);
    });
  }

  /** Expose only through a sender/gesture-qualified UI IPC. NEVER register as a model tool. */
  async takeover(
    owner: BrowserOwner,
    sessionId: string,
    assertTrustedUi: () => void,
  ): Promise<BrowserSessionView> {
    assertTrustedUi();
    const session = this.get(owner, sessionId);
    if (session.busy || !session.driver || !['running', 'waiting_user'].includes(session.state))
      throw new Error('browser-not-ready-for-takeover');
    session.busy = true;
    try {
      session.state = 'waiting_user';
      session.handoffReason ??= 'User requested control';
      await disposeBinding(session.binding);
      session.binding = undefined;
      assertTrustedUi();
      session.controller.signal.throwIfAborted();
      session.humanControlled = true;
      try {
        await session.driver.show(this.page(session));
      } catch (error) {
        session.humanControlled = false;
        throw error;
      }
      return this.view(session);
    } finally {
      session.busy = false;
    }
  }

  /** Returns the SAME page/process to the background, then observes the actual current URL/state. */
  async resume(
    owner: BrowserOwner,
    sessionId: string,
    assertTrustedUi: () => void,
    signal: AbortSignal,
  ): Promise<BrowserObservationResult> {
    assertTrustedUi();
    const session = this.get(owner, sessionId);
    if (!session.humanControlled || !session.driver || session.state !== 'waiting_user')
      throw new Error('browser-has-no-live-user-takeover');
    return this.operation(session, signal, async () => {
      assertTrustedUi();
      // A user can create/switch tabs during takeover. Adopt only pages in this
      // owned context, and observe the focused page before moving windows away.
      const ownedPages = session.driver!.context.pages().filter((page) => !page.isClosed());
      for (const page of ownedPages) {
        await session.network!.attachPage(page);
        let entry = [...session.pages.entries()].find(([, current]) => current === page);
        if (!entry) {
          const id = randomUUID();
          session.pages.set(id, page);
          entry = [id, page];
        }
        if (await page.evaluate(() => document.hasFocus()).catch(() => false))
          session.activePageId = entry[0];
      }
      for (const page of session.pages.values())
        if (!page.isClosed()) {
          session.controller.signal.throwIfAborted();
          await session.driver!.hide(page);
        }
      session.controller.signal.throwIfAborted();
      session.humanControlled = false;
      session.state = 'running';
      session.handoffReason = undefined;
      // Human may navigate or close a tab; choose only a still-live page, never create a replacement.
      if (this.pageOrUndefined(session)?.isClosed()) {
        const remaining = [...session.pages.entries()].find(([, page]) => !page.isClosed());
        if (!remaining)
          throw new Error('browser-page-memory-lost: start a new session and observe again');
        session.activePageId = remaining[0];
      }
      this.selectMainFrame(session);
      return this.capture(session);
    });
  }

  async stop(owner: BrowserOwner, sessionId: string): Promise<BrowserSessionView> {
    const session = this.get(owner, sessionId);
    if (!['closed', 'failed', 'paused'].includes(session.state)) session.state = 'paused';
    session.controller.abort(new Error('browser-stopped-page-memory-lost'));
    await this.shutdown(session);
    return this.view(session);
  }
  async close(owner: BrowserOwner, sessionId: string): Promise<BrowserSessionView> {
    const session = this.get(owner, sessionId);
    session.state = 'closed';
    session.controller.abort(new Error('browser-closed'));
    await this.shutdown(session);
    return this.view(session);
  }

  /** Abort and await shutdown of every session (and in-flight start) belonging to `projectDir`. */
  async closeProjectSessions(projectDir: string): Promise<void> {
    const target = normalizeProjectDir(projectDir);
    const matchingStarts: Promise<BrowserObservationResult>[] = [];
    for (const [pending, entry] of this.starts) {
      if (entry.projectDir === target) {
        entry.controller.abort(new Error('browser-project-closed'));
        matchingStarts.push(pending);
      }
    }
    const matching = [...this.sessions.values()].filter(
      (session) => normalizeProjectDir(session.owner.projectDir) === target,
    );
    for (const session of matching) {
      session.state = 'closed';
      session.controller.abort(new Error('browser-project-closed'));
    }
    const firstWave = Promise.allSettled(matching.map((session) => this.shutdown(session)));
    if (matchingStarts.length > 0) {
      await Promise.allSettled(matchingStarts);
    }
    await firstWave;
    const secondWave = [...this.sessions.values()].filter(
      (session) => normalizeProjectDir(session.owner.projectDir) === target,
    );
    if (secondWave.length > 0) {
      await Promise.allSettled(
        secondWave.map((session) => {
          session.state = 'closed';
          session.controller.abort(new Error('browser-project-closed'));
          return this.shutdown(session);
        }),
      );
    }
    this.pruneFromActiveRuntimes();
  }

  /** Host quit barrier. Terminal/idempotent; rejects actual shutdown failures,
   * including a driver that arrives after cancellation of an initial start. */
  closeAll(): Promise<void> {
    if (this.closeAllPromise) return this.closeAllPromise;
    // Seal admission immediately. Closing known sessions also starts termination
    // promptly while a different startup may still be waiting for its launcher.
    for (const session of this.sessions.values()) {
      session.state = 'closed';
      session.controller.abort(new Error('browser-runtime-closed'));
    }
    this.lifetime.abort(new Error('browser-runtime-closed'));
    this.closeAllPromise = (async () => {
      const firstWave = Promise.allSettled(
        [...this.sessions.values()].map((session) => this.shutdown(session)),
      );
      await Promise.allSettled([...this.starts.keys()]);
      await firstWave;
      // A start suspended in mkdir can have registered its session after sealing.
      const sessions = [...this.sessions.values()];
      const results = await Promise.allSettled(
        sessions.map((session) => {
          session.state = 'closed';
          session.controller.abort(new Error('browser-runtime-closed'));
          return this.shutdown(session);
        }),
      );
      this.pruneFromActiveRuntimes();
      const failures = results.flatMap((result, index) =>
        result.status === 'rejected'
          ? [new Error(`Browser shutdown failed: ${sessions[index].id}`, { cause: result.reason })]
          : [],
      );
      if (failures.length) throw new AggregateError(failures, 'Browser runtime shutdown failed');
    })();
    return this.closeAllPromise;
  }

  /** Read-only cold summary. Does not claim DOM/JS memory was recovered or replay any actions. */
  async recover(owner: BrowserOwner, sessionId: string): Promise<BrowserSessionView> {
    if (!/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error('browser-session-id-invalid');
    assertSafePath(owner.projectDir);
    const file = path.join(
      owner.projectDir,
      '.orison',
      'browser-research',
      sessionId,
      'session.json',
    );
    assertWithinProject(owner.projectDir, file);
    const prior = JSON.parse(await readFile(file, 'utf8')) as {
      owner: BrowserOwner;
      backend: BrowserBackend;
      sessionId: string;
    };
    if (!sameOwner(prior.owner, owner) || prior.sessionId !== sessionId)
      throw new Error('browser-session-owner-mismatch');
    return {
      sessionId,
      backend: prior.backend,
      state: 'paused',
      activePageId: '',
      activeFrameId: '',
      pages: [],
      memoryState: 'lost',
      limitations: [
        ...LIMITATIONS,
        'Cold start cannot restore page memory. Historical snapshots remain available; start and observe a new session explicitly',
      ],
    };
  }

  private async perform(session: Session, action: BrowserAction): Promise<void> {
    session.controller.signal.throwIfAborted();
    const page = this.page(session);
    switch (action.kind) {
      case 'request_handoff':
        session.state = 'waiting_user';
        session.handoffReason = action.reason;
        return;
      case 'navigate':
        await this.assertHttp(action.url);
        session.controller.signal.throwIfAborted();
        await page.goto(action.url, { waitUntil: 'commit' });
        this.selectMainFrame(session);
        return;
      case 'back':
        await page.goBack({ waitUntil: 'commit' });
        await page.waitForFunction(() => document.readyState !== 'loading');
        this.selectMainFrame(session);
        return;
      case 'forward':
        await page.goForward({ waitUntil: 'commit' });
        await page.waitForFunction(() => document.readyState !== 'loading');
        this.selectMainFrame(session);
        return;
      case 'new_page':
        await this.assertHttp(action.url);
        session.controller.signal.throwIfAborted();
        await this.createPage(session);
        session.controller.signal.throwIfAborted();
        await this.page(session).goto(action.url, { waitUntil: 'commit' });
        return;
      case 'select_page': {
        const selected = session.pages.get(action.pageId);
        if (!selected || selected.isClosed()) throw new Error('browser-page-unavailable');
        session.activePageId = action.pageId;
        this.selectMainFrame(session);
        return;
      }
      case 'close_page': {
        const selected = session.pages.get(action.pageId);
        if (!selected || selected.isClosed()) throw new Error('browser-page-unavailable');
        const remaining = [...session.pages.entries()].find(
          ([id, candidate]) => id !== action.pageId && !candidate.isClosed(),
        );
        if (!remaining) throw new Error('Close the browser session to close its last page');
        await selected.close();
        session.pages.delete(action.pageId);
        if (session.activePageId === action.pageId) {
          session.activePageId = remaining[0];
          this.selectMainFrame(session);
        }
        return;
      }
      case 'select_frame': {
        this.refreshFrames(session);
        const frame = session.frames.get(action.frameId);
        if (!frame || frame.isDetached() || frame.page() !== page)
          throw new Error('browser-frame-unavailable');
        session.activeFrameId = action.frameId;
        return;
      }
      case 'wait':
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            clearTimeout(timer);
            reject(session.controller.signal.reason);
          };
          const timer = setTimeout(() => {
            session.controller.signal.removeEventListener('abort', abort);
            resolve();
          }, action.ms);
          session.controller.signal.addEventListener('abort', abort, { once: true });
        });
        return;
      default: {
        const target =
          'target' in action && action.target
            ? await resolveTarget(session.binding, action.target)
            : undefined;
        const pointHandle =
          target && !target.handle && ['click', 'double_click', 'type', 'key'].includes(action.kind)
            ? await page.evaluateHandle(({ x, y }) => document.elementFromPoint(x, y), target.point)
            : undefined;
        const interaction = target?.handle ?? pointHandle?.asElement();
        try {
          if (interaction) {
            const effect = await interaction.evaluate((element) => {
              if (element.tagName === 'IFRAME')
                throw new Error('browser-point-iframe-unqualified: use a visible frame reference');
              const control =
                element instanceof HTMLInputElement || element instanceof HTMLButtonElement
                  ? element
                  : undefined;
              const form = !!(control?.form || element.closest('form'));
              return {
                form,
                submit:
                  form && !!control && (control.type === 'submit' || control.type === 'image'),
                password: element instanceof HTMLInputElement && element.type === 'password',
                editable:
                  (element instanceof HTMLTextAreaElement &&
                    !element.readOnly &&
                    !element.disabled) ||
                  (element instanceof HTMLInputElement &&
                    !element.readOnly &&
                    !element.disabled &&
                    ['text', 'search', 'url', 'tel', 'email', 'password', 'number'].includes(
                      element.type,
                    )) ||
                  (element instanceof HTMLElement && element.isContentEditable),
              };
            });
            if (action.kind === 'type' && !effect.editable)
              throw new Error('browser-type-target-not-editable');
            const restricted =
              effect.password ||
              ((action.kind === 'click' || action.kind === 'double_click') && effect.submit) ||
              (action.kind === 'key' &&
                ((action.key === 'Enter' && effect.form) ||
                  (action.key === 'Space' && effect.submit)));
            if (restricted && !(await this.options.authorizeAction?.(session.owner, action)))
              throw new Error(
                'Form submission requires a trusted host authorization; request user handoff',
              );
          } else if (action.kind === 'type' || action.kind === 'key')
            throw new Error('browser-interaction-target-unavailable');
          // Target resolution/effect authorization can await. A stop during that
          // work must not dispatch a late input after the caller was cancelled.
          session.controller.signal.throwIfAborted();
          if (action.kind === 'scroll') {
            if (target) await page.mouse.move(target.point.x, target.point.y);
            else await page.mouse.move(10, 10);
            session.controller.signal.throwIfAborted();
            await page.mouse.wheel(action.deltaX, action.deltaY);
            // Wait for the actual wheel-driven scroll frame; do not disable site animation.
            await page.evaluate(
              () =>
                new Promise<void>((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
                ),
            );
          } else if (action.kind === 'hover')
            await page.mouse.move(target!.point.x, target!.point.y);
          else if (action.kind === 'click' || action.kind === 'double_click') {
            // A hover can reflow a visible reference between mouse movement and
            // button-down. PW actionability follows that SAME bound element.
            if (target!.handle) {
              if (action.kind === 'double_click') await target!.handle.dblclick();
              else await target!.handle.click();
            } else
              await page.mouse.click(target!.point.x, target!.point.y, {
                clickCount: action.kind === 'double_click' ? 2 : 1,
              });
          } else if (action.kind === 'type') {
            await interaction!.focus();
            session.controller.signal.throwIfAborted();
            await page.keyboard.insertText(action.text);
          } else if (action.kind === 'key') {
            await interaction!.focus();
            session.controller.signal.throwIfAborted();
            await page.keyboard.press(action.key);
          }
        } finally {
          await pointHandle?.dispose();
        }
      }
    }
  }

  private async capture(
    session: Session,
    actionBefore?: NonNullable<BrowserObservationResult['snapshot']['actionBefore']>,
    options: BrowserObserveOptions = {},
  ): Promise<BrowserObservationResult> {
    session.controller.signal.throwIfAborted();
    await disposeBinding(session.binding);
    session.binding = undefined;
    this.refreshFrames(session);
    const page = this.page(session),
      frame = this.frame(session),
      observationId = randomUUID();
    try {
      await this.assertHttp(frame.url());
    } catch (error) {
      session.state = 'waiting_user';
      session.handoffReason = 'Current browser page is outside qualified public HTTP(S) research';
      throw error;
    }
    // Let input-driven layout reach the compositor without freezing animations
    // or rewriting styles. CDP capture otherwise can return the previous surface.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const observed = await collectObservation(page, frame, observationId);
    const loading = await page.evaluate(() => document.readyState === 'loading');
    try {
      const clip = options.clip;
      if (
        clip &&
        (clip.x + clip.width > observed.viewport.width ||
          clip.y + clip.height > observed.viewport.height)
      )
        throw new Error('browser-clip-outside-viewport');
      observed.binding.clip = clip;
      // Explicit viewport capture, never one unreadably scaled long-page image.
      // Preserve returned PNG bytes. Chrome can round the CSS-scaled image by a
      // pixel on Windows; bind actual image dimensions for point-to-CSS mapping.
      const png = await session.driver!.capture(page, clip);
      session.controller.signal.throwIfAborted();
      const stampAfterScreenshot = await pageStamp(page, frame);
      const stable = stampAfterScreenshot === observed.binding.stamp;
      if (observed.handoffReason) {
        session.state = 'waiting_user';
        session.handoffReason = observed.handoffReason;
      }
      const snapshot = await this.snapshots.save(
        session.owner,
        {
          kind: 'web-snapshot',
          schemaVersion: 1,
          projectId: session.owner.projectId,
          parentId: session.owner.parentId,
          sessionId: session.id,
          observationId,
          pageId: session.activePageId,
          frameId: session.activeFrameId,
          url: frame.url(),
          pageUrl: page.url(),
          capturedAt: new Date().toISOString(),
          viewport: observed.viewport,
          scroll: observed.scroll,
          ...(actionBefore ? { actionBefore } : {}),
          elements: stable ? observed.elements : [],
          frames: [...session.frames.entries()].map(([frameId, current]) => ({
            frameId,
            url: current.url(),
            name: current.name(),
          })),
          limitations: [
            ...LIMITATIONS,
            ...(observed.structure.renderedTextTruncated
              ? [
                  'Rendered text is capped at 200000 characters; screenshot coverage remains viewport-only',
                ]
              : []),
            ...(loading
              ? [
                  'The document is still loading. This is a partial live observation; wait and observe again',
                ]
              : []),
            ...(!stable
              ? ['Page changed during capture; observe again before target actions']
              : []),
          ],
          networkIssues: session.issues.slice(),
        },
        png,
        observed.text,
        observed.structure,
        session.controller.signal,
        clip,
      );
      observed.binding.screenshot = {
        width: snapshot.screenshots[0].width,
        height: snapshot.screenshots[0].height,
        cssWidth: clip?.width ?? observed.viewport.width,
        cssHeight: clip?.height ?? observed.viewport.height,
      };
      if (stable) session.binding = observed.binding;
      else await disposeBinding(observed.binding);
      session.lastObservationId = observationId;
      return {
        session: this.view(session),
        snapshot,
        assistance: {
          renderedText: observed.text.slice(0, 8000),
          textScope: 'rendered-document-may-include-offscreen',
          truncated: observed.structure.renderedTextTruncated || observed.text.length > 8000,
          hiddenStructureHints: observed.structure.hiddenStructureHints,
        },
      };
    } catch (error) {
      await disposeBinding(observed.binding);
      throw error;
    }
  }

  private async operation<T>(
    session: Session,
    signal: AbortSignal,
    work: () => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    if (session.busy) throw new Error('browser-session-busy');
    session.busy = true;
    const abort = () => {
      void this.stop(session.owner, session.id).catch(() => undefined);
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await raceAbort(session.controller.signal, work);
    } finally {
      signal.removeEventListener('abort', abort);
      session.busy = false;
    }
  }
  private async createPage(session: Session): Promise<Page> {
    const page = await session.driver!.createPage();
    await session.network!.attachPage(page);
    session.controller.signal.throwIfAborted();
    await page.evaluate(installPageRestrictions);
    const id = randomUUID();
    session.pages.set(id, page);
    session.activePageId = id;
    this.selectMainFrame(session);
    return page;
  }
  private refreshFrames(session: Session): void {
    const live = this.page(session).frames();
    for (const [id, frame] of session.frames) if (!live.includes(frame)) session.frames.delete(id);
    for (const frame of live)
      if (![...session.frames.values()].includes(frame)) session.frames.set(randomUUID(), frame);
    if (!session.frames.has(session.activeFrameId)) this.selectMainFrame(session);
  }
  private selectMainFrame(session: Session): void {
    const main = this.page(session).mainFrame();
    const prior = [...session.frames.entries()].find(([, frame]) => frame === main);
    const id = prior?.[0] ?? randomUUID();
    session.frames.set(id, main);
    session.activeFrameId = id;
  }
  private pageOrUndefined(session: Session): Page | undefined {
    return session.pages.get(session.activePageId);
  }
  private page(session: Session): Page {
    const page = this.pageOrUndefined(session);
    if (!page || page.isClosed())
      throw new Error('browser-page-memory-lost: start a new session and observe again');
    return page;
  }
  private frame(session: Session): Frame {
    const frame = session.frames.get(session.activeFrameId);
    if (!frame || frame.isDetached()) throw new Error('browser-frame-stale: observe again');
    return frame;
  }
  private assertRunning(session: Session): void {
    if (session.state !== 'running' || session.humanControlled || !session.driver)
      throw new Error(
        `browser-${session.state}: user must explicitly return a live session; lost memory requires a new start`,
      );
    const url = this.page(session).url();
    if (!/^https?:\/\//i.test(url)) throw new Error('browser-current-page-outside-qualified-http');
  }
  private async assertHttp(url: string): Promise<void> {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
      throw new Error('browser-public-http-url-required');
    // Real DNS/SSRF check occurs on every request in the netFetch bridge, not only here.
  }
  private get(owner: BrowserOwner, id: string): Session {
    const session = this.sessions.get(id);
    if (!session || !sameOwner(session.owner, owner))
      throw new Error('browser-session-unavailable-for-owner');
    return session;
  }
  private view(session: Session): BrowserSessionView {
    return {
      sessionId: session.id,
      backend: session.backend,
      state: session.state,
      activePageId: session.activePageId,
      activeFrameId: session.activeFrameId,
      pages: [...session.pages.entries()]
        .filter(([, page]) => !page.isClosed())
        .map(([pageId, page]) => ({ pageId, url: page.url() })),
      memoryState: session.driver ? 'live' : 'lost',
      ...(session.handoffReason ? { handoffReason: session.handoffReason } : {}),
      limitations: LIMITATIONS.slice(),
    };
  }
  private pruneFromActiveRuntimes(): void {
    if (this.starts.size > 0) return;
    for (const session of this.sessions.values()) {
      if (!session.shutdownDone) return;
    }
    activeBrowserRuntimes.delete(this);
  }
  private shutdown(session: Session): Promise<void> {
    return (session.shutdown ??= (async () => {
      try {
        session.releaseParent?.();
        await disposeBinding(session.binding);
        session.binding = undefined;
        // A cancelled launch may still hand back an owned process. Joining it is
        // essential: deleting profile early and reusing a resolved shutdown leaks it.
        if (session.launch) {
          try {
            await session.launch;
          } catch (error) {
            if (error instanceof BrowserTerminationError) throw error;
          }
        }
        if (session.driver) {
          await session.driver.close();
          session.driver = undefined;
        }
        assertOwnedBrowserProfileDir(
          session.owner.projectDir,
          session.profileDir,
          assertWithinProject,
        );
        await rm(session.profileDir, { recursive: true, force: true, maxRetries: 0 });
        await writeFile(
          path.join(session.directory, 'closed.json'),
          JSON.stringify({
            state: session.state,
            memoryState: 'lost',
            closedAt: new Date().toISOString(),
          }),
          { flag: 'wx' },
        );
      } finally {
        session.shutdownDone = true;
        this.pruneFromActiveRuntimes();
      }
    })());
  }
}
function normalizeProjectDir(value: string): string {
  return foldPathForDenyOrKey(path.resolve(value));
}
function sameOwner(a: BrowserOwner, b: BrowserOwner): boolean {
  return (
    a.projectId === b.projectId &&
    a.parentId === b.parentId &&
    normalizeProjectDir(a.projectDir) === normalizeProjectDir(b.projectDir)
  );
}
