import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  INSPECT_ATLAS_MODES,
  INSPECT_PLOT_MODES,
  INSPECT_WORLD_MODES,
  LEGACY_SCATTERED_READ_TOOL_IDS,
  READ_CHAPTERS_MODES,
  RECALL_STORY_MODES,
  SEARCH_CRAFT_MODES,
} from '@closure/shared-contracts';
import { parseSkillFile } from '../src/skill/loader';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AGENT_ROOT = path.resolve(__dirname, '..');
const PROMPTS_ROOT = path.join(AGENT_ROOT, 'prompts');
const BUNDLED_SKILLS_ROOT = path.resolve(AGENT_ROOT, '../client/shell/resources/skills');

const ALLOWED_MODES_BY_FACADE: Readonly<Record<string, ReadonlySet<string>>> = {
  recall_story: new Set<string>(RECALL_STORY_MODES),
  read_chapters: new Set<string>(READ_CHAPTERS_MODES),
  inspect_world: new Set<string>(INSPECT_WORLD_MODES),
  inspect_plot: new Set<string>(INSPECT_PLOT_MODES),
  inspect_atlas: new Set<string>(INSPECT_ATLAS_MODES),
  search_craft: new Set<string>(SEARCH_CRAFT_MODES),
};

const STRICT_LEGACY_TOOL_IDS = LEGACY_SCATTERED_READ_TOOL_IDS.filter((id) => id !== 'search');
const STRICT_LEGACY_TOOL_RE = new RegExp(`\\b(${STRICT_LEGACY_TOOL_IDS.join('|')})\\b`, 'g');
// Bare `search` can appear in English prose or `mode="search"`; flag only explicit tool invocations / backtick tool refs.
const BARE_SEARCH_TOOL_RE = /(?:`search`|(?<![a-zA-Z0-9_.-])search\s*\()/g;

const FACADE_MODE_CALL_RE =
  /\b(recall_story|read_chapters|inspect_world|inspect_plot|inspect_atlas|search_craft)\s*\(\s*(?:\{[^})]*?|[^)\n]*?)\bmode\s*[:=]\s*["']([a-zA-Z0-9_-]+)["']/g;

const ILLEGAL_SEARCH_CRAFT_KIND_RE = /\bsearch_craft\s*\([^)\n]*\bkind\s*[:=]\s*["']?craft["']?/g;

function walkFilesByExt(rootDir: string, ext: string): string[] {
  const results: string[] = [];
  if (!existsSync(rootDir)) return results;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function collectLegacyToolViolations(content: string, relLabel: string): string[] {
  const violations: string[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    for (const match of line.matchAll(STRICT_LEGACY_TOOL_RE)) {
      violations.push(`${relLabel}:${i + 1} -> retired Wave 6 read tool "${match[1]}"`);
    }
    for (const match of line.matchAll(BARE_SEARCH_TOOL_RE)) {
      violations.push(`${relLabel}:${i + 1} -> retired Wave 6 read tool ${match[0]}`);
    }
  }
  return violations;
}

describe('Wave 10 Prompt / Skill / Tool Contract Static Lint (<3s)', () => {
  it('1. zero retired Wave 6 scattered read tool names across all skills/**/*.md and prompts/*.yaml', () => {
    const skillMdFiles = walkFilesByExt(BUNDLED_SKILLS_ROOT, '.md');
    const promptYamlFiles = walkFilesByExt(PROMPTS_ROOT, '.yaml');

    expect(skillMdFiles.length).toBeGreaterThanOrEqual(20);
    expect(promptYamlFiles.length).toBeGreaterThanOrEqual(30);

    const violations: string[] = [];
    for (const filePath of skillMdFiles) {
      const rel = `skills/${path.relative(BUNDLED_SKILLS_ROOT, filePath).replace(/\\/g, '/')}`;
      violations.push(...collectLegacyToolViolations(readFileSync(filePath, 'utf-8'), rel));
    }
    for (const filePath of promptYamlFiles) {
      const rel = `prompts/${path.relative(PROMPTS_ROOT, filePath).replace(/\\/g, '/')}`;
      violations.push(...collectLegacyToolViolations(readFileSync(filePath, 'utf-8'), rel));
    }

    expect(violations).toEqual([]);
  });

  it('2. all unified retrieval facade mode examples in skills/**/*.md and prompts/*.yaml are strictly whitelisted (and zero search_craft kind=craft)', () => {
    const allFiles: Array<{ filePath: string; rel: string }> = [
      ...walkFilesByExt(BUNDLED_SKILLS_ROOT, '.md').map((filePath) => ({
        filePath,
        rel: `skills/${path.relative(BUNDLED_SKILLS_ROOT, filePath).replace(/\\/g, '/')}`,
      })),
      ...walkFilesByExt(PROMPTS_ROOT, '.yaml').map((filePath) => ({
        filePath,
        rel: `prompts/${path.relative(PROMPTS_ROOT, filePath).replace(/\\/g, '/')}`,
      })),
    ];

    let inspectedModeCalls = 0;
    const modeViolations: string[] = [];
    const illegalParamViolations: string[] = [];

    for (const { filePath, rel } of allFiles) {
      const raw = readFileSync(filePath, 'utf-8');
      for (const match of raw.matchAll(FACADE_MODE_CALL_RE)) {
        const toolId = match[1]!;
        const mode = match[2]!;
        inspectedModeCalls += 1;
        const allowed = ALLOWED_MODES_BY_FACADE[toolId];
        if (!allowed || !allowed.has(mode)) {
          modeViolations.push(`${rel} -> ${toolId}(mode="${mode}")`);
        }
      }
      for (const match of raw.matchAll(ILLEGAL_SEARCH_CRAFT_KIND_RE)) {
        illegalParamViolations.push(`${rel} -> ${match[0]}`);
      }
    }

    expect(inspectedModeCalls).toBeGreaterThanOrEqual(20);
    expect(modeViolations).toEqual([]);
    expect(illegalParamViolations).toEqual([]);
  });

  it('3. all >= 16 bundled skills satisfy description.length <= 200, appliesTo.length <= 200, and zero voice.catchphrases residue across all skills & prompts', () => {
    const skillDirs = readdirSync(BUNDLED_SKILLS_ROOT, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && existsSync(path.join(BUNDLED_SKILLS_ROOT, entry.name, 'SKILL.md')),
      )
      .map((entry) => entry.name)
      .sort();

    expect(skillDirs.length).toBeGreaterThanOrEqual(16);

    const lengthViolations: string[] = [];
    for (const dirName of skillDirs) {
      const skillPath = path.join(BUNDLED_SKILLS_ROOT, dirName, 'SKILL.md');
      const parsed = parseSkillFile(readFileSync(skillPath, 'utf-8'), skillPath);
      expect(parsed, `${dirName}/SKILL.md must parse cleanly`).not.toBeNull();
      if (!parsed) continue;

      const description = parsed.description ?? '';
      const appliesTo = parsed.appliesTo ?? '';
      if (description.length > 200) {
        lengthViolations.push(`${dirName} description (${description.length} > 200)`);
      }
      if (appliesTo.length > 200) {
        lengthViolations.push(`${dirName} appliesTo (${appliesTo.length} > 200)`);
      }
    }
    expect(lengthViolations).toEqual([]);

    const catchphraseViolations: string[] = [];
    for (const filePath of walkFilesByExt(BUNDLED_SKILLS_ROOT, '.md')) {
      if (readFileSync(filePath, 'utf-8').includes('voice.catchphrases')) {
        catchphraseViolations.push(
          `skills/${path.relative(BUNDLED_SKILLS_ROOT, filePath).replace(/\\/g, '/')}`,
        );
      }
    }
    for (const filePath of walkFilesByExt(PROMPTS_ROOT, '.yaml')) {
      if (readFileSync(filePath, 'utf-8').includes('voice.catchphrases')) {
        catchphraseViolations.push(
          `prompts/${path.relative(PROMPTS_ROOT, filePath).replace(/\\/g, '/')}`,
        );
      }
    }
    expect(catchphraseViolations).toEqual([]);
  });

  it('4. public builtin tool descriptions contain zero retired Wave 6 scattered read tool names', () => {
    registry.__clearForTest();
    registerBuiltinTools();

    const violations: string[] = [];
    for (const tool of registry.all()) {
      for (const match of tool.description.matchAll(STRICT_LEGACY_TOOL_RE)) {
        violations.push(`tool:${tool.id}.description -> retired "${match[1]}"`);
      }
    }
    expect(violations).toEqual([]);
  });
});
