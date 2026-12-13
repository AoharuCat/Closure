/**
 * R2 #27: processed author cards must stay processed after a renderer restart.
 * Native receipts/decisions now own that guarantee; old localStorage flags must
 * neither invent an application nor override the host's cold projection.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import type { AuthorDetailResult, AuthorProposalDetailView } from '@closure/shared-contracts';
import { storage } from '../src/shared/store/storage';
import {
  createAuthorProfilePatchSlice,
  nativeProfileCardKey,
  type AuthorProfilePatchSlice,
} from '../src/shared/store/authorProfilePatchSlice';
import {
  createSettingMdPatchSlice,
  nativeSettingCardKey,
  type SettingMdPatchSlice,
} from '../src/shared/store/settingMdPatchSlice';
import type { ProjectMeta } from '../src/shared/store/types';

const projectPath = 'private-resolved-proposal-test';
const proposalId = 'proposal-1';
const manifestHash = 'f'.repeat(64);
const profileKey = nativeProfileCardKey(projectPath, proposalId, 1);
const settingKey = nativeSettingCardKey(projectPath, proposalId, 1, 'rules');

type TestState = AuthorProfilePatchSlice &
  SettingMdPatchSlice & { currentProject: ProjectMeta | null };
function freshStore() {
  return create<TestState>()((...args) => ({
    currentProject: { name: 'Test', path: projectPath, type: 'novel' },
    ...createAuthorProfilePatchSlice(...args),
    ...createSettingMdPatchSlice(...args),
  }));
}

const detail = vi.fn<(...args: [string, string]) => Promise<AuthorDetailResult>>();
function resolvedView(): AuthorProposalDetailView {
  return {
    proposalId,
    versions: [
      {
        proposalId,
        version: 1,
        manifestHash,
        proposalKind: 'native-field',
        summaryText: 'Author proposals',
        generatedBy: 'test',
        createdAtMs: 1,
        sourceRefs: [],
        targets: [
          {
            targetKind: 'author-profile-note',
            targetId: 'author_profile',
            note: 'Use concrete details.',
            baseline: {
              homePath: 'private-home',
              profilePath: 'private-home/author_profile.md',
              registryPath: 'private-home/projects.db',
              realHomePath: 'private-home',
              realOrisonPath: 'private-home/.orison',
              realRegistryPath: 'private-home/projects.db',
            },
          },
          {
            targetKind: 'setting-md',
            targetId: 'rules',
            ops: [{ op: 'create_file', title: 'Rules', content: 'Rules' }],
            preview: { before: '', after: 'Rules', created: true },
            baseline: { absent: true },
          },
        ],
      },
    ],
    receipts: [
      {
        proposalId,
        proposalVersion: 1,
        targetId: 'author_profile',
        actionKeyHash: 'applied-key',
        occurrenceKey: 'profile-effect',
        occurrenceStatus: 'confirmed',
        status: 'applied',
      },
    ],
    decisions: [
      {
        proposalId,
        proposalVersion: 1,
        actionKey: 'reject-key',
        manifestHash,
        payloadHash: 'e'.repeat(64),
        decisionId: 'decision-1',
        sessionId: 'owner',
        actor: 'author',
        decision: 'rejected',
        selectedTargetIds: ['rules'],
        grantedAtMs: 1,
      },
    ],
    staleDisclosure: [],
  };
}

beforeEach(() => {
  localStorage.clear();
  detail.mockReset();
  detail.mockResolvedValue({ status: 'accepted', view: resolvedView() });
  window.closureDesktop = {
    research: { authorDetail: detail },
  } as unknown as typeof window.closureDesktop;
});

describe('resolved author cards across renderer restart', () => {
  it('restores applied/rejected states from cold native detail in a fresh store', async () => {
    const initial = freshStore();
    await initial.getState().refreshAuthorProfileProposal(projectPath, proposalId);
    await initial.getState().refreshSettingMdProposal(projectPath, proposalId);
    expect(initial.getState().resolvedAuthorProfilePatches[profileKey]).toBe('applied');
    expect(initial.getState().resolvedSettingMdPatches[settingKey]).toBe('rejected');
    expect(storage.get('resolvedAuthorProfilePatches', null)).toBeNull();
    expect(storage.get('resolvedSettingMdPatches', null)).toBeNull();

    const restarted = freshStore();
    expect(restarted.getState().resolvedAuthorProfilePatches).toEqual({});
    expect(restarted.getState().resolvedSettingMdPatches).toEqual({});
    await restarted.getState().refreshAuthorProfileProposal(projectPath, proposalId);
    await restarted.getState().refreshSettingMdProposal(projectPath, proposalId);
    expect(restarted.getState().resolvedAuthorProfilePatches[profileKey]).toBe('applied');
    expect(restarted.getState().resolvedSettingMdPatches[settingKey]).toBe('rejected');
    expect(detail).toHaveBeenCalledWith(projectPath, proposalId);
  });

  it('ignores old local flags and follows the host even when those flags disagree', async () => {
    storage.set('resolvedAuthorProfilePatches', { [profileKey]: 'rejected' });
    storage.set('resolvedSettingMdPatches', { [settingKey]: 'applied' });
    const store = freshStore();
    expect(store.getState().resolvedAuthorProfilePatches).toEqual({});
    expect(store.getState().resolvedSettingMdPatches).toEqual({});
    await store.getState().refreshAuthorProfileProposal(projectPath, proposalId);
    await store.getState().refreshSettingMdProposal(projectPath, proposalId);
    expect(store.getState().resolvedAuthorProfilePatches[profileKey]).toBe('applied');
    expect(store.getState().resolvedSettingMdPatches[settingKey]).toBe('rejected');
  });

  it('does not turn an unresolved native effect into applied from an old local flag', async () => {
    storage.set('resolvedAuthorProfilePatches', { [profileKey]: 'applied' });
    const view = resolvedView();
    detail.mockResolvedValue({
      status: 'accepted',
      view: {
        ...view,
        receipts: [
          {
            ...view.receipts[0]!,
            status: 'reconciliation-waiting',
            occurrenceStatus: 'dispatching',
          },
        ],
      },
    });
    const store = freshStore();
    await store.getState().refreshAuthorProfileProposal(projectPath, proposalId);
    expect(store.getState().resolvedAuthorProfilePatches).toEqual({});
  });

  it('starts safely with empty or corrupt localStorage', () => {
    expect(freshStore().getState().resolvedAuthorProfilePatches).toEqual({});
    localStorage.setItem('closure_resolvedAuthorProfilePatches', '{not json');
    localStorage.setItem('closure_resolvedSettingMdPatches', '{not json');
    const store = freshStore();
    expect(store.getState().resolvedAuthorProfilePatches).toEqual({});
    expect(store.getState().resolvedSettingMdPatches).toEqual({});
  });
});
