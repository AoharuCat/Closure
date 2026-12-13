import { createStore } from 'zustand/vanilla';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentSkillSlice, type AgentSkillSlice } from '../src/shared/store/agentSkillSlice';
import { listAgentSkills, type AgentSkillInfo } from '../src/shared/api/agent';

vi.mock('../src/shared/api/agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/shared/api/agent')>()),
  listAgentSkills: vi.fn(),
}));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function skill(name: string): AgentSkillInfo {
  return { name, location: `/skills/${name}`, format: 'directory', capabilities: [] };
}
function store() {
  return createStore<AgentSkillSlice & { currentProject: { path?: string } | null }>()(
    (set, get, api) => ({
      currentProject: { path: 'A' },
      ...createAgentSkillSlice(set, get, api),
    }),
  );
}
describe('real agent skill loader completion ordering', () => {
  beforeEach(() => vi.mocked(listAgentSkills).mockReset());
  it.each(['success', 'error'] as const)(
    'ignores an old-project %s after the current project catalog loads',
    async (terminal) => {
      const old = deferred<AgentSkillInfo[]>();
      vi.mocked(listAgentSkills)
        .mockReturnValueOnce(old.promise)
        .mockResolvedValueOnce([skill('current')]);
      const state = store();
      const first = state.getState().loadAgentSkills();
      expect(state.getState().agentSkillsLoading).toBe(true);
      state.setState({ currentProject: { path: 'B' } });
      await state.getState().loadAgentSkills();
      if (terminal === 'success') old.resolve([skill('old')]);
      else old.reject(new Error('Old failure'));
      await first;
      expect(state.getState().agentSkillsLoading).toBe(false);
      expect(state.getState().agentSkills.map((entry) => entry.name)).toEqual(['current']);
      expect(state.getState().agentSkillError).toBeNull();
    },
  );
  it('does not replace a newer same-project error with an older success', async () => {
    const old = deferred<AgentSkillInfo[]>();
    vi.mocked(listAgentSkills)
      .mockReturnValueOnce(old.promise)
      .mockRejectedValueOnce(new Error('New failure'));
    const state = store();
    const first = state.getState().loadAgentSkills();
    await state.getState().loadAgentSkills();
    old.resolve([skill('old')]);
    await first;
    expect(state.getState().agentSkills).toEqual([]);
    expect(state.getState().agentSkillError).toBe('New failure');
  });
  it('ignores a late result after project removal even before another request', async () => {
    const old = deferred<AgentSkillInfo[]>();
    vi.mocked(listAgentSkills).mockReturnValue(old.promise);
    const state = store();
    const first = state.getState().loadAgentSkills();
    state.setState({ currentProject: null });
    old.resolve([skill('old')]);
    await first;
    expect(state.getState().agentSkills).toEqual([]);
  });
  it('clears an existing catalog on no-project load without letting an older request clear a newer loading flag', async () => {
    const old = deferred<AgentSkillInfo[]>();
    const replacement = deferred<AgentSkillInfo[]>();
    vi.mocked(listAgentSkills)
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(replacement.promise);
    const state = store();
    state.setState({ agentSkills: [skill('prior')] });
    const first = state.getState().loadAgentSkills();
    state.setState({ currentProject: null });
    await state.getState().loadAgentSkills();
    expect(state.getState().agentSkills).toEqual([]);
    expect(state.getState().agentSkillsLoading).toBe(false);
    state.setState({ currentProject: { path: 'B' } });
    const later = state.getState().loadAgentSkills();
    old.resolve([skill('old')]);
    await first;
    expect(state.getState().agentSkillsLoading).toBe(true);
    replacement.resolve([skill('replacement')]);
    await later;
    expect(state.getState().agentSkills.map((entry) => entry.name)).toEqual(['replacement']);
    expect(state.getState().agentSkillsLoading).toBe(false);
  });
});
