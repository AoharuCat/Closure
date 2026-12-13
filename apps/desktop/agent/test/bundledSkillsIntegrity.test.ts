import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INSPECT_ATLAS_MODES,
  INSPECT_PLOT_MODES,
  INSPECT_WORLD_MODES,
  READ_CHAPTERS_MODES,
  RECALL_STORY_MODES,
  SEARCH_CRAFT_MODES,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  isLegacyScatteredReadTool,
} from '@closure/shared-contracts';
import { CHARACTER_NAMING_REFERENCE_FILES } from '@closure/shared-contracts/agent-tools';
import { parseSkillFile } from '../src/skill/loader';
import { loadSkillFromDir } from '../src/skill/loadSkillFromDir';
import { checkMethodologyConsistency } from '../src/skill/methodology';
import {
  ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS,
  readLatestActiveSkillMetadata,
} from '../src/runtime/activeSkillState';
import {
  assertToolAllowed,
  classifyTool,
  filterToolsForPolicy,
  normalizeWorkbenchWriteParameters,
} from '../src/runtime/toolPolicy';
import { resolveDialogueProgressiveTools } from '../src/runtime/workflow/dialogueStreamRuntime';
import {
  RESIDENT_LEVEL1_TOOL_IDS,
  buildProgressiveMcpToolSurface,
  clearExpandedToolsForSession,
} from '../src/tool/progressiveDisclosure';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { rmBestEffort } from './rmBestEffort';

const BUNDLED_SKILLS_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../client/shell/resources/skills',
);

function listBundledSkillDirs(): string[] {
  return readdirSync(BUNDLED_SKILLS_ROOT, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(path.join(BUNDLED_SKILLS_ROOT, entry.name, 'SKILL.md')),
    )
    .map((entry) => entry.name)
    .sort();
}

describe('Bundled skills integrity & policy contracts (P0-1 / P0-2 / P0-3 / P1)', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    clearExpandedToolsForSession();
  });

  afterEach(() => {
    clearExpandedToolsForSession();
  });

  it('scans all bundled SKILL.md files: every allowed-tool exists in public registry with 0 retired legacy tools', async () => {
    const skillDirs = listBundledSkillDirs();
    expect(skillDirs.length).toBeGreaterThanOrEqual(16);
    expect(skillDirs).toContain('character-naming');
    expect(skillDirs).toContain('narrative-depth-architect');
    expect(skillDirs).toContain('scene-storycraft-director');
    expect(skillDirs).toContain('character-craft-architect');

    const publicIds = new Set(registry.all().map((tool) => tool.id));

    for (const dirName of skillDirs) {
      const skillDir = path.join(BUNDLED_SKILLS_ROOT, dirName);
      const skillFile = path.join(skillDir, 'SKILL.md');
      const raw = readFileSync(skillFile, 'utf-8');
      const parsed = parseSkillFile(raw, skillFile);
      expect(parsed, `${dirName} must parse`).not.toBeNull();

      const loaded = await loadSkillFromDir(skillDir, 'bundled');
      expect(loaded.kind, `${dirName} must load`).toBe('loaded');
      if (loaded.kind !== 'loaded') continue;

      for (const toolId of loaded.skill.allowedTools ?? []) {
        expect(
          isLegacyScatteredReadTool(toolId),
          `${dirName} must not reference retired legacy tool "${toolId}"`,
        ).toBe(false);
        expect(
          publicIds.has(toolId),
          `${dirName} allowed-tool "${toolId}" must exist in public ToolRegistry`,
        ).toBe(true);
      }

      if (loaded.skill.kind === 'methodology') {
        expect(checkMethodologyConsistency(loaded.skill), `${dirName} consistency issues`).toEqual(
          [],
        );
      }
    }

    const charArchRaw = readFileSync(
      path.join(BUNDLED_SKILLS_ROOT, 'character-architect', 'SKILL.md'),
      'utf-8',
    );
    expect(charArchRaw).not.toContain('query_story');
    expect(charArchRaw).not.toContain('catalog_entries');

    // Wave 7 (13th bundled skill): character-naming must be a non-methodology single-turn overlay
    // with all 6 reference files readable and non-empty.
    const charNamingLoaded = await loadSkillFromDir(
      path.join(BUNDLED_SKILLS_ROOT, 'character-naming'),
      'bundled',
    );
    expect(charNamingLoaded.kind).toBe('loaded');
    if (charNamingLoaded.kind === 'loaded') {
      expect(charNamingLoaded.skill.kind).toBeUndefined();
      expect(charNamingLoaded.skill.permission).toBeUndefined();
      expect(charNamingLoaded.skill.allowedTools).toContain('asset_cards_update');
      expect(charNamingLoaded.skill.allowedTools).toContain('safe_entity_rename');
    }
    for (const refFile of CHARACTER_NAMING_REFERENCE_FILES) {
      const refPath = path.join(BUNDLED_SKILLS_ROOT, 'character-naming', 'references', refFile);
      expect(existsSync(refPath), `character-naming reference missing: ${refFile}`).toBe(true);
      const refContent = readFileSync(refPath, 'utf-8').trim();
      expect(refContent.length, `character-naming reference empty: ${refFile}`).toBeGreaterThan(
        200,
      );
    }

    // Wave 8 (14th & 15th bundled skills): twin single-turn overlay skills
    // `narrative-depth-architect` (4 refs) & `scene-storycraft-director` (3 refs)
    const macroLoaded = await loadSkillFromDir(
      path.join(BUNDLED_SKILLS_ROOT, 'narrative-depth-architect'),
      'bundled',
    );
    expect(macroLoaded.kind).toBe('loaded');
    if (macroLoaded.kind === 'loaded') {
      expect(macroLoaded.skill.kind).toBeUndefined();
      expect(macroLoaded.skill.permission).toBeUndefined();
      expect(macroLoaded.skill.allowedTools).toContain('genre_contract_update');
      expect(macroLoaded.skill.allowedTools).toContain('asset_cards_update');
      expect(macroLoaded.skill.allowedTools).toContain('workbench_write_draft');
      expect(macroLoaded.skill.allowedTools).toContain('present_result');
    }
    const macroRefs = [
      'world-axiom-and-paradox.md',
      'antagonist-dialectic-and-mirror.md',
      'long-serial-topologies-and-tricks.md',
      'philosophical-crucible-metaphors.md',
    ] as const;
    for (const refFile of macroRefs) {
      const refPath = path.join(
        BUNDLED_SKILLS_ROOT,
        'narrative-depth-architect',
        'references',
        refFile,
      );
      expect(existsSync(refPath), `narrative-depth-architect reference missing: ${refFile}`).toBe(
        true,
      );
      const refContent = readFileSync(refPath, 'utf-8').trim();
      expect(
        refContent.length,
        `narrative-depth-architect reference empty: ${refFile}`,
      ).toBeGreaterThan(200);
    }

    const microLoaded = await loadSkillFromDir(
      path.join(BUNDLED_SKILLS_ROOT, 'scene-storycraft-director'),
      'bundled',
    );
    expect(microLoaded.kind).toBe('loaded');
    if (microLoaded.kind === 'loaded') {
      expect(microLoaded.skill.kind).toBeUndefined();
      expect(microLoaded.skill.permission).toBeUndefined();
      expect(microLoaded.skill.allowedTools).toContain('asset_cards_update');
      expect(microLoaded.skill.allowedTools).toContain('scene_graph_update');
      expect(microLoaded.skill.allowedTools).toContain('workbench_write_draft');
      expect(microLoaded.skill.allowedTools).toContain('present_result');
    }
    const microRefs = [
      'protagonist-gravity-and-cast.md',
      'polyphonic-dialogue-and-climax.md',
      'five-relic-lore-and-blueprint.md',
    ] as const;
    for (const refFile of microRefs) {
      const refPath = path.join(
        BUNDLED_SKILLS_ROOT,
        'scene-storycraft-director',
        'references',
        refFile,
      );
      expect(existsSync(refPath), `scene-storycraft-director reference missing: ${refFile}`).toBe(
        true,
      );
      const refContent = readFileSync(refPath, 'utf-8').trim();
      expect(
        refContent.length,
        `scene-storycraft-director reference empty: ${refFile}`,
      ).toBeGreaterThan(200);
    }

    // Wave 9 (16th bundled skill): character-craft-architect (non-methodology single-turn overlay + 3 refs)
    const charCraftLoaded = await loadSkillFromDir(
      path.join(BUNDLED_SKILLS_ROOT, 'character-craft-architect'),
      'bundled',
    );
    expect(charCraftLoaded.kind).toBe('loaded');
    if (charCraftLoaded.kind === 'loaded') {
      expect(charCraftLoaded.skill.kind).toBeUndefined();
      expect(charCraftLoaded.skill.permission).toBeUndefined();
      expect(charCraftLoaded.skill.allowedTools).toContain('asset_cards_update');
      expect(charCraftLoaded.skill.allowedTools).toContain('growth_curve_update');
      expect(charCraftLoaded.skill.allowedTools).toContain('relationship_graph_update');
      expect(charCraftLoaded.skill.allowedTools).toContain('workbench_write_draft');
      expect(charCraftLoaded.skill.allowedTools).toContain('present_result');
    }
    const charCraftRefs = [
      'three-layer-persona-and-power.md',
      'visual-prose-and-idles.md',
      'mirror-matrix-and-archetype-mashup.md',
    ] as const;
    for (const refFile of charCraftRefs) {
      const refPath = path.join(
        BUNDLED_SKILLS_ROOT,
        'character-craft-architect',
        'references',
        refFile,
      );
      expect(existsSync(refPath), `character-craft-architect reference missing: ${refFile}`).toBe(
        true,
      );
      const refContent = readFileSync(refPath, 'utf-8').trim();
      expect(
        refContent.length,
        `character-craft-architect reference empty: ${refFile}`,
      ).toBeGreaterThan(200);
    }
  });

  it('P0-1: methodology skills inherit execution/discussion mode without permission:suggest deadlock and never escalate discussion', async () => {
    const allTools = registry.all();
    const skillDirs = listBundledSkillDirs();
    const methodologySkills = [];

    for (const dirName of skillDirs) {
      const loaded = await loadSkillFromDir(path.join(BUNDLED_SKILLS_ROOT, dirName), 'bundled');
      if (loaded.kind === 'loaded' && loaded.skill.kind === 'methodology') {
        methodologySkills.push(loaded.skill);
      }
    }
    expect(methodologySkills).toHaveLength(7);

    for (const skill of methodologySkills) {
      expect(
        skill.permission,
        `${skill.name} should omit legacy permission:suggest`,
      ).toBeUndefined();

      const declaredWriteTools = (skill.allowedTools ?? []).filter((toolId) => {
        const klass = classifyTool(toolId);
        return klass === 'write' || klass === 'diff' || klass === 'dangerous';
      });
      expect(
        declaredWriteTools.length,
        `${skill.name} should declare at least one write/diff tool`,
      ).toBeGreaterThan(0);

      // In execution mode: all declared write/diff tools remain visible & allowed.
      const execVisibleIds = new Set(
        filterToolsForPolicy({
          tools: allTools,
          sessionMode: 'execution',
          activeSkillName: skill.name,
          activeSkillAllowedTools: skill.allowedTools,
          activeSkillPermission: skill.permission,
          activeSkillKind: skill.kind,
          sessionRole: 'primary',
        }).map((tool) => tool.id),
      );
      for (const writeTool of declaredWriteTools) {
        expect(
          execVisibleIds.has(writeTool),
          `${skill.name} in execution mode must expose ${writeTool}`,
        ).toBe(true);
        expect(() =>
          assertToolAllowed({
            toolName: writeTool,
            sessionMode: 'execution',
            activeSkillAllowedTools: skill.allowedTools,
            activeSkillPermission: skill.permission,
            activeSkillKind: skill.kind,
            sessionRole: 'primary',
          }),
        ).not.toThrow();
      }

      // In discussion mode: NEVER escalate to writable; all declared write/diff tools are hidden & rejected.
      const discussionVisibleIds = new Set(
        filterToolsForPolicy({
          tools: allTools,
          sessionMode: 'discussion',
          activeSkillName: skill.name,
          activeSkillAllowedTools: skill.allowedTools,
          activeSkillPermission: skill.permission,
          activeSkillKind: skill.kind,
          sessionRole: 'primary',
        }).map((tool) => tool.id),
      );
      for (const writeTool of declaredWriteTools) {
        expect(
          discussionVisibleIds.has(writeTool),
          `${skill.name} in discussion mode must hide ${writeTool}`,
        ).toBe(false);
        expect(() =>
          assertToolAllowed({
            toolName: writeTool,
            sessionMode: 'discussion',
            activeSkillAllowedTools: skill.allowedTools,
            activeSkillPermission: skill.permission,
            activeSkillKind: skill.kind,
            sessionRole: 'primary',
          }),
        ).toThrow(/requires an authorized execution scope/i);
      }
    }

    // Legacy user custom skill with explicit permission: suggest remains non-writable in execution and never escalates discussion.
    expect(() =>
      assertToolAllowed({
        toolName: 'scene_graph_update',
        sessionMode: 'execution',
        activeSkillAllowedTools: ['scene_graph_update'],
        activeSkillPermission: 'suggest',
      }),
    ).toThrow(/requires an authorized execution scope/i);
    expect(
      normalizeWorkbenchWriteParameters(
        'scene_graph_update',
        { actions: [], autoApply: true },
        'execution',
        'suggest',
      ),
    ).toMatchObject({ autoApply: false });
    expect(() =>
      assertToolAllowed({
        toolName: 'scene_graph_update',
        sessionMode: 'discussion',
        activeSkillAllowedTools: ['scene_graph_update'],
        activeSkillPermission: 'auto',
      }),
    ).toThrow(/requires an authorized execution scope/i);

    // permission: readonly skills (search-boost-*) remain strictly readonly even in execution mode.
    for (const searchSkillName of ['search-boost-fast', 'search-boost-complex']) {
      const loaded = await loadSkillFromDir(
        path.join(BUNDLED_SKILLS_ROOT, searchSkillName),
        'bundled',
      );
      expect(loaded.kind).toBe('loaded');
      if (loaded.kind !== 'loaded') continue;
      expect(loaded.skill.permission).toBe('readonly');
      expect(() =>
        assertToolAllowed({
          toolName: 'scene_graph_update',
          sessionMode: 'execution',
          activeSkillAllowedTools: [...(loaded.skill.allowedTools ?? []), 'scene_graph_update'],
          activeSkillPermission: loaded.skill.permission,
        }),
      ).toThrow(/requires an authorized execution scope/i);
    }
  });

  it('P0-2: activating ANY bundled skill preserves all 6 unified readonly retrieval facades', async () => {
    const allTools = registry.all();
    const skillDirs = listBundledSkillDirs();

    for (const dirName of skillDirs) {
      const loaded = await loadSkillFromDir(path.join(BUNDLED_SKILLS_ROOT, dirName), 'bundled');
      expect(loaded.kind).toBe('loaded');
      if (loaded.kind !== 'loaded') continue;

      for (const sessionMode of ['discussion', 'execution'] as const) {
        const visibleIds = new Set(
          filterToolsForPolicy({
            tools: allTools,
            sessionMode,
            activeSkillName: loaded.skill.name,
            activeSkillAllowedTools: loaded.skill.allowedTools,
            activeSkillPermission: loaded.skill.permission,
            activeSkillKind: loaded.skill.kind,
            sessionRole: 'primary',
          }).map((tool) => tool.id),
        );

        for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
          expect(
            visibleIds.has(facadeId),
            `${loaded.skill.name} (${sessionMode}) must keep unified readonly facade "${facadeId}"`,
          ).toBe(true);
          expect(() =>
            assertToolAllowed({
              toolName: facadeId,
              sessionMode,
              activeSkillAllowedTools: loaded.skill.allowedTools,
              activeSkillPermission: loaded.skill.permission,
              activeSkillKind: loaded.skill.kind,
              sessionRole: 'primary',
            }),
          ).not.toThrow();
        }
        // Wave 11: end_methodology is exposed ONLY for persistent `kind === 'methodology'` skills
        // so non-methodology single-turn overlays never mutate the tool manifest or trigger ACP rebuilds.
        expect(
          visibleIds.has('end_methodology'),
          `${loaded.skill.name} (kind=${loaded.skill.kind ?? 'none'}) end_methodology visibility`,
        ).toBe(loaded.skill.kind === 'methodology');
      }
    }
  });

  it('P1: Level-1 stays within budget with skill_resource_* resident (P1-4/P1-9) and auto-pins end_methodology + allowedTools when any skill is active', () => {
    const allTools = registry.all();

    // No active skill: strictly RESIDENT_LEVEL1_TOOL_IDS (skill_resource_* are L1 resident for P1-4/P1-9;
    // end_methodology is NOT resident until a skill is activated).
    const baseline = resolveDialogueProgressiveTools({
      sessionId: 'sess-p1-baseline',
      tools: allTools,
    });
    expect(baseline.progressiveActive).toBe(true);
    const baselineIds = new Set(baseline.tools.map((tool) => tool.id));
    expect(baselineIds.size).toBe(RESIDENT_LEVEL1_TOOL_IDS.length);
    const residentSet = new Set(RESIDENT_LEVEL1_TOOL_IDS);
    for (const pinnedId of ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS) {
      expect(baselineIds.has(pinnedId)).toBe(residentSet.has(pinnedId));
    }
    expect(baselineIds.has('end_methodology')).toBe(false);
    const surface = buildProgressiveMcpToolSurface(allTools, { sessionId: 'sess-p1-baseline' });
    expect(surface.withinBudget).toBe(true);

    // Active skill with allowedTools: auto-pins allowedTools + end_methodology + skill_resource_list + skill_resource_read.
    const withAllowed = resolveDialogueProgressiveTools({
      sessionId: 'sess-p1-active',
      tools: allTools,
      activeSkillAllowedTools: ['scene_graph_update'],
      activeSkillActive: true,
    });
    const withAllowedIds = new Set(withAllowed.tools.map((tool) => tool.id));
    expect(withAllowedIds.has('scene_graph_update')).toBe(true);
    for (const pinnedId of ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS) {
      expect(withAllowedIds.has(pinnedId), `must auto-pin ${pinnedId}`).toBe(true);
    }

    // Active skill without allowedTools (e.g. cold-start-backbone): still auto-pins end_methodology + skill_resource_*.
    const withoutAllowed = resolveDialogueProgressiveTools({
      sessionId: 'sess-p1-no-allowlist',
      tools: allTools,
      activeSkillActive: true,
    });
    const withoutAllowedIds = new Set(withoutAllowed.tools.map((tool) => tool.id));
    for (const pinnedId of ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS) {
      expect(
        withoutAllowedIds.has(pinnedId),
        `must auto-pin ${pinnedId} even without allowedTools`,
      ).toBe(true);
    }
  });

  it('P1-2: all bundled skills keep description.length <= 200 and appliesTo.length <= 200 (never truncated by METHODOLOGY_SEGMENT_FIELD_CAP)', async () => {
    const skillDirs = listBundledSkillDirs();
    expect(skillDirs.length).toBeGreaterThanOrEqual(16);

    for (const dirName of skillDirs) {
      const loaded = await loadSkillFromDir(path.join(BUNDLED_SKILLS_ROOT, dirName), 'bundled');
      expect(loaded.kind, `${dirName} must load`).toBe('loaded');
      if (loaded.kind !== 'loaded') continue;

      const description = loaded.skill.description ?? '';
      const appliesTo = loaded.skill.appliesTo ?? '';
      expect(
        description.length,
        `${dirName} description (${description.length} chars) exceeds 200-char cap`,
      ).toBeLessThanOrEqual(200);
      expect(
        appliesTo.length,
        `${dirName} appliesTo (${appliesTo.length} chars) exceeds 200-char cap`,
      ).toBeLessThanOrEqual(200);

      if (dirName === 'character-naming') {
        expect(description.length).toBeLessThanOrEqual(185);
        expect(appliesTo.length).toBeLessThanOrEqual(185);
        expect(description).toContain('namingProfile');
        expect(description).toContain('防撞名');
        expect(description).toContain('绝不等作者提醒');
      }
      if (dirName === 'character-craft-architect') {
        expect(description.length).toBeGreaterThan(20);
        expect(appliesTo.length).toBeGreaterThan(20);
        expect(description).toContain('三层剥洋葱');
        expect(description).toContain('三锚点白描');
      }
    }
  });

  it('P0-1: all retrieval tool mode examples in the 4 overlay skills (SKILL.md + references/*.md) use only valid whitelisted modes and contain zero voice.catchphrases residue', () => {
    const allowedModesByTool: Readonly<Record<string, ReadonlySet<string>>> = {
      recall_story: new Set<string>(RECALL_STORY_MODES),
      read_chapters: new Set<string>(READ_CHAPTERS_MODES),
      inspect_world: new Set<string>(INSPECT_WORLD_MODES),
      inspect_plot: new Set<string>(INSPECT_PLOT_MODES),
      inspect_atlas: new Set<string>(INSPECT_ATLAS_MODES),
      search_craft: new Set<string>(SEARCH_CRAFT_MODES),
    };
    const targetSkills = [
      'character-naming',
      'narrative-depth-architect',
      'scene-storycraft-director',
      'character-craft-architect',
    ] as const;

    const toolModeCallRe =
      /\b(recall_story|read_chapters|inspect_world|inspect_plot|inspect_atlas|search_craft)\s*\(\s*(?:\{[^})]*?)?\bmode\s*[:=]\s*["']([a-zA-Z0-9_-]+)["']/g;

    let inspectedCallCount = 0;
    const violations: string[] = [];
    const catchphrasesViolations: string[] = [];

    for (const skillName of targetSkills) {
      const skillDir = path.join(BUNDLED_SKILLS_ROOT, skillName);
      const mdFiles = [path.join(skillDir, 'SKILL.md')];
      const refsDir = path.join(skillDir, 'references');
      if (existsSync(refsDir)) {
        for (const entry of readdirSync(refsDir).sort()) {
          if (entry.toLowerCase().endsWith('.md')) {
            mdFiles.push(path.join(refsDir, entry));
          }
        }
      }

      for (const filePath of mdFiles) {
        const raw = readFileSync(filePath, 'utf-8');
        if (raw.includes('voice.catchphrases')) {
          catchphrasesViolations.push(path.relative(BUNDLED_SKILLS_ROOT, filePath));
        }
        for (const match of raw.matchAll(toolModeCallRe)) {
          const toolId = match[1]!;
          const mode = match[2]!;
          inspectedCallCount += 1;
          const allowed = allowedModesByTool[toolId];
          if (!allowed || !allowed.has(mode)) {
            violations.push(
              `${path.relative(BUNDLED_SKILLS_ROOT, filePath)} -> ${toolId}(mode="${mode}")`,
            );
          }
        }
      }
    }

    expect(inspectedCallCount).toBeGreaterThanOrEqual(12);
    expect(violations).toEqual([]);
    expect(catchphrasesViolations).toEqual([]);

    const macroSkillRaw = readFileSync(
      path.join(BUNDLED_SKILLS_ROOT, 'narrative-depth-architect', 'SKILL.md'),
      'utf-8',
    );
    expect(macroSkillRaw).toContain('inspect_world({ mode: "bundle" })');
    expect(macroSkillRaw).not.toContain('inspect_world({ mode: "overview" })');
    expect(macroSkillRaw).toContain('inspect_plot({ mode: "outline" })');
    expect(macroSkillRaw).toContain('inspect_plot({ mode: "promise" })');
  });
});

describe('Non-methodology single-turn auto-clear & mid-turn exit/pinning (P0-3 / P1 runtime)', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-skill-policy-proj-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-skill-policy-home-'));
    vi.doMock('node:os', async () => {
      const actual = await vi.importActual<typeof import('node:os')>('node:os');
      return {
        ...actual,
        default: { ...actual.default, homedir: () => homePath },
        homedir: () => homePath,
      };
    });
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function bootRuntime(generate: any) {
    const catalog = await import('../src/skill/catalog');
    catalog.setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    const { registerBuiltinTools: reg } = await import('../src/tool/builtin');
    const { registry: regSingleton } = await import('../src/tool/registry');
    const activeSkillMod = await import('../src/runtime/activeSkillState');
    regSingleton.__clearForTest();
    reg();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    return {
      runtime: createWorkflowRuntime({ generate }),
      readLatestActiveSkill: activeSkillMod.readLatestActiveSkillMetadata,
    };
  }

  it('P0-3a + P1: search-boost-fast stays active during Turn 1 (with auto-pinned resource/exit tools & 6 facades), auto-clears after Turn 1 so Turn 2 restores normal execution tools', async () => {
    const seenToolsPerCall: string[][] = [];
    let callIndex = 0;
    const generate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        tools: Array<{ id: string }>,
        _abort?: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck' || opts?.taskType === 'methodology-judge') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        seenToolsPerCall.push(tools.map((t) => t.id));
        const idx = callIndex;
        callIndex += 1;
        if (idx === 0) {
          // Turn 1 Step 1: load search-boost-fast via skill tool.
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              { id: 'c1', name: 'skill', arguments: JSON.stringify({ name: 'search-boost-fast' }) },
            ],
          };
        }
        if (idx === 1) {
          // Turn 1 Step 2: finish turn without calling end_methodology.
          return { content: '检索已完成。', finishReason: 'stop' as const };
        }
        // Turn 2: normal execution turn.
        return { content: '已恢复正常写作模式。', finishReason: 'stop' as const };
      },
    );

    const { runtime, readLatestActiveSkill } = await bootRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    await runtime.sendMessage({
      sessionId: session.id,
      content: '查一下明代锦衣卫官制',
      abortSignal: new AbortController().signal,
    });

    // Immediately after Turn 1 completes, non-methodology active skill is auto-cleared.
    expect(readLatestActiveSkill(session.messages)).toBeUndefined();

    // Turn 1 Step 1 (before loading skill): end_methodology is NOT pinned; skill_resource_* stay L1 resident (P1-4/P1-9).
    expect(seenToolsPerCall[0]).not.toContain('end_methodology');
    expect(seenToolsPerCall[0]).toContain('skill_resource_list');
    expect(seenToolsPerCall[0]).toContain('skill_resource_read');

    // Turn 1 Step 2 (mid-turn while search-boost-fast is active):
    // - allowed-tools + auto-pinned tools + 6 unified readonly facades are visible;
    // - write tools (e.g. write_chapter) are hidden due to allowed-tools & readonly policy.
    const step2Tools = new Set(seenToolsPerCall[1] ?? []);
    expect(step2Tools.has('dispatch_researcher')).toBe(true);
    expect(step2Tools.has('present_result')).toBe(true);
    // Wave 11: non-methodology single-turn skills do NOT inject end_methodology (avoids ACP rebuild).
    expect(step2Tools.has('end_methodology')).toBe(false);
    expect(step2Tools.has('skill_resource_list')).toBe(true);
    expect(step2Tools.has('skill_resource_read')).toBe(true);
    for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(step2Tools.has(facadeId), `Step 2 must keep ${facadeId}`).toBe(true);
    }
    expect(step2Tools.has('write_chapter')).toBe(false);

    // Turn 2: normal writing tools are restored and end_methodology is hidden again.
    await runtime.sendMessage({
      sessionId: session.id,
      content: '现在开始写第一章',
      abortSignal: new AbortController().signal,
    });
    const turn2Tools = new Set(seenToolsPerCall[2] ?? []);
    expect(turn2Tools.has('write_chapter')).toBe(true);
    expect(turn2Tools.has('end_methodology')).toBe(false);
  });

  it('P0-3a: non-methodology skill is also cleared when Turn 1 fails with an error or aborts', async () => {
    const seenToolsPerCall: string[][] = [];
    let callIndex = 0;
    const generate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        tools: Array<{ id: string }>,
        _abort?: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck' || opts?.taskType === 'methodology-judge') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        seenToolsPerCall.push(tools.map((t) => t.id));
        const idx = callIndex;
        callIndex += 1;
        if (idx === 0) {
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              { id: 'c1', name: 'skill', arguments: JSON.stringify({ name: 'search-boost-fast' }) },
            ],
          };
        }
        if (idx === 1) {
          throw new Error('simulated provider network failure');
        }
        return { content: '恢复后正常执行。', finishReason: 'stop' as const };
      },
    );

    const { runtime, readLatestActiveSkill } = await bootRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    await expect(
      runtime.sendMessage({
        sessionId: session.id,
        content: '查一下资料',
        abortSignal: new AbortController().signal,
      }),
    ).rejects.toThrow(/simulated provider network failure/);

    // Even after turn error, search-boost-fast is cleared so the session is NOT permanently locked.
    expect(readLatestActiveSkill(session.messages)).toBeUndefined();

    // Subsequent turn restores normal execution tools.
    await runtime.sendMessage({
      sessionId: session.id,
      content: '继续写正文',
      abortSignal: new AbortController().signal,
    });
    expect(seenToolsPerCall[2]).toContain('write_chapter');
    expect(seenToolsPerCall[2]).not.toContain('end_methodology');
  });

  it('P0-3b / Wave 11: explicit end_methodology exits a methodology skill mid-turn and immediately restores normal tools on the next step', async () => {
    const seenToolsPerCall: string[][] = [];
    let callIndex = 0;
    const generate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        tools: Array<{ id: string }>,
        _abort?: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck' || opts?.taskType === 'methodology-judge') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        seenToolsPerCall.push(tools.map((t) => t.id));
        const idx = callIndex;
        callIndex += 1;
        if (idx === 0) {
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              { id: 'c1', name: 'skill', arguments: JSON.stringify({ name: 'six-step-method' }) },
            ],
          };
        }
        if (idx === 1) {
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'c2',
                name: 'end_methodology',
                arguments: JSON.stringify({ summary: '方法论取消，切回正文' }),
              },
            ],
          };
        }
        return { content: '已退出方法论并恢复正常工具面。', finishReason: 'stop' as const };
      },
    );

    const { runtime } = await bootRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    await runtime.sendMessage({
      sessionId: session.id,
      content: '先试试六步法然后退出',
      abortSignal: new AbortController().signal,
    });

    // Step 2: restricted by six-step-method (no write_chapter, has end_methodology because kind === 'methodology').
    expect(seenToolsPerCall[1]).not.toContain('write_chapter');
    expect(seenToolsPerCall[1]).toContain('end_methodology');

    // Step 3 (same turn, immediately after end_methodology): normal execution tools restored!
    expect(seenToolsPerCall[2]).toContain('write_chapter');
    expect(seenToolsPerCall[2]).not.toContain('end_methodology');
  });

  it('re-entry regression: after Turn 1 clears search-boost-fast, Turn 2 re-activating search-boost-fast and Turn 3 switching to six-step-method on the same session both work cleanly', async () => {
    const seenToolsPerCall: string[][] = [];
    let callIndex = 0;
    const generate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        tools: Array<{ id: string }>,
        _abort?: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck' || opts?.taskType === 'methodology-judge') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        seenToolsPerCall.push(tools.map((t) => t.id));
        const idx = callIndex;
        callIndex += 1;
        if (idx === 0) {
          // Turn 1 Step 1: activate search-boost-fast.
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 't1-skill',
                name: 'skill',
                arguments: JSON.stringify({ name: 'search-boost-fast' }),
              },
            ],
          };
        }
        if (idx === 1) {
          return { content: '第一轮查证完成。', finishReason: 'stop' as const };
        }
        if (idx === 2) {
          // Turn 2 Step 1: re-activate search-boost-fast on the SAME session.
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 't2-skill',
                name: 'skill',
                arguments: JSON.stringify({ name: 'search-boost-fast' }),
              },
            ],
          };
        }
        if (idx === 3) {
          return { content: '第二轮再次查证完成。', finishReason: 'stop' as const };
        }
        if (idx === 4) {
          // Turn 3 Step 1: switch to six-step-method (methodology) on the SAME session.
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 't3-skill',
                name: 'skill',
                arguments: JSON.stringify({ name: 'six-step-method' }),
              },
            ],
          };
        }
        if (idx === 5) {
          // Turn 3 Step 2: finish turn (ask_author skipped here -> nudge may run or stop cleanly).
          return { content: '六步法已激活。', finishReason: 'stop' as const };
        }
        return { content: '六步法提问就绪。', finishReason: 'stop' as const };
      },
    );

    const { runtime, readLatestActiveSkill } = await bootRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    // Turn 1: activate search-boost-fast -> auto-cleared at end of Turn 1.
    await runtime.sendMessage({
      sessionId: session.id,
      content: '第一轮查资料',
      abortSignal: new AbortController().signal,
    });
    expect(readLatestActiveSkill(session.messages)).toBeUndefined();
    expect(seenToolsPerCall[1]).not.toContain('write_chapter');
    expect(seenToolsPerCall[1]).toContain('dispatch_researcher');

    // Turn 2: re-activate search-boost-fast on the SAME session -> MUST NOT be swallowed by Turn 1 WeakMap entry.
    await runtime.sendMessage({
      sessionId: session.id,
      content: '第二轮再查一次资料',
      abortSignal: new AbortController().signal,
    });
    expect(seenToolsPerCall[2]).toContain('write_chapter');
    expect(seenToolsPerCall[3]).not.toContain('write_chapter');
    expect(seenToolsPerCall[3]).toContain('dispatch_researcher');
    expect(seenToolsPerCall[3]).not.toContain('end_methodology');
    expect(readLatestActiveSkill(session.messages)).toBeUndefined();

    // Turn 3: activate six-step-method (methodology) on the SAME session -> activates mid-turn AND persists after Turn 3.
    await runtime.sendMessage({
      sessionId: session.id,
      content: '第三轮走六步法设计场景',
      abortSignal: new AbortController().signal,
    });
    expect(seenToolsPerCall[5]).toContain('scene_graph_update');
    expect(seenToolsPerCall[5]).toContain('creative_brief_update');
    expect(seenToolsPerCall[5]).toContain('end_methodology');
    expect(seenToolsPerCall[5]).not.toContain('write_chapter');
    expect(readLatestActiveSkill(session.messages)).toMatchObject({
      name: 'six-step-method',
      kind: 'methodology',
    });
  });

  it('multi-skill seamless switching: Methodology A -> direct switch to Methodology B (no end_methodology) exposes B tools & retracts A tools immediately, and blocks concurrent [skill(B), writeTool] from leaking A Q&A count', async () => {
    const seenToolsPerCall: string[][] = [];
    let callIndex = 0;
    const generate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        tools: Array<{ id: string }>,
        _abort?: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck' || opts?.taskType === 'methodology-judge') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        seenToolsPerCall.push(tools.map((t) => t.id));
        const idx = callIndex;
        callIndex += 1;
        if (idx === 0) {
          // Turn 1 Step 1: activate six-step-method (A).
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'a-load',
                name: 'skill',
                arguments: JSON.stringify({ name: 'six-step-method' }),
              },
            ],
          };
        }
        if (idx === 1) {
          // Turn 1 Step 2: stop cleanly after loading A.
          return { content: '六步法已开启。', finishReason: 'stop' as const };
        }
        if (idx === 2) {
          // Turn 2 Step 1 (nudge or next turn): switch directly from A to desire-emotion-method (B) WITHOUT end_methodology,
          // and attempt concurrent writeTool (`asset_cards_update`) in the same batch to verify A's answered count never leaks to B.
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'b-load',
                name: 'skill',
                arguments: JSON.stringify({ name: 'desire-emotion-method' }),
              },
              {
                id: 'b-premature-write',
                name: 'asset_cards_update',
                arguments: JSON.stringify({ actions: [] }),
              },
            ],
          };
        }
        if (idx === 3) {
          // Turn 2 Step 2: inspect visible tools right after switching to B.
          return { content: '已直接切入角色欲望方法论。', finishReason: 'stop' as const };
        }
        return { content: '继续。', finishReason: 'stop' as const };
      },
    );

    const { runtime, readLatestActiveSkill } = await bootRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    // Seed Turn 1: activate six-step-method and record 1 answered ask_author for A.
    await runtime.sendMessage({
      sessionId: session.id,
      content: '先用六步法设计场景',
      abortSignal: new AbortController().signal,
    });
    // Record an answered ask_author under A so A has answeredAskAuthorCount = 1 before switching to B.
    session.messages.push(
      {
        id: 'asst-a-ask',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'ask-a-1',
            name: 'ask_author',
            arguments: JSON.stringify({ question: '场景时间点？' }),
          },
        ],
        createdAt: Date.now(),
      },
      {
        id: 'tool-a-ask',
        role: 'tool',
        content: '作者选择了候选 0',
        toolResults: [
          {
            toolCallId: 'ask-a-1',
            toolName: 'ask_author',
            output: '作者选择了候选 0',
            metadata: { authorAnswer: { kind: 'candidate', index: 0, text: '子夜' } },
          },
        ],
        createdAt: Date.now(),
      },
    );
    // Reset callIndex to 2 for Turn 2 in case methodology nudge ran on Turn 1.
    callIndex = 2;
    const preTurn2Calls = seenToolsPerCall.length;

    await runtime.sendMessage({
      sessionId: session.id,
      content: '改用角色欲望与情绪方法论深化主角',
      abortSignal: new AbortController().signal,
    });

    // Step after switching to B: B's allowed-tools are immediately visible and A's tool is retracted!
    const afterSwitchTools = new Set(seenToolsPerCall[preTurn2Calls + 1] ?? []);
    expect(afterSwitchTools.has('asset_cards_update')).toBe(true);
    expect(afterSwitchTools.has('growth_curve_update')).toBe(true);
    expect(afterSwitchTools.has('end_methodology')).toBe(true);
    expect(afterSwitchTools.has('scene_graph_update')).toBe(false);

    // Concurrent `[skill(B), asset_cards_update]` must be blocked by first-question gate (no A count leak!).
    const prematureWriteResult = session.messages
      .filter((m) => m.role === 'tool')
      .flatMap((m) => m.toolResults ?? [])
      .find((tr) => tr.toolCallId === 'b-premature-write');
    expect(prematureWriteResult?.output).toContain('方法论提问回路未开始');

    expect(readLatestActiveSkill(session.messages)).toMatchObject({
      name: 'desire-emotion-method',
      kind: 'methodology',
      produces: 'character-design',
    });
  });

  it('dual-layer overlay restoration: Methodology A -> temporary search-boost-fast (B1 -> B2) -> restores A (tools & Q&A intact) -> final end_methodology cleanly exits A', async () => {
    const seenToolsPerCall: string[][] = [];
    let phase = 'turn1';
    const generate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        tools: Array<{ id: string }>,
        _abort?: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck' || opts?.taskType === 'methodology-judge') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        seenToolsPerCall.push(tools.map((t) => t.id));
        if (phase === 'turn1') {
          phase = 'turn1-done';
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'load-a',
                name: 'skill',
                arguments: JSON.stringify({ name: 'six-step-method' }),
              },
            ],
          };
        }
        if (phase === 'turn1-done') {
          return { content: '六步法已激活。', finishReason: 'stop' as const };
        }
        if (phase === 'turn2-b1') {
          phase = 'turn2-b2';
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'load-b1',
                name: 'skill',
                arguments: JSON.stringify({ name: 'search-boost-fast' }),
              },
            ],
          };
        }
        if (phase === 'turn2-b2') {
          phase = 'turn2-done';
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'load-b2',
                name: 'skill',
                arguments: JSON.stringify({ name: 'search-boost-complex' }),
              },
            ],
          };
        }
        if (phase === 'turn2-done') {
          return { content: '临时两段调研已完成。', finishReason: 'stop' as const };
        }
        if (phase === 'turn3-end-a') {
          phase = 'turn3-done';
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'end-a',
                name: 'end_methodology',
                arguments: JSON.stringify({ summary: '完成六步法' }),
              },
            ],
          };
        }
        return { content: '已退出六步法回到常规写作。', finishReason: 'stop' as const };
      },
    );

    const { runtime, readLatestActiveSkill } = await bootRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    // Turn 1: activate Methodology A (six-step-method) + seed 1 answered ask_author.
    await runtime.sendMessage({
      sessionId: session.id,
      content: '启动六步法',
      abortSignal: new AbortController().signal,
    });
    session.messages.push(
      {
        id: 'asst-a-q',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'ask-a-q1', name: 'ask_author', arguments: '{}' }],
        createdAt: Date.now(),
      },
      {
        id: 'tool-a-q',
        role: 'tool',
        content: '已答',
        toolResults: [
          {
            toolCallId: 'ask-a-q1',
            toolName: 'ask_author',
            output: '已答',
            metadata: { authorAnswer: { kind: 'write', text: '拍卖倒计时' } },
          },
        ],
        createdAt: Date.now(),
      },
    );
    expect(readLatestActiveSkill(session.messages)).toMatchObject({
      name: 'six-step-method',
      kind: 'methodology',
    });

    // Turn 2: call B1 (search-boost-fast) then B2 (search-boost-complex) during active A.
    phase = 'turn2-b1';
    const turn2StartIdx = seenToolsPerCall.length;
    await runtime.sendMessage({
      sessionId: session.id,
      content: '顺手查下明代拍卖规矩',
      abortSignal: new AbortController().signal,
    });

    // While B1 & B2 were active inside Turn 2, dispatch_researcher was exposed and scene_graph_update was hidden.
    expect(seenToolsPerCall[turn2StartIdx + 1]).toContain('dispatch_researcher');
    expect(seenToolsPerCall[turn2StartIdx + 1]).not.toContain('scene_graph_update');
    expect(seenToolsPerCall[turn2StartIdx + 2]).toContain('dispatch_researcher');
    expect(seenToolsPerCall[turn2StartIdx + 2]).not.toContain('scene_graph_update');

    // After Turn 2 completes, B2 auto-clears and underlying Methodology A is AUTOMATICALLY restored!
    expect(readLatestActiveSkill(session.messages)).toMatchObject({
      name: 'six-step-method',
      kind: 'methodology',
      produces: 'scene-design',
    });

    // Turn 3: enters with A restored (scene_graph_update visible), then calls end_methodology to exit A completely.
    phase = 'turn3-end-a';
    const turn3StartIdx = seenToolsPerCall.length;
    await runtime.sendMessage({
      sessionId: session.id,
      content: '六步法结束，回到常规写作',
      abortSignal: new AbortController().signal,
    });
    expect(seenToolsPerCall[turn3StartIdx]).toContain('scene_graph_update');
    expect(seenToolsPerCall[turn3StartIdx]).toContain('end_methodology');
    // Immediately after end_methodology in Turn 3 Step 2, write_chapter is restored and end_methodology hidden!
    expect(seenToolsPerCall[turn3StartIdx + 1]).toContain('write_chapter');
    expect(seenToolsPerCall[turn3StartIdx + 1]).not.toContain('end_methodology');
    expect(readLatestActiveSkill(session.messages)).toBeUndefined();
  });
});
