import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchSourceUpdateView } from '@closure/shared-contracts';

const mocks = vi.hoisted(() => ({
  home: '',
  detachedView: undefined as WorkbenchSourceUpdateView | undefined,
  reconcilePort: vi.fn(),
  openHost: vi.fn(),
}));

vi.mock('node:os', async (orig) => {
  const actual = await orig<typeof import('node:os')>();
  const homedir = () => mocks.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => mocks.home || process.env.APPDATA || tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../main/runtime/piDurable/sourceUpdateRead', async (orig) => {
  const actual = await orig<typeof import('../../main/runtime/piDurable/sourceUpdateRead')>();
  return {
    ...actual,
    readNativeSourceUpdateDetached: () => {
      if (!mocks.detachedView) throw new Error('missing-mock-view');
      return mocks.detachedView;
    },
  };
});

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import * as dialogueHostMod from '../../main/runtime/piDurable/dialogueHost';
import {
  closeAllDialogueHosts,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';

function makeView(
  projectPath: string,
  state: WorkbenchSourceUpdateView['state'],
): WorkbenchSourceUpdateView {
  return {
    operation: {
      projectPath,
      sessionId: 'source-update:abc',
      originalRequestId: 'source-update:abc:original',
    },
    conversationId: '1',
    submissionId: '1',
    inputEntryId: '1',
    packetHash: 'a'.repeat(64),
    packet: {
      version: 1,
      purpose: 'source-update',
      actionId: 'act-1',
      projectPath,
      work: { namespace: 'project', workId: 'w-1', registryId: '00001' },
      stages: ['world'],
      recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: 'c'.repeat(64) },
      unavailableStages: [],
      selections: [],
      steps: [],
      models: [],
      sourceBasisSha256: 'b'.repeat(64),
      budget: null,
      capturedAtMs: 1,
    },
    state,
    facts: [],
  };
}

describe('BUG-P0-07 P0: dialogueHostRegistry.reconcileNativeSourceUpdate delegation', () => {
  let root: string;

  afterEach(async () => {
    await closeAllDialogueHosts();
    vi.restoreAllMocks();
    if (root) {
      revokePath(root);
      rmSync(root, { recursive: true, force: true });
    }
    mocks.detachedView = undefined;
    mocks.reconcilePort.mockReset();
    mocks.openHost.mockReset();
  });

  it('keeps terminal/prepared views detached without opening a host, and delegates recovery views to host.ports.reconcileNativeSourceUpdate', async () => {
    root = mkdtempSync(path.join(tmpdir(), 'closure-su-reg-'));
    mocks.home = path.join(root, 'home');
    const projectPath = path.join(root, 'book');
    mkdirSync(projectPath, { recursive: true });
    writeFileSync(path.join(projectPath, 'project.yaml'), 'meta:\n  id: w-1\n');
    allowPath(projectPath);

    const stoppedView = makeView(projectPath, 'stopped');
    const openSpy = vi
      .spyOn(dialogueHostMod, 'openClosureDialogueHost')
      .mockImplementation(async () => {
        mocks.openHost();
        return {
          close: async () => undefined,
          ports: {
            reconcileNativeSourceUpdate: mocks.reconcilePort,
          },
        } as never;
      });

    // 1. Terminal & prepared views stay strictly detached (zero host opened)
    for (const terminalState of ['prepared', 'completed', 'stopped', 'blocked'] as const) {
      const view = makeView(projectPath, terminalState);
      mocks.detachedView = view;
      const res = await nativeDialoguePorts.reconcileNativeSourceUpdate!({
        operation: view.operation,
        expectedPacketHash: view.packetHash,
      });
      expect(res).toEqual(view);
      expect(openSpy).not.toHaveBeenCalled();
      expect(mocks.reconcilePort).not.toHaveBeenCalled();
    }

    // 2. Packet hash conflict refuses before opening host
    const recoveryView = makeView(projectPath, 'recovery');
    mocks.detachedView = recoveryView;
    await expect(
      nativeDialoguePorts.reconcileNativeSourceUpdate!({
        operation: recoveryView.operation,
        expectedPacketHash: '0'.repeat(64),
      }),
    ).rejects.toThrow('native-source-update-packet-conflict');
    expect(openSpy).not.toHaveBeenCalled();

    // 3. Active/drifted recovery view opens host and delegates to host.ports.reconcileNativeSourceUpdate
    mocks.reconcilePort.mockResolvedValueOnce(stoppedView);
    const delegated = await nativeDialoguePorts.reconcileNativeSourceUpdate!({
      operation: recoveryView.operation,
      expectedPacketHash: recoveryView.packetHash,
    });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(mocks.reconcilePort).toHaveBeenCalledTimes(1);
    expect(delegated.state).toBe('stopped');
  });
});
