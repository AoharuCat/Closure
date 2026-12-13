import { existsSync } from 'node:fs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import type { NormalizedSkill } from './types';
import { parseSkillFile } from './loader';
import { loadDirectorySkill } from './runtime/directoryAdapter';
import { loadManifestSkill } from './runtime/manifestAdapter';
import {
  SKILL_PROMPT_DESC_LIMIT,
  scanSkillOrProfileContent,
  truncateSkillPromptDescription,
  type SkillSecurityFinding,
} from './skillSecurityGuard';
import { warnSkillDiagnosticOnce } from './warnOnce';

type SkillSource = NonNullable<NormalizedSkill['source']>;

/**
 * Outcome of attempting to load a single skill directory.
 * - `loaded`: a usable skill — should be listed in the prompt AND registered for execution.
 * - `blocked`: quarantined by Hermes static security guard (never injected into prompt).
 * - `skipped`: the directory contains no recognizable skill entry.
 */
export type LoadSkillOutcome =
  | { kind: 'loaded'; skill: NormalizedSkill }
  | { kind: 'blocked'; skillName?: string; reason?: string; findings?: SkillSecurityFinding[] }
  | { kind: 'skipped' };

function parseLearnedFrontmatterFlag(rawMarkdown: string): boolean {
  const clean = rawMarkdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!clean.startsWith('---\n')) return false;
  const endIdx = clean.indexOf('\n---', 3);
  if (endIdx < 0) return false;
  const fmBlock = clean.slice(4, endIdx);
  return /^[ \t]*learned[ \t]*:[ \t]*true[ \t]*(?:#.*)?$/im.test(fmBlock);
}

function finalizeLoadedSkill(
  skill: NormalizedSkill,
  source?: SkillSource,
  learnedOverride?: boolean,
): LoadSkillOutcome {
  const tagged: NormalizedSkill = {
    ...skill,
    ...(source ? { source } : {}),
    ...(learnedOverride === true ? { learned: true } : {}),
  };

  // 1. P2-2: Run Hermes tiered static security scan FIRST on the UNTRUNCATED metadata & raw source
  // so malicious payloads tucked past `SKILL_PROMPT_DESC_LIMIT` or inside `appliesTo`/`produces` cannot slip past!
  const scanPayload = [
    tagged.description ?? '',
    tagged.appliesTo ?? '',
    tagged.produces ?? '',
    tagged.rawSource ?? tagged.prompt,
  ]
    .filter(Boolean)
    .join('\n\n');
  const scan = scanSkillOrProfileContent(scanPayload, {
    name: tagged.name,
    source: tagged.source,
    path: tagged.entryPath,
    isBundledOfficial: tagged.source === 'bundled',
  });

  tagged.securityVerdict = scan.verdict;
  if (scan.findings.length > 0) {
    tagged.securityFindings = [...scan.findings];
  }

  if (scan.verdict === 'blocked') {
    const reason = scan.blockedReasons.join('; ');
    warnSkillDiagnosticOnce(
      `security-blocked:${tagged.name}:${tagged.entryPath}`,
      { skill: tagged.name, source: tagged.source, location: tagged.location, reason },
      'skill loader: quarantined custom skill blocked by Hermes static security guard',
    );
    return {
      kind: 'blocked',
      skillName: tagged.name,
      reason,
      findings: [...scan.findings],
    };
  }

  if (scan.verdict === 'warn') {
    warnSkillDiagnosticOnce(
      `security-warn:${tagged.name}:${tagged.entryPath}`,
      { skill: tagged.name, source: tagged.source, warnings: scan.warnings },
      'skill loader: custom skill triggered Hermes static security warning',
    );
  }

  // 2. Enforce SKILL_PROMPT_DESC_LIMIT on frontmatter index description AFTER security scan passes
  const descClamp = truncateSkillPromptDescription(tagged.description, SKILL_PROMPT_DESC_LIMIT);
  if (descClamp.text !== undefined) {
    tagged.description = descClamp.text;
  }
  if (descClamp.truncated) {
    tagged.descriptionTruncated = true;
  }

  return { kind: 'loaded', skill: tagged };
}

/**
 * Single source of truth for loading a skill from a directory.
 *
 * Both the prompt-listing path (`discoverSkills`) and the execution-registration
 * path (`loadProjectSkills`) call this, so "what is listed" always equals "what is
 * registered / invokable". The loader chain mirrors what execution needs:
 *   1. standard directory skill (SKILL.md + references/scripts/assets)
 *   2. manifest skill (skill.json)
 *   3. bare SKILL.md fallback (prompt-only skill)
 */
export async function loadSkillFromDir(
  entryDir: string,
  source?: SkillSource,
): Promise<LoadSkillOutcome> {
  // 1. standard directory skill
  try {
    const skill = await loadDirectorySkill(entryDir);
    let isLearned = skill.learned === true;
    if (
      !isLearned &&
      skill.entryPath.toLowerCase().endsWith('.md') &&
      existsSync(skill.entryPath)
    ) {
      try {
        const rawEntry = await readFile(skill.entryPath, 'utf-8');
        isLearned = parseLearnedFrontmatterFlag(rawEntry);
      } catch {
        // Ignore unreadable entry during optional learned flag check.
      }
    }
    return finalizeLoadedSkill(skill, source, isLearned ? true : undefined);
  } catch {
    // Fall through.
  }

  // 2. manifest skill
  try {
    const skill = await loadManifestSkill(path.join(entryDir, 'skill.json'));
    return finalizeLoadedSkill(skill, source, skill.learned === true ? true : undefined);
  } catch {
    // Fall through.
  }

  // 3. bare SKILL.md fallback — prompt-only skill (no compiled workflow).
  const skillMd = path.join(entryDir, 'SKILL.md');
  if (existsSync(skillMd)) {
    try {
      const raw = await readFile(skillMd, 'utf-8');
      const parsed = parseSkillFile(raw, skillMd);
      if (parsed) {
        const isLearned = parseLearnedFrontmatterFlag(raw);
        const normalized: NormalizedSkill = {
          format: 'directory',
          name: parsed.name,
          description: parsed.description,
          location: entryDir,
          entryPath: skillMd,
          prompt: parsed.content,
          rawSource: raw,
          workflowMode: 'prompt',
          assets: { references: [], scripts: [], assets: [] },
          priority: parsed.priority,
          allowedTools: parsed.allowedTools,
          visibility: parsed.visibility,
          permission: parsed.permission,
          kind: parsed.kind,
          appliesTo: parsed.appliesTo,
          produces: parsed.produces,
          ...(isLearned ? { learned: true } : {}),
        };
        return finalizeLoadedSkill(normalized, source, isLearned ? true : undefined);
      }
    } catch {
      // Fall through to skipped.
    }
  }

  return { kind: 'skipped' };
}
