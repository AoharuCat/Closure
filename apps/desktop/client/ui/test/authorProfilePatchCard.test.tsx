import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuthorProfilePatchCard,
  extractAuthorProfilePatch,
  authorProfilePatchCardKey,
  isAuthorProfilePatchResolved,
  pendingAuthorProfilePatchResults,
} from '../src/features/agent-panel/AuthorProfilePatchCard';
import { useAppStore } from '../src/shared/store/appStore';
import { nativeProfileCardKey } from '../src/shared/store/authorProfilePatchSlice';

const projectPath = 'private-profile-card';
const ref = { proposalId: 'native-proposal', version: 1, manifestHash: 'a'.repeat(64) };
const note = 'Prefer concrete examples.';
const metadata = (native = true) => ({
  type: 'author_profile_patch',
  note,
  before: 'Old preview',
  after: 'Old preview plus new note',
  ...(native ? { authorProposal: ref } : {}),
});
const result = (native = true) => ({
  toolCallId: 'provider-call',
  toolName: 'author_profile_update',
  output: 'Prepared observation',
  metadata: metadata(native),
});
const apply = vi.fn();
const decide = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  window.closureDesktop = {
    setting: { applyAuthorProfileNote: apply },
    research: { authorDecide: decide },
  } as unknown as typeof window.closureDesktop;
  useAppStore.setState({
    currentProject: { path: projectPath } as never,
    resolvedLocale: 'en-US',
    agentRunStates: {},
    activeSessionRunning: false,
    resolvedAuthorProfilePatches: {},
    nativeAuthorProfileDetails: {},
  });
});
afterEach(cleanup);

describe('profile card native identity and retired input controls', () => {
  it('parses display notes while retaining only a valid native reference', () => {
    expect(extractAuthorProfilePatch(metadata())).toMatchObject({ note, authorProposal: ref });
    expect(extractAuthorProfilePatch(metadata(false))).toMatchObject({ note });
    expect(
      extractAuthorProfilePatch({
        ...metadata(),
        authorProposal: { ...ref, manifestHash: 'invalid' },
      }),
    ).not.toHaveProperty('authorProposal');
    for (const bad of [
      undefined,
      { type: 'field_patch' },
      { ...metadata(), note: ' ' },
      { ...metadata(), before: 42 },
    ])
      expect(extractAuthorProfilePatch(bad)).toBeNull();
  });
  it('keys native outcomes by project/proposal/version rather than provider call ID', () => {
    const meta = extractAuthorProfilePatch(metadata())!;
    expect(authorProfilePatchCardKey(result(), meta)).toBe(
      nativeProfileCardKey(projectPath, ref.proposalId, ref.version),
    );
    expect(
      authorProfilePatchCardKey({ ...result(), toolCallId: 'another-provider-call' }, meta),
    ).toBe(authorProfilePatchCardKey(result(), meta));
    const other = extractAuthorProfilePatch({
      ...metadata(),
      authorProposal: { ...ref, proposalId: 'second-native-proposal' },
    })!;
    expect(authorProfilePatchCardKey(result(), other)).not.toBe(
      authorProfilePatchCardKey(result(), meta),
    );
  });
  it('displays an unbound note with disabled controls and zero host decisions or raw Apply calls', () => {
    const { container } = render(<AuthorProfilePatchCard result={result(false)} />);
    expect(screen.getByText(/no supported saved proposal/)).toBeTruthy();
    expect(screen.getByText(note)).toBeTruthy();
    expect(container.textContent).toContain('Prepared observation');
    expect(container.querySelector('.diff-side-by-side')).toBeNull();
    const accept = screen.getByRole('button', { name: 'Accept' });
    const reject = screen.getByRole('button', { name: 'Reject' });
    expect(accept.hasAttribute('disabled')).toBe(true);
    expect(reject.hasAttribute('disabled')).toBe(true);
    fireEvent.click(accept);
    fireEvent.click(reject);
    expect(apply).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(useAppStore.getState().resolvedAuthorProfilePatches).toEqual({});
  });
  it('collects only unresolved native publications and ignores obsolete provider-call outcomes', () => {
    const native = result();
    const raw = result(false);
    const key = nativeProfileCardKey(projectPath, ref.proposalId, ref.version);
    expect(
      isAuthorProfilePatchResolved(native, { 'author-profile:provider-call': 'applied' }),
    ).toBe(false);
    expect(isAuthorProfilePatchResolved(raw, {})).toBe(true);
    expect(pendingAuthorProfilePatchResults([{ toolResults: [native, raw] }], {})).toEqual([
      native,
    ]);
    expect(
      pendingAuthorProfilePatchResults([{ toolResults: [native, raw] }], { [key]: 'rejected' }),
    ).toEqual([]);
  });
  it('auto append receipts use ordinary tool presentation rather than a pending profile proposal', () => {
    const auto = { toolName: 'author_profile_update', metadata: { ok: true, applied: true } };
    expect(extractAuthorProfilePatch(auto.metadata)).toBeNull();
    expect(isAuthorProfilePatchResolved(auto, {})).toBe(true);
    expect(pendingAuthorProfilePatchResults([{ toolResults: [auto] }], {})).toEqual([]);
  });
});
