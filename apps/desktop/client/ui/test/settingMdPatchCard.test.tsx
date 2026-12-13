import { beforeEach, describe, expect, it } from 'vitest';
import {
  extractSettingMdPatch,
  settingMdPatchCardKey,
  isSettingMdPatchResolved,
  pendingSettingMdPatchResults,
} from '../src/features/agent-panel/SettingMdPatchCard';
import { useAppStore } from '../src/shared/store/appStore';

const metadata = (native = true) => ({
  type: 'setting_md_patch',
  settingId: 'rules',
  actions: [{ op: 'replace_span', anchor: { quote: 'Old rule.' }, replacement: 'New rule.' }],
  before: 'Old rule.',
  after: 'New rule.',
  ...(native
    ? { authorProposal: { proposalId: 'p1', version: 1, manifestHash: 'a'.repeat(64) } }
    : {}),
});
beforeEach(() => useAppStore.setState({ currentProject: { path: '/private/project' } as never }));

describe('setting proposal envelope and pending projection', () => {
  it('rejects malformed batches and preserves the exact valid action sequence', () => {
    expect(extractSettingMdPatch(undefined)).toBeNull();
    expect(extractSettingMdPatch({ ...metadata(), actions: [] })).toBeNull();
    expect(
      extractSettingMdPatch({ ...metadata(), actions: [...metadata().actions, { op: 'bogus' }] }),
    ).toBeNull();
    expect(extractSettingMdPatch(metadata())?.actions).toEqual(metadata().actions);
  });
  it('binds native card identity to project/proposal/version/target instead of reused provider call IDs', () => {
    const meta = extractSettingMdPatch(metadata())!;
    const key = settingMdPatchCardKey({ toolCallId: 'repeated-call' }, meta);
    expect(key).toBe('native-setting-md:/private/project:p1:1:rules');
    expect(settingMdPatchCardKey({ toolCallId: 'different-call' }, meta)).toBe(key);
    expect(
      settingMdPatchCardKey(
        {},
        { ...meta, authorProposal: { ...meta.authorProposal!, version: 2 } },
      ),
    ).not.toBe(key);
  });
  it('keeps missing-source historical cards out of actionable pending review without inventing a resolution', () => {
    const old = { metadata: metadata(false) };
    const native = { metadata: metadata() };
    expect(isSettingMdPatchResolved(old, {})).toBe(true);
    expect(isSettingMdPatchResolved(native, {})).toBe(false);
    const key = settingMdPatchCardKey(native, extractSettingMdPatch(native.metadata)!);
    expect(pendingSettingMdPatchResults([{ toolResults: [old, native] }], {})).toEqual([native]);
    expect(
      pendingSettingMdPatchResults([{ toolResults: [old, native] }], { [key]: 'rejected' }),
    ).toEqual([]);
  });
});
