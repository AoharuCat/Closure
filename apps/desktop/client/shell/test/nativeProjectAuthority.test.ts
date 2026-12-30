import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { getWatchedDir, getWatchedAssoc } = vi.hoisted(() => ({
  getWatchedDir: vi.fn(),
  getWatchedAssoc: vi.fn(),
}));

vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: getWatchedDir,
  getSenderWatchedProjectAssociation: getWatchedAssoc,
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  authorizedNativeProject,
  captureAuthorizedNativeProject,
} from '../main/core/nativeProjectAuthority';

function makeMainFrameEvent(senderId = 17) {
  const mainFrame = { frameTreeNodeId: 1 };
  const sender = {
    id: senderId,
    mainFrame,
    isDestroyed: () => false,
  };
  return {
    event: { sender, senderFrame: mainFrame } as unknown as Electron.IpcMainInvokeEvent,
    sender,
    mainFrame,
  };
}

function makeSubframeEvent(senderId = 17) {
  const mainFrame = { frameTreeNodeId: 1 };
  const iframe = { frameTreeNodeId: 2 };
  const sender = {
    id: senderId,
    mainFrame,
    isDestroyed: () => false,
  };
  return {
    event: { sender, senderFrame: iframe } as unknown as Electron.IpcMainInvokeEvent,
    sender,
  };
}

describe('authorizedNativeProject main-frame enforcement (M-P1-02)', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-authority-mainframe-'));
  const projectA = join(root, 'project-a');
  const projectB = join(root, 'project-b');

  beforeAll(() => {
    allowPath(root);
  });

  afterAll(() => {
    revokePath(root);
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getWatchedDir.mockImplementation((id: number) => (id === 17 ? projectA : undefined));
  });

  it('blocks same-window child iframe calls sharing the authorized sender.id (stops mcpEntryIpc & research subframe bypass)', () => {
    const { event } = makeSubframeEvent(17);
    expect(() => authorizedNativeProject(event, projectA)).toThrow('native IPC: untrusted-frame');
    expect(getWatchedDir).not.toHaveBeenCalled();
  });

  it('blocks destroyed senders, missing senderFrame, and undefined events', () => {
    const destroyed = makeMainFrameEvent(17);
    destroyed.sender.isDestroyed = () => true;
    expect(() => authorizedNativeProject(destroyed.event, projectA)).toThrow(
      'native IPC: untrusted-frame',
    );
    expect(() => authorizedNativeProject(undefined, projectA)).toThrow(
      'native IPC: untrusted-frame',
    );
    expect(() => authorizedNativeProject({ sender: { id: 17 } } as never, projectA)).toThrow(
      'native IPC: untrusted-frame',
    );
  });

  it('allows live main-frame calls for the canonical watched project and rejects mismatches or invalid paths', () => {
    const { event } = makeMainFrameEvent(17);
    expect(authorizedNativeProject(event, join(projectA, '.'))).toBe(projectA);
    expect(() => authorizedNativeProject(event, projectB)).toThrow('native IPC: project-mismatch');
    expect(() => authorizedNativeProject(event, '')).toThrow('native IPC: project-invalid');

    const unassociated = makeMainFrameEvent(99);
    expect(() => authorizedNativeProject(unassociated.event, projectA)).toThrow(
      'native IPC: project-unassociated',
    );
  });

  it('captureAuthorizedNativeProject re-verifies main-frame liveness and live association on assertCurrent()', () => {
    const { event, sender } = makeMainFrameEvent(17);
    const association = { sender, projectDir: projectA };
    getWatchedAssoc.mockImplementation((id: number) => (id === 17 ? association : undefined));

    const captured = captureAuthorizedNativeProject(event, projectA);
    expect(captured.projectPath).toBe(projectA);
    expect(() => captured.assertCurrent()).not.toThrow();

    // Switching the watched association invalidates the captured authorization
    getWatchedAssoc.mockReturnValue({ sender, projectDir: projectB });
    expect(() => captured.assertCurrent()).toThrow('native IPC: project-association-changed');

    // Destroying the sender also invalidates the captured authorization
    getWatchedAssoc.mockReturnValue(association);
    sender.isDestroyed = () => true;
    expect(() => captured.assertCurrent()).toThrow('native IPC: untrusted-frame');
  });
});
