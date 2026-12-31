import {
  app,
  BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
  type WebFrameMain,
} from 'electron';
import {
  cliDiscoveryResultSchema,
  codexLoginOperationInputSchema,
  codexLoginStartInputSchema,
  codexLoginViewSchema,
} from '@closure/shared-contracts';
import {
  assertSavedCodexLoginConnection,
  attachCodexLoginConfigRef,
  inspectCodexConfigPublication,
  readSavedCodexLoginConnection,
  setCodexLoginConnectionChangeHandler,
} from '../config/codexConfigPublication';
import {
  closeDesktopCodexDedicatedLogin,
  getDesktopCodexDedicatedLogin,
  installDesktopCodexLoginConnections,
} from '../runtime/cliBridge/codexManagedAuthDesktop';
import { getLogger } from '@closure/shell-core/logger';
import { discoverCodexImageCatalog } from '../runtime/cliBridge/codex/imageDiscovery';
import { defineGuardedIpcDomain } from '../security/guardedIpc';

let registered = false;

export function registerCodexLoginIpc(): void {
  if (registered) return;
  registered = true;
  installDesktopCodexLoginConnections({
    capture: async (providerId, signal) => readSavedCodexLoginConnection(providerId, signal),
    assertCurrent: async (snapshot, signal) => assertSavedCodexLoginConnection(snapshot, signal),
    attach: async (snapshot, configRef, signal) =>
      attachCodexLoginConfigRef(snapshot, configRef, signal),
    inspectPublication: async (proof, signal) => inspectCodexConfigPublication(proof, signal),
  });
  setCodexLoginConnectionChangeHandler(async (publications, publish) => {
    if (!publications.length) {
      publish();
      return;
    }
    await getDesktopCodexDedicatedLogin().publishConnectionChanges(publications, publish);
  });

  type Owner = { owner: object; frame: WebFrameMain };
  const owners = new WeakMap<WebContents, Owner>();
  const watched = new WeakSet<WebContents>();
  function close(sender: WebContents) {
    const record = owners.get(sender);
    if (!record) return;
    owners.delete(sender);
    void getDesktopCodexDedicatedLogin()
      .closeOwner(record.owner)
      .catch(() => getLogger().warn('Codex sign-in owner cleanup failed'));
  }
  function ownerFor(event: IpcMainInvokeEvent): Owner {
    const sender = event.sender;
    const window = BrowserWindow.fromWebContents(sender);
    if (
      !window ||
      window.isDestroyed() ||
      sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== sender.mainFrame
    ) {
      throw new Error('codex-login-invalid-operation');
    }
    const existing = owners.get(sender);
    if (existing && existing.frame === event.senderFrame) return existing;
    if (existing) close(sender);
    const record = { owner: {}, frame: event.senderFrame };
    owners.set(sender, record);
    if (!watched.has(sender)) {
      watched.add(sender);
      sender.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) close(sender);
      });
      sender.on('render-process-gone', () => close(sender));
      sender.once('destroyed', () => close(sender));
    }
    return record;
  }
  const domain = defineGuardedIpcDomain({
    domain: 'auth-oauth',
    idempotent: false,
    assertSender: (event) => {
      ownerFor(event);
    },
  });
  domain.handle('codexImage:discover', async (_event, value: unknown) => {
    const { providerId } = codexLoginStartInputSchema.pick({ providerId: true }).parse(value);
    const signal = AbortSignal.timeout(60_000);
    const saved = readSavedCodexLoginConnection(providerId, signal);
    try {
      const result = await discoverCodexImageCatalog(saved, signal);
      assertSavedCodexLoginConnection(saved, signal);
      return cliDiscoveryResultSchema.parse(result);
    } catch {
      throw new Error('codex-image-discovery-failed');
    }
  });
  domain.handle('codexImageLogin:start', async (event, value: unknown) => {
    const input = codexLoginStartInputSchema.parse(value);
    const { owner } = ownerFor(event);
    const service = getDesktopCodexDedicatedLogin();
    try {
      const result = codexLoginViewSchema.parse(await service.start(input, owner));
      if (result.providerId !== input.providerId) throw new Error('codex-login-invalid-operation');
      return result;
    } catch {
      await service
        .closeOwner(owner)
        .catch(() => getLogger().warn('Codex sign-in owner cleanup failed'));
      throw new Error('codex-login-official-login-failed');
    }
  });
  for (const [channel, action] of [
    ['codexImageLogin:status', 'status'],
    ['codexImageLogin:cancel', 'cancel'],
  ] as const) {
    domain.handle(channel, async (event, value: unknown) => {
      const input = codexLoginOperationInputSchema.parse(value);
      const { owner } = ownerFor(event);
      try {
        const result = codexLoginViewSchema.parse(
          await getDesktopCodexDedicatedLogin()[action](input, owner),
        );
        if (result.providerId !== input.providerId || result.handle !== input.handle)
          throw new Error('codex-login-invalid-operation');
        return result;
      } catch {
        throw new Error('codex-login-invalid-operation');
      }
    });
  }
  let drained = false;
  let closing: Promise<void> | undefined;
  let waiting = false;
  app.on('will-quit', (event) => {
    if (drained) return;
    closing ??= closeDesktopCodexDedicatedLogin();
    if (!closing) return;
    event.preventDefault();
    if (waiting) return;
    waiting = true;
    void closing
      .catch(() => getLogger().warn('Codex sign-in shutdown cleanup failed'))
      .finally(() => {
        drained = true;
        app.quit();
      });
  });
}
