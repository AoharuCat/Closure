import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createGlobalMaterialRunBudget } from '@closure/pi-runtime-host/model/globalMaterialRunBudget';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS,
  EMBEDDING_SETTINGS_CHANNELS,
} from '@closure/shared-contracts/server';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { registerEmbeddingSettingsIpc } from '../main/ipc/embeddingSettingsIpc';
import type {
  EmbeddingGlobalIndexCapture,
  EmbeddingSettings,
} from '../main/model/embeddingSettings';

const ports = vi.hoisted(() => ({ handle: vi.fn(), removeHandler: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: ports }));

const document = 'file:///Closure/renderer/index.html';
const mainFrame = { url: document + '#settings' };
const sender = { mainFrame, isDestroyed: () => false, getURL: () => mainFrame.url, send: vi.fn() };
const window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
const unsubscribe = vi.fn();
const service = {
  read: vi.fn(),
  command: vi.fn(),
  subscribe: vi.fn<(listener: (status: unknown) => void) => () => void>(() => unsubscribe),
};
function handler(channel: string): (...args: unknown[]) => unknown {
  return ports.handle.mock.calls.filter((row) => row[0] === channel).at(-1)![1] as (
    ...args: unknown[]
  ) => unknown;
}
beforeEach(() => {
  vi.clearAllMocks();
  mainFrame.url = document + '#settings';
  sender.mainFrame = mainFrame;
  registerEmbeddingSettingsIpc(service as unknown as EmbeddingSettings, () => window, document);
});
it('admits only the main window top frame before reading or invoking commands', () => {
  for (const invalid of [
    { ...event, sender: {} },
    { ...event, senderFrame: {} },
  ]) {
    expect(() => handler(EMBEDDING_SETTINGS_CHANNELS.read)(invalid)).toThrow('untrusted-sender');
    expect(() => handler(EMBEDDING_SETTINGS_CHANNELS.command)(invalid, {})).toThrow(
      'untrusted-sender',
    );
  }
  expect(service.read).not.toHaveBeenCalled();
  expect(service.command).not.toHaveBeenCalled();
  handler(EMBEDDING_SETTINGS_CHANNELS.read)(event);
  expect(service.read).toHaveBeenCalledTimes(1);
});
it('accepts only fixed action/catalog/revision DTOs, rejecting paths, URLs and unknown operations', () => {
  const command = handler(EMBEDDING_SETTINGS_CHANNELS.command);
  const input = { action: 'download', catalogId: 'catalog', selectionRevision: 'selection' };
  command(event, input);
  expect(service.command).toHaveBeenCalledExactlyOnceWith(input);
  for (const extra of [
    { path: 'C:/human/profile' },
    { url: 'https://arbitrary.example/model' },
    { action: 'execute' },
    { selectionRevision: '' },
  ]) {
    expect(() => command(event, { ...input, ...extra })).toThrow();
  }
  expect(service.command).toHaveBeenCalledTimes(1);
});
it('budget09 owns notification listener and all four embedding handler removals', () => {
  const dispose = registerEmbeddingSettingsIpc(
    service as unknown as EmbeddingSettings,
    () => window,
    document,
  );
  const listener = service.subscribe.mock.calls.at(-1)![0] as unknown as (status: unknown) => void;
  const status = Object.freeze({ fixture: 'files-only' });
  listener(status);
  expect(sender.send).toHaveBeenCalledExactlyOnceWith(EMBEDDING_SETTINGS_CHANNELS.changed, status);
  dispose();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(ports.removeHandler.mock.calls.map((row) => row[0])).toEqual([
    EMBEDDING_SETTINGS_CHANNELS.read,
    EMBEDDING_SETTINGS_CHANNELS.command,
    GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.read,
    GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.update,
  ]);
});
it('refuses a navigated main document and an invalid configured origin while allowing hash routing', () => {
  handler(EMBEDDING_SETTINGS_CHANNELS.read)(event);
  mainFrame.url = 'https://external.example/';
  expect(() => handler(EMBEDDING_SETTINGS_CHANNELS.command)(event, {})).toThrow('untrusted-sender');
  expect(service.command).not.toHaveBeenCalled();
  registerEmbeddingSettingsIpc(service as unknown as EmbeddingSettings, () => window, 'malformed');
  mainFrame.url = document;
  expect(() => handler(EMBEDDING_SETTINGS_CHANNELS.read)(event)).toThrow('untrusted-sender');
});

function nativeCapture(): EmbeddingGlobalIndexCapture {
  const binding = {
    version: 1 as const,
    scope: {
      kind: 'global-materials' as const,
      storeId: 'fixture-store',
      libraryId: 'fixture-library',
      libraryGeneration: 1,
      rootBindingRevision: 1,
    },
    canonicalRegistryStateRoot: 'C:/fixture/registry',
    canonicalMaterialsRoot: 'C:/fixture/materials',
    registryRootWitness: { device: '1', inode: '1', birthtimeNs: '1' },
    rootWitness: { device: '1', inode: '2', birthtimeNs: '1' },
    journalWitness: { device: '1', inode: '3', birthtimeNs: '1' },
  };
  return {
    capture: {
      kind: 'native-global-material-capture',
      binding,
      scope: binding.scope,
      assertCurrent: vi.fn(),
    },
    owner: {
      readDerivedIndexInventory: vi.fn(async () => {
        throw new Error('No native I/O in IPC fixture');
      }),
    },
    assertCurrent: vi.fn(),
  };
}
it('author capture03 checks the actual sender and DTO before capturing only the literal load event', () => {
  const capture = vi.fn(() => nativeCapture());
  registerEmbeddingSettingsIpc(
    service as unknown as EmbeddingSettings,
    () => window,
    document,
    capture,
  );
  const invoke = handler(EMBEDDING_SETTINGS_CHANNELS.command),
    input = { action: 'load', catalogId: 'catalog', selectionRevision: 'selection' };
  expect(() => invoke({ ...event, senderFrame: {} }, input)).toThrow('untrusted-sender');
  expect(() => invoke(event, { ...input, capture: { approved: true } })).toThrow();
  expect(capture).not.toHaveBeenCalled();
  expect(service.command).not.toHaveBeenCalled();
  invoke(event, input);
  expect(capture).toHaveBeenCalledExactlyOnceWith(event);
  expect(service.command).toHaveBeenCalledExactlyOnceWith(input, capture.mock.results[0]!.value);
});
it('author capture03 is not retained across loads or reused by reads, file operations or unload', () => {
  const first = nativeCapture(),
    second = nativeCapture(),
    capture = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  registerEmbeddingSettingsIpc(
    service as unknown as EmbeddingSettings,
    () => window,
    document,
    capture,
  );
  const invoke = handler(EMBEDDING_SETTINGS_CHANNELS.command),
    input = { action: 'load', catalogId: 'catalog', selectionRevision: 'selection' };
  invoke(event, input);
  invoke(event, input);
  expect(service.command.mock.calls[0]).toEqual([input, first]);
  expect(service.command.mock.calls[1]).toEqual([input, second]);
  handler(EMBEDDING_SETTINGS_CHANNELS.read)(event);
  for (const action of ['inspect', 'download', 'unload']) {
    const next = { ...input, action };
    invoke(event, next);
    expect(service.command.mock.calls.at(-1)).toEqual([next]);
  }
  expect(capture).toHaveBeenCalledTimes(2);
});
it('author capture03 preserves actual capture failure before Core or native inference is entered', () => {
  const failure = new Error('actual-main-owner-or-frame-changed');
  registerEmbeddingSettingsIpc(
    service as unknown as EmbeddingSettings,
    () => window,
    document,
    () => {
      throw failure;
    },
  );
  expect(() =>
    handler(EMBEDDING_SETTINGS_CHANNELS.command)(event, {
      action: 'load',
      catalogId: 'catalog',
      selectionRevision: 'selection',
    }),
  ).toThrow(failure);
  expect(service.command).not.toHaveBeenCalled();
});

const budgetRoots09: string[] = [];
afterAll(() => {
  for (const root of budgetRoots09) rmSync(root, { recursive: true, force: true });
});
function budgetPort09() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'global-budget-ipc09-'));
  budgetRoots09.push(root);
  const budget = createGlobalMaterialRunBudget(root, () => {}),
    capture = vi.fn(() => nativeCapture());
  registerEmbeddingSettingsIpc(
    service as unknown as EmbeddingSettings,
    () => window,
    document,
    capture,
    budget,
  );
  return {
    budget,
    capture,
    file: path.join(
      root,
      'settings',
      'global-material-rebuild',
      WORKSPACE_DIRECTORY_NAME,
      'run-budget-plans.json',
    ),
  };
}
it('budget09 sender-qualified settings read and unset update never initialize or capture a global action', () => {
  const { capture, file } = budgetPort09();
  expect(handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.read)(event)).toMatchObject({
    phase: 'unconfigured',
    ceilingTokens: null,
  });
  expect(
    handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.update)(event, {
      ceilingTokens: 123,
      expectedRevision: 'missing',
    }),
  ).toMatchObject({ ok: false, error: 'budget-not-initialized' });
  expect(existsSync(file)).toBe(false);
  expect(capture).not.toHaveBeenCalled();
  expect(service.command).not.toHaveBeenCalled();
});
it('budget09 unauthorized window or subframe cannot read or update the actual app-global policy', () => {
  const { budget, file } = budgetPort09(),
    read = vi.spyOn(budget, 'read'),
    update = vi.spyOn(budget, 'update');
  for (const invalid of [
    { ...event, senderFrame: {} },
    { ...event, sender: {} },
  ]) {
    expect(() => handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.read)(invalid)).toThrow(
      'untrusted-sender',
    );
    expect(() =>
      handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.update)(invalid, {
        ceilingTokens: 123,
        expectedRevision: 'missing',
      }),
    ).toThrow('untrusted-sender');
  }
  expect(read).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(existsSync(file)).toBe(false);
});
it('budget09 strict finite policy DTO refuses invalid caps and caller-chosen roots/plans/authority before write', () => {
  const { budget, file } = budgetPort09();
  budget.prepareForRebuild(() => {});
  const original = readFileSync(file, 'utf8'),
    revision = budget.read().revision,
    update = handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.update);
  for (const ceilingTokens of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => update(event, { ceilingTokens, expectedRevision: revision })).toThrow();
  }
  for (const extra of [
    { path: 'C:/forbidden' },
    { projectPath: 'C:/project' },
    { planId: 'foreign' },
    { capture: { approved: true } },
    { expectedRevision: '' },
  ]) {
    expect(() =>
      update(event, { ceilingTokens: 123, expectedRevision: revision, ...extra }),
    ).toThrow();
  }
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(service.command).not.toHaveBeenCalled();
});
it('budget09 actual settings update persists the selected plan and stale revision refuses without resetting it', () => {
  const { budget, capture, file } = budgetPort09();
  budget.prepareForRebuild(() => {});
  const before = budget.read(),
    update = handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.update);
  expect(
    update(event, { ceilingTokens: 7654321, expectedRevision: before.revision }),
  ).toMatchObject({ ok: true, status: { phase: 'configured', ceilingTokens: 7654321 } });
  const persisted = readFileSync(file, 'utf8');
  expect(update(event, { ceilingTokens: 99, expectedRevision: before.revision })).toMatchObject({
    ok: false,
    error: 'budget-changed',
  });
  expect(handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.read)(event)).toMatchObject({
    ceilingTokens: 7654321,
  });
  expect(readFileSync(file, 'utf8')).toBe(persisted);
  expect(capture).not.toHaveBeenCalled();
  expect(service.command).not.toHaveBeenCalled();
});
it('budget09 invalid existing policy is exposed and cannot be replaced through settings', () => {
  const { file } = budgetPort09();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{corrupt');
  const status = handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.read)(event);
  expect(status).toMatchObject({ phase: 'invalid', ceilingTokens: null });
  expect(
    handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.update)(event, {
      ceilingTokens: 123,
      expectedRevision: 'anything',
    }),
  ).toMatchObject({ ok: false, error: 'run-budget-plan-unresolvable' });
  expect(readFileSync(file, 'utf8')).toBe('{corrupt');
  expect(service.command).not.toHaveBeenCalled();
});
it('budget09 real sender guard is rejoined before persistence when the Main frame changes inside the update', () => {
  const { budget, file } = budgetPort09();
  budget.prepareForRebuild(() => {});
  const revision = budget.read().revision,
    original = readFileSync(file, 'utf8'),
    actualUpdate = budget.update;
  vi.spyOn(budget, 'update').mockImplementation((input, assertAuthorized) => {
    let entries = 0;
    return actualUpdate(input, () => {
      if (++entries > 1) sender.mainFrame = { url: document };
      assertAuthorized();
    });
  });
  expect(() =>
    handler(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.update)(event, {
      ceilingTokens: 123,
      expectedRevision: revision,
    }),
  ).toThrow('untrusted-sender');
  expect(readFileSync(file, 'utf8')).toBe(original);
});
