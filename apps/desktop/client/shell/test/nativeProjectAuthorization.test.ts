import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthorApplyInput,
  AuthorDecideInput,
  AuthorDecideResult,
} from '@closure/shared-contracts';
const { handle, ensureHost, senderProject } = vi.hoisted(() => ({
  handle: vi.fn(),
  ensureHost: vi.fn(),
  senderProject: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  ensureDialogueHost: ensureHost,
  setMcpOAuthRedirectListener: vi.fn(),
  captureNativeOperationForAuthor: vi.fn(),
}));
vi.mock('../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: senderProject }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ info: vi.fn() }) }));
import { registerMcpEntryIpc } from '../main/ipc/mcpEntryIpc';
import { registerResearchAuthorIpc } from '../main/ipc/researchAuthorIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
const root = mkdtempSync(join(tmpdir(), 'native-project-authorization-'));
const project = join(root, 'project-a');
const other = join(root, 'project-b');
let handlers: [string, (...args: unknown[]) => Promise<unknown>][];
beforeAll(() => {
  allowPath(root);
  registerMcpEntryIpc();
  registerResearchAuthorIpc();
  handlers = handle.mock.calls.map(([name, callback]) => [
    String(name),
    callback as (...args: unknown[]) => Promise<unknown>,
  ]);
});
beforeEach(() => {
  ensureHost.mockReset().mockResolvedValue({ mcp: { listServers: () => [] } });
  senderProject.mockImplementation((id: number) =>
    id === 17 ? project : id === 18 ? other : undefined,
  );
});
afterAll(() => {
  revokePath(root);
  rmSync(root, { recursive: true, force: true });
});
const objectChannels = new Set([
  'research-author:stage',
  'research-author:decide',
  'research-author:apply',
  'research-author:revise-choices',
  'research-author:repair-index',
]);
function makeMainFrameEvent(senderId: number) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}
describe('native MCP/research sender project guard', () => {
  it.each([99, 18])(
    'sender %i cannot construct or read a host for another project on any registered channel',
    async (sender) => {
      for (const [channel, handler] of handlers) {
        if (channel === 'mcp:discover-external-configs') continue;
        const payload = objectChannels.has(channel) ? { projectPath: project } : project;
        await expect(handler(makeMainFrameEvent(sender), payload, 'id')).rejects.toThrow(
          /project-(unassociated|mismatch)/,
        );
        expect(ensureHost).not.toHaveBeenCalled();
      }
    },
  );
  it.each([undefined, null, '', 42, { projectPath: null }])(
    'malformed scope %j refuses before host construction',
    async (scope) => {
      const servers = handlers.find(([name]) => name === 'mcp:servers')![1];
      await expect(servers(makeMainFrameEvent(17), scope)).rejects.toThrow('project-invalid');
      expect(ensureHost).not.toHaveBeenCalled();
    },
  );
  it('missing or malformed sender never guesses the current project', async () => {
    const servers = handlers.find(([name]) => name === 'mcp:servers')![1];
    for (const badEvent of [undefined, {}, { sender: { id: NaN } }]) {
      await expect(servers(badEvent, project)).rejects.toThrow('untrusted-frame');
    }
    await expect(servers(makeMainFrameEvent(NaN), project)).rejects.toThrow('project-unassociated');
    expect(ensureHost).not.toHaveBeenCalled();
  });
  it('registered sender can read its exact canonical project through normal IPC', async () => {
    const servers = handlers.find(([name]) => name === 'mcp:servers')![1];
    await expect(servers(makeMainFrameEvent(17), join(project, '.'))).resolves.toEqual([]);
    expect(ensureHost).toHaveBeenCalledWith(project);
  });
});

const event = makeMainFrameEvent(17);
function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.find(([name]) => name === channel)?.[1];
  if (handler === undefined) throw new Error(`Unregistered test channel: ${channel}`);
  return Promise.resolve().then(() => handler(event, ...args));
}

describe('authorized native research author IPC forwarding', () => {
  it('passes exact author decision and apply keys without promoting a lane refusal to approval', async () => {
    const input: AuthorDecideInput = {
      projectPath: project,
      proposalId: 'proposal-a',
      proposalVersion: 3,
      actionKey: 'author-action-a',
      decision: 'approved',
      selectedTargetIds: ['target-a'],
      expiresAtMs: 900,
    };
    const result: AuthorDecideResult = {
      status: 'accepted',
      actionKey: input.actionKey,
      proposalId: input.proposalId,
      proposalVersion: input.proposalVersion,
      manifestHash: 'manifest-a',
      payloadHash: 'payload-a',
      decision: input.decision,
      replayed: false,
    };
    const applyInput: AuthorApplyInput = {
      projectPath: project,
      proposalId: input.proposalId,
      proposalVersion: input.proposalVersion,
      actionKey: input.actionKey,
    };
    const refusal = { status: 'rejected', reason: 'cancel-generation-stale' };
    const decide = vi.fn().mockResolvedValue(result);
    const apply = vi.fn().mockResolvedValue(refusal);
    ensureHost.mockResolvedValue({
      authorApplication: { decide, apply },
      ensureAuthorApplicationLane: async () => ({ decide, apply }),
    });

    await expect(invoke('research-author:decide', input)).resolves.toEqual(result);
    await expect(invoke('research-author:apply', applyInput)).resolves.toEqual(refusal);
    expect(decide).toHaveBeenCalledExactlyOnceWith(input);
    expect(apply).toHaveBeenCalledExactlyOnceWith(applyInput);
    expect(ensureHost.mock.calls).toEqual([[project], [project]]);
  });

  it('channel registration does not imply installed author application capabilities', async () => {
    ensureHost.mockResolvedValue({
      ensureAuthorApplicationLane: async () => {
        throw new Error('Author application lane is not enabled');
      },
    });
    await expect(invoke('research-author:detail', project, 'proposal-a')).resolves.toBeUndefined();
    await expect(
      invoke('research-author:latest-producer-proposals', project, 'activity-a'),
    ).resolves.toEqual([]);
    await expect(
      invoke('research-author:apply', {
        projectPath: project,
        proposalId: 'proposal-a',
        proposalVersion: 1,
        actionKey: 'author-action-a',
      }),
    ).rejects.toThrow('Author application lane is not enabled');
    expect(ensureHost.mock.calls).toEqual(Array.from({ length: 3 }, () => [project]));
  });
});
