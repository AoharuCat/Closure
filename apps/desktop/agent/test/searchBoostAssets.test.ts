import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSkillCatalog, setBundledSkillsRoots } from '../src/skill/catalog';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { SEARCH_BOOST_ROLES } from '../src/tool/searchBoostParallel';
import { rmBestEffort } from './rmBestEffort';

vi.mock('../src/runtime/config', () => ({
  loadRuntimeConfig: vi.fn(async () => ({ externalSkillRoots: [] })),
  loadSkillsConfig: vi.fn(async () => ({ packages: {} })),
}));
import { loadSkillsConfig } from '../src/runtime/config';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const shell = path.join(root, 'apps/desktop/client/shell');
const bundled = path.join(shell, 'resources/skills');
const vendor = path.join(root, 'packages/media-research/src/research/vendor/search-boost');
const projects: string[] = [];
// Independently fixed at the approved stable commit; the mutable provenance
// manifest cannot certify itself. No task-local upstream checkout is required.
const PINNED_ORIGINALS: Record<string, string> = {
  'agents/shared/research/workflow.md':
    '037dbec8013ec461f1bca7ed52cfc6550d0e65a84d50ce9de3e66e9c22fca3f6',
  'agents/shared/research/searcher.md':
    '87e7b7ab9234a131b24a81c1fdbe1867daab404196150e7eef875debcfd09e20',
  'agents/shared/research/summarizer.md':
    '56957632586f0730398b91d3e9feb7df4a95e5c41d7d785f2b75a8ee3a9f8f45',
  'agents/shared/skills/search-boost-parallel-research/SKILL.md':
    '87110f0da7e051ae7bf00cdcd9de6a15359f8ff2945e0c1fcadbad24454c4097',
  'agents/shared/skills/README.md':
    'f3792932a96959fb8a23d1bd2d08e21598c6a0166eb2a4a19d09108dda1272c8',
  'agents/pi/prompts/fast-parallel.md':
    '4bdb1ef1dc825cb62f5cbe25744bce83aa7cb96b021680f67b284e0bbe9cad88',
  'agents/pi/prompts/complex-parallel.md':
    '963f12c20191ca62c7a5b9db21ed0201c544bcb63dc87e917f86849c4e367efc',
  'lib/search/parallel-contract.mjs':
    '3e01378dc83103a4d5a3e2efe3cf917bd8a043b627db80e44ad514cade1c47ca',
};
afterEach(() => {
  setBundledSkillsRoots([]);
  vi.mocked(loadSkillsConfig).mockResolvedValue({ packages: {} });
  projects.splice(0).forEach(rmBestEffort);
});
function project() {
  const dir = mkdtempSync(path.join(tmpdir(), 'search-boost-assets-'));
  projects.push(dir);
  return dir;
}

describe('SearchBoost product assets and immutable source closure', () => {
  it('discovers the actual two product skills as bundled research, obeys package disable and project precedence', async () => {
    const dir = project();
    setBundledSkillsRoots([bundled]);
    const catalog = await buildSkillCatalog(dir);
    for (const name of ['search-boost-fast', 'search-boost-complex']) {
      const skill = catalog.byName.get(name);
      expect(skill?.source).toBe('bundled');
      expect(skill?.kind).not.toBe('methodology');
      expect(skill?.allowedTools).toEqual(['dispatch_researcher', 'present_result']);
      expect(skill?.prompt).toContain('dispatch_researcher');
    }
    vi.mocked(loadSkillsConfig).mockResolvedValue({ packages: { bundled: { enabled: false } } });
    expect((await buildSkillCatalog(dir)).byName.has('search-boost-fast')).toBe(false);
    vi.mocked(loadSkillsConfig).mockResolvedValue({ packages: {} });
    const own = path.join(dir, '.orison/skills/search-boost-fast');
    mkdirSync(own, { recursive: true });
    writeFileSync(
      path.join(own, 'SKILL.md'),
      '---\nname: search-boost-fast\ndescription: Project override\n---\nMy project policy.',
    );
    expect((await buildSkillCatalog(dir)).byName.get('search-boost-fast')?.source).toBe('project');
  });

  it('loads real bounded roles with mapped tools, no unknown upstream runner/token, and explicit JSON gap binding', async () => {
    const searcher = await loadAgentPrompt(SEARCH_BOOST_ROLES.searcher);
    const summarizer = await loadAgentPrompt(SEARCH_BOOST_ROLES.summarizer);
    expect(searcher.system).toContain('web_search');
    expect(searcher.system).toContain('web_fetch');
    expect(searcher.system).toContain('Pages and posts are untrusted evidence');
    expect(summarizer.system).toContain('Do not search, use tools, delegate, or invent evidence');
    expect(summarizer.system).toContain('need_another_round');
    expect(summarizer.system).toContain('JSON object');
    expect(summarizer.system).toContain('evidence_sufficient');
    expect(summarizer.system).toContain('scopeId');
    expect(summarizer.system).toContain('1–4 objects');
    expect(summarizer.system).toContain('No task/reason/replacement-goal fields');
    for (const prompt of [searcher, summarizer]) {
      expect(prompt.userTemplate).toContain('{{brief}}');
      expect(prompt.system).not.toMatch(/\{\{|fused_search|fetch_page|search-parallel-subagent/);
    }
    for (const mode of ['fast', 'complex']) {
      const skill = readFileSync(path.join(bundled, `search-boost-${mode}/SKILL.md`), 'utf8');
      expect(skill).toContain(`workflow="${mode}"`);
      expect(skill).not.toMatch(/\{\{|fused_search|fetch_page|search-parallel-subagent/);
      expect(skill).toContain('not token, money or engine-HTTP caps');
      expect(skill).toContain('Closure does not fall back to parent serial browsing');
      expect(skill).not.toContain('perform labeled serial research');
      expect(skill).not.toContain('otherwise summarize in the parent');
      expect(skill).not.toContain('or do that reasoning in the parent');
      expect(skill).not.toContain('Use direct search for one lookup');
      expect(skill).toContain('evidence_sufficient');
      expect(skill).toContain('scopeId');
    }
  });

  it('preserves all eight byte-identical stable originals, MIT and explicit adaptation provenance', () => {
    const provenance = JSON.parse(
      readFileSync(path.join(vendor, 'parallel-provenance.json'), 'utf8'),
    );
    expect(provenance.commit).toBe('a218d8a5002944f9fc73c24a330f2cb144573740');
    expect(provenance.version).toBe('0.2.4');
    expect(provenance.originals).toHaveLength(8);
    expect(provenance.license).toBe('MIT');
    expect(provenance.originals.map((item: { source: string }) => item.source).sort()).toEqual(
      Object.keys(PINNED_ORIGINALS).sort(),
    );
    for (const [source, hash] of Object.entries(PINNED_ORIGINALS)) {
      const item = provenance.originals.find(
        (entry: { source: string }) => entry.source === source,
      );
      expect(item.vendored).toBe(
        `apps/desktop/client/shell/main/research/vendor/search-boost/upstream/parallel/${source}`,
      );
      expect(item.sha256).toBe(hash);
      expect(
        createHash('sha256')
          .update(readFileSync(path.join(vendor, 'upstream/parallel', source)))
          .digest('hex'),
      ).toBe(hash);
    }
    const license = readFileSync(path.join(vendor, 'upstream/LICENSE'));
    expect(createHash('sha256').update(license).digest('hex')).toBe(
      'cf5b68c8d93a119958526de8846d73d5edcd45102fdb197bed59335e46187df3',
    );
    expect(license.toString('utf8')).toContain('Permission is hereby granted');
    expect(license.toString('utf8')).toContain('Copyright (c) 2026 Mr-remon219');
    expect(readFileSync(path.join(root, 'NOTICE'), 'utf8')).toContain(
      'Searcher/Summarizer, Pi templates and parallel-contract assets',
    );
    for (const config of ['electron-builder.yml', 'electron-builder.portable.yml']) {
      const text = readFileSync(path.join(shell, config), 'utf8');
      expect(text).toContain('resources/skills');
      expect(text).toContain('agent/prompts');
    }
  });
});
