import fs from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import {
  SKILL_PROMPT_DESC_LIMIT,
  compileDialogueAndInquiryRulesSummary,
  compileSharedStoryContext,
  scanSkillOrProfileContent,
  truncateSkillPromptDescription,
} from '@closure/desktop-agent';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  doesEffectiveRatingTrackAllowAdult,
  foldPathForDenyOrKey,
  type EffectiveRatingTrack,
} from '@closure/shared-contracts';
import { getBundledSkillsDir } from '../../db/craftKbPaths';
import { isShowcaseSandboxTarget } from '../../ipc/showcaseExecutionPolicy';
import {
  isRestrictedAdultRelativePath,
  stripRestrictedTextBlocks,
} from '../../ipc/toolHandlers/restrictedBlockSanitizer';
import { compileEffectiveAuthorOpinionsBlock } from '../hindsight/recall';
import { resolveProjectHindsightDbPath } from '../hindsight/store';

/**
 * Wave 20B Lane 2: 100% Leader Knowledge/Skill/Materials/Hindsight/Story Parity
 * for DeepInquiry Shadow Branch writers (ZERO silent omission).
 */

export const DEFAULT_BRANCH_HINDSIGHT_MAX_CHARS = 1600;
const MAX_PINNED_CRAFT_GUIDES = 12;
const SKILL_RESOURCE_SUBDIRS = ['references', 'scripts', 'assets'] as const;
const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export type BranchSkillSource = 'bundled' | 'project' | 'external';

export interface BranchSkillEntry {
  readonly name: string;
  readonly description?: string;
  readonly source: BranchSkillSource;
  readonly kind?: 'methodology';
  readonly readOnlyReferenceMode: boolean;
  readonly learned: boolean;
  readonly appliesTo?: string;
  readonly produces?: string;
  readonly location: string;
  readonly entryPath: string;
  readonly prompt: string;
  readonly resources: readonly string[];
}

export interface BranchBlockedSkillEntry {
  readonly name: string;
  readonly location: string;
  readonly source: BranchSkillSource;
  readonly reason: string;
}

export interface BranchSkillCatalog {
  readonly skills: readonly BranchSkillEntry[];
  readonly byName: ReadonlyMap<string, BranchSkillEntry>;
  readonly blockedSkills: readonly BranchBlockedSkillEntry[];
}

export interface BranchMaterialsMountInfo {
  readonly mounted: boolean;
  readonly shadowMaterialsPath: string;
  readonly sourceMaterialsPath: string | null;
  readonly readableEntryCount: number;
  readonly sampleEntries: readonly string[];
}

export interface BranchKnowledgeParityInput {
  readonly shadowWorkspacePath: string;
  readonly mainProjectPath: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly goal?: string;
  readonly asOfEpisodeId?: string;
  readonly bundledSkillsDirs?: readonly string[];
  readonly extraSkillDirs?: readonly string[];
  readonly globalHindsightDbPath?: string;
  readonly maxHindsightChars?: number;
}

export interface BranchKnowledgeParitySnapshot {
  readonly skillCatalog: BranchSkillCatalog;
  readonly pinnedCraftGuideIds: readonly string[];
  readonly pinnedCraftReminderMarkdown: string;
  readonly materials: BranchMaterialsMountInfo;
  readonly hindsightMarkdown: string;
  readonly writingRulesMarkdown: string;
  readonly storyBaselineMarkdown: string;
  readonly assembledSystemContextMarkdown: string;
}

export interface BranchSkillToolResult {
  readonly ok: boolean;
  readonly output: string;
  readonly readOnlyReferenceMode?: boolean;
}

interface ParsedSkillFrontmatter {
  name?: string;
  description?: string;
  kind?: 'methodology';
  visibility?: 'visible' | 'hidden';
  appliesTo?: string;
  produces?: string;
  learned: boolean;
  body: string;
}

const asNonEmpty = (val: unknown): string | undefined =>
  typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;

function parseSkillMarkdown(raw: string, fallbackName: string): ParsedSkillFrontmatter {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!fmMatch) return { name: fallbackName, learned: false, body: normalized.trim() };

  const fmRaw = fmMatch[1] ?? '';
  const body = (fmMatch[2] ?? '').trim();
  let parsedObj: Record<string, unknown> | null = null;
  try {
    const doc = YAML.parse(fmRaw);
    if (doc && typeof doc === 'object' && !Array.isArray(doc))
      parsedObj = doc as Record<string, unknown>;
  } catch {
    parsedObj = null;
  }

  const pick = (key: string): string | undefined => {
    if (parsedObj && key in parsedObj) return asNonEmpty(parsedObj[key]);
    const m = fmRaw.match(new RegExp(`^${key}:[^\\S\\r\\n]*(.+)$`, 'm'));
    return m?.[1]?.trim().replace(/^["']|["']$/g, '') || undefined;
  };
  const rawKind = pick('kind')?.toLowerCase();
  const rawVis = pick('visibility')?.toLowerCase();
  const learned =
    parsedObj?.learned === true || /^[ \t]*learned[ \t]*:[ \t]*true[ \t]*(?:#.*)?$/im.test(fmRaw);

  return {
    name: pick('name') ?? fallbackName,
    description: pick('description'),
    kind: rawKind === 'methodology' ? 'methodology' : undefined,
    visibility: rawVis === 'hidden' ? 'hidden' : rawVis === 'visible' ? 'visible' : undefined,
    appliesTo: pick('appliesTo'),
    produces: pick('produces'),
    learned,
    body,
  };
}

async function collectSkillResources(skillDir: string): Promise<string[]> {
  let realRoot: string;
  try {
    realRoot = await realpath(skillDir);
  } catch {
    return [];
  }
  const rootKey = foldPathForDenyOrKey(realRoot);
  const rootPrefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
  const found: string[] = [];

  const visit = async (absDir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const absChild = path.join(absDir, entry.name);
      const relChild = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(absChild, relChild, depth + 1);
      } else if (entry.isFile()) {
        try {
          if (foldPathForDenyOrKey(await realpath(absChild)).startsWith(rootPrefix))
            found.push(relChild);
        } catch {
          /* skip unreadable */
        }
      }
    }
  };

  for (const sub of SKILL_RESOURCE_SUBDIRS) {
    const subDir = path.join(skillDir, sub);
    if (fs.existsSync(subDir)) await visit(subDir, sub, 0);
  }
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function dedupeSkillRoots(
  roots: ReadonlyArray<{ dir: string; source: BranchSkillSource }>,
): Array<{ dir: string; source: BranchSkillSource }> {
  const seen = new Set<string>();
  const out: Array<{ dir: string; source: BranchSkillSource }> = [];
  for (const item of roots) {
    if (!item.dir.trim()) continue;
    const resolved = path.resolve(item.dir.trim());
    const key = foldPathForDenyOrKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ dir: resolved, source: item.source });
  }
  return out;
}

/**
 * Enumerates ALL Leader skills (project `.closure/skills/*` `/learn` skills + bundled 19 skills),
 * enforces Hermes static security scanning on custom skills, and marks every `kind: methodology`
 * skill as `readOnlyReferenceMode: true` (full body readable, NEVER activating `ask_author`).
 */
export async function resolveBranchSkillCatalog(options: {
  readonly shadowWorkspacePath: string;
  readonly mainProjectPath: string;
  readonly bundledSkillsDirs?: readonly string[];
  readonly extraSkillDirs?: readonly string[];
}): Promise<BranchSkillCatalog> {
  const bundledDefault = getBundledSkillsDir();
  const bundledDirs = options.bundledSkillsDirs
    ? [...options.bundledSkillsDirs]
    : bundledDefault
      ? [bundledDefault]
      : [];

  const rootSpecs = dedupeSkillRoots([
    {
      dir: path.join(options.shadowWorkspacePath, WORKSPACE_DIRECTORY_NAME, 'skills'),
      source: 'project',
    },
    {
      dir: path.join(options.mainProjectPath, WORKSPACE_DIRECTORY_NAME, 'skills'),
      source: 'project',
    },
    {
      dir: path.join(options.mainProjectPath, LEGACY_WORKSPACE_DIRECTORY_NAME, 'skills'),
      source: 'project',
    },
    ...(options.extraSkillDirs ?? []).map((dir) => ({ dir, source: 'external' as const })),
    ...bundledDirs.map((dir) => ({ dir, source: 'bundled' as const })),
  ]);

  const byName = new Map<string, BranchSkillEntry>();
  const blockedSkills: BranchBlockedSkillEntry[] = [];

  for (const { dir: rootDir, source } of rootSpecs) {
    let entries: fs.Dirent[];
    let realRootPrefix: string;
    try {
      const realRoot = foldPathForDenyOrKey(await realpath(rootDir));
      realRootPrefix = realRoot.endsWith('/') ? realRoot : `${realRoot}/`;
      entries = await readdir(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const skillDir = path.join(rootDir, entry.name);
      const skillMdPath = path.join(skillDir, 'SKILL.md');
      let realSkillMd: string;
      try {
        if (fs.lstatSync(skillMdPath).isSymbolicLink()) continue;
        const realSkillDir = foldPathForDenyOrKey(await realpath(skillDir));
        const skillDirPrefix = realSkillDir.endsWith('/') ? realSkillDir : `${realSkillDir}/`;
        realSkillMd = await realpath(skillMdPath);
        if (
          !realSkillDir.startsWith(realRootPrefix) ||
          !foldPathForDenyOrKey(realSkillMd).startsWith(skillDirPrefix)
        ) {
          continue;
        }
      } catch {
        continue;
      }

      let raw: string;
      try {
        raw = await readFile(realSkillMd, 'utf-8');
      } catch {
        continue;
      }
      const parsed = parseSkillMarkdown(raw, entry.name);
      if (parsed.visibility === 'hidden') continue;
      const skillName = parsed.name || entry.name;

      // Hermes static security scan on UNTRUNCATED metadata + raw body
      const scanPayload = [
        parsed.description ?? '',
        parsed.appliesTo ?? '',
        parsed.produces ?? '',
        raw,
      ]
        .filter(Boolean)
        .join('\n\n');
      const scan = scanSkillOrProfileContent(scanPayload, {
        name: skillName,
        source,
        path: skillMdPath,
        isBundledOfficial: source === 'bundled',
      });
      if (scan.verdict === 'blocked') {
        blockedSkills.push({
          name: skillName,
          location: skillDir,
          source,
          reason: scan.blockedReasons.join('; ') || 'blocked by Hermes static security guard',
        });
        continue;
      }
      if (byName.has(skillName)) continue;

      const clampedDesc = truncateSkillPromptDescription(
        parsed.description,
        SKILL_PROMPT_DESC_LIMIT,
      ).text;
      const resources = await collectSkillResources(skillDir);
      byName.set(skillName, {
        name: skillName,
        ...(clampedDesc ? { description: clampedDesc } : {}),
        source,
        ...(parsed.kind ? { kind: parsed.kind } : {}),
        readOnlyReferenceMode: parsed.kind === 'methodology',
        learned: parsed.learned || source === 'project',
        ...(parsed.appliesTo ? { appliesTo: parsed.appliesTo } : {}),
        ...(parsed.produces ? { produces: parsed.produces } : {}),
        location: skillDir,
        entryPath: realSkillMd,
        prompt: parsed.body,
        resources,
      });
    }
  }

  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { skills, byName: new Map(skills.map((s) => [s.name, s])), blockedSkills };
}

/**
 * Local read-only executor for `skill`, `skill_resource_list`, and `skill_resource_read`
 * in headless DeepInquiry shadow branch runs. Methodology skills remain strictly read-only reference.
 */
export async function handleBranchSkillTool(
  catalog: BranchSkillCatalog,
  toolName: 'skill' | 'skill_resource_list' | 'skill_resource_read',
  args: Record<string, unknown>,
): Promise<BranchSkillToolResult> {
  if (toolName === 'skill') {
    const rawName = asNonEmpty(args.name);
    if (!rawName) {
      const list = catalog.skills.map(
        (s) =>
          `- ${s.name}${s.readOnlyReferenceMode ? ' [methodology · read-only reference]' : s.source === 'project' ? ' [project /learn]' : ''}`,
      );
      return {
        ok: true,
        output: list.length
          ? `Available skills (${list.length}):\n${list.join('\n')}`
          : 'No skills available.',
      };
    }
    const skill = catalog.byName.get(rawName);
    if (!skill) {
      return {
        ok: false,
        output: `Skill "${rawName}" not found. Available: ${catalog.skills.map((s) => s.name).join(', ')}`,
      };
    }
    const sections: string[] = [`# Skill: ${skill.name}`];
    if (skill.readOnlyReferenceMode) {
      sections.push(
        '> **[READ-ONLY METHODOLOGY REFERENCE MODE]** 本方法论技能在 DeepInquiry 影子分支无头环境中仅作为结构参考手册全文可读；' +
          '严禁调用 `ask_author` / `end_methodology` 或触发交互问答写门禁，请直接应用其结构方法在影子分支内完成改写。',
      );
    }
    if (skill.description) sections.push(`Description: ${skill.description}`);
    if (skill.resources.length > 0)
      sections.push(`Resources:\n${skill.resources.map((r) => `- ${r}`).join('\n')}`);
    if (skill.prompt) sections.push(`## Instructions\n\n${skill.prompt}`);
    return {
      ok: true,
      output: sections.join('\n\n'),
      readOnlyReferenceMode: skill.readOnlyReferenceMode,
    };
  }

  const skillName = asNonEmpty(args.skill) ?? asNonEmpty(args.name);
  if (!skillName) return { ok: false, output: `${toolName}: missing required "skill" parameter.` };
  const skill = catalog.byName.get(skillName);
  if (!skill) return { ok: false, output: `${toolName}: skill "${skillName}" not found.` };

  if (toolName === 'skill_resource_list') {
    return {
      ok: true,
      output: skill.resources.length
        ? skill.resources.map((r) => `- ${r}`).join('\n')
        : '(no resources)',
      readOnlyReferenceMode: skill.readOnlyReferenceMode,
    };
  }

  const reqPath = asNonEmpty(args.path);
  if (!reqPath)
    return { ok: false, output: 'skill_resource_read: missing required "path" parameter.' };
  const normalizedPosix = reqPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    path.isAbsolute(reqPath) ||
    normalizedPosix.split('/').some((seg) => !seg || seg === '.' || seg === '..') ||
    !skill.resources.includes(normalizedPosix)
  ) {
    return {
      ok: false,
      output: `"${reqPath}" is not a registered resource for skill "${skill.name}".`,
    };
  }
  const candidateAbs = path.resolve(skill.location, ...normalizedPosix.split('/'));
  try {
    const [realRoot, realTarget] = await Promise.all([
      realpath(skill.location),
      realpath(candidateAbs),
    ]);
    const rel = path.relative(realRoot, realTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, output: `Refused to read resource outside skill directory: ${reqPath}` };
    }
    return {
      ok: true,
      output: await readFile(realTarget, 'utf-8'),
      readOnlyReferenceMode: skill.readOnlyReferenceMode,
    };
  } catch (err) {
    return {
      ok: false,
      output: `Failed to read resource "${reqPath}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function readProjectYamlSafe(dirPath: string): Record<string, unknown> | null {
  const yamlPath = path.join(dirPath, 'project.yaml');
  if (!fs.existsSync(yamlPath)) return null;
  try {
    const parsed = YAML.parse(fs.readFileSync(yamlPath, 'utf-8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractPinnedCraftGuideIds(doc: Record<string, unknown> | null): string[] {
  const prefs = doc?.creative_preferences;
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return [];
  const raw = (prefs as Record<string, unknown>).pinnedCraftGuideIds;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() && !out.includes(item.trim())) {
      out.push(item.trim());
      if (out.length >= MAX_PINNED_CRAFT_GUIDES) break;
    }
  }
  return out;
}

function formatPinnedCraftReminder(pinnedIds: readonly string[]): string {
  if (pinnedIds.length === 0) return '';
  const body = `【已钉选手艺指南（Pinned Craft Guides）】${pinnedIds.join('、')} — 写作/改稿前可用 \`search_craft\` 查阅其核心技法。`;
  return body.length > 300 ? `${body.slice(0, 297)}...` : body;
}

function inspectMaterialsMount(
  shadowWorkspacePath: string,
  mainProjectPath: string,
  allowAdult: boolean,
): BranchMaterialsMountInfo {
  const shadowMaterialsPath = path.join(shadowWorkspacePath, 'materials');
  const mainMaterialsPath = path.join(mainProjectPath, 'materials');
  const sourceMaterialsPath = fs.existsSync(mainMaterialsPath) ? mainMaterialsPath : null;
  let mounted = false;
  const readable: string[] = [];
  if (fs.existsSync(shadowMaterialsPath)) {
    try {
      if (fs.statSync(shadowMaterialsPath).isDirectory()) {
        mounted = true;
        for (const entry of fs.readdirSync(shadowMaterialsPath, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue;
          if (!allowAdult && isRestrictedAdultRelativePath(`materials/${entry.name}`)) continue;
          readable.push(entry.name);
        }
      }
    } catch {
      mounted = false;
    }
  }
  readable.sort((a, b) => a.localeCompare(b));
  return {
    mounted,
    shadowMaterialsPath,
    sourceMaterialsPath,
    readableEntryCount: readable.length,
    sampleEntries: readable.slice(0, 12),
  };
}

async function compileCompactStoryBaseline(
  targetDir: string,
  doc: Record<string, unknown> | null,
  allowAdult: boolean,
  asOfEpisodeId?: string,
): Promise<string> {
  const parts: string[] = [];
  const philosophy =
    doc?.creative_philosophy ??
    (doc?.creative_brief as Record<string, unknown> | undefined)?.creative_philosophy;
  if (philosophy !== undefined && philosophy !== null) {
    const philStr = typeof philosophy === 'string' ? philosophy.trim() : JSON.stringify(philosophy);
    if (philStr && philStr !== '{}')
      parts.push(`### 创作观 (Creative Philosophy)\n${philStr.slice(0, 600)}`);
  }
  try {
    const compiled = await compileSharedStoryContext({
      projectPath: targetDir,
      ...(doc ? { projectDoc: doc } : {}),
      ...(asOfEpisodeId ? { targetEpisodeId: asOfEpisodeId } : {}),
      scope: { projectPath: targetDir, allowAdult },
      includeL2: false,
      allowToolProbe: false,
    });
    if (compiled.formattedL0.trim()) parts.push(compiled.formattedL0.trim().slice(0, 3200));
    if (compiled.formattedL1.trim()) parts.push(compiled.formattedL1.trim().slice(0, 1600));
  } catch {
    if (doc) {
      const meta = doc.meta as Record<string, unknown> | undefined;
      const title = asNonEmpty(doc.title) ?? asNonEmpty(meta?.title) ?? '(untitled)';
      const genre = asNonEmpty(doc.genre) ?? asNonEmpty(meta?.genre) ?? '';
      parts.push(
        `书名：${title}${genre ? `｜题材：${genre}` : ''}｜设定卡：${Array.isArray(doc.asset_cards) ? doc.asset_cards.length : 0}｜分集大纲：${Array.isArray(doc.episode_outlines) ? doc.episode_outlines.length : 0}`,
      );
    }
  }
  const combined = parts.join('\n\n').trim();
  return allowAdult ? combined : stripRestrictedTextBlocks(combined, ADULT_PRUNE_OPTS);
}

/**
 * Resolves ALL 5 Leader knowledge sources deterministically for a DeepInquiry shadow branch writer:
 * Skills (19 bundled + `.closure/skills/*`), `craft-kb` pinned guides, read-only `materials/*`,
 * pure-read Hindsight (`maxChars: 1600`, zero lazy-open) + `writing-rules.json`, and Live Story Context.
 */
export async function resolveBranchKnowledgeParity(
  input: BranchKnowledgeParityInput,
): Promise<BranchKnowledgeParitySnapshot> {
  const allowAdult = doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack);
  const isShowcase = isShowcaseSandboxTarget({ projectDir: input.mainProjectPath });
  const activeDir = fs.existsSync(path.join(input.shadowWorkspacePath, 'project.yaml'))
    ? input.shadowWorkspacePath
    : input.mainProjectPath;

  const projectDoc = readProjectYamlSafe(activeDir);
  const pinnedCraftGuideIds = extractPinnedCraftGuideIds(projectDoc);
  const pinnedCraftReminderMarkdown = formatPinnedCraftReminder(pinnedCraftGuideIds);
  const materials = inspectMaterialsMount(
    input.shadowWorkspacePath,
    input.mainProjectPath,
    allowAdult,
  );

  const [skillCatalog, storyBaselineMarkdown, hindsightMarkdown] = await Promise.all([
    resolveBranchSkillCatalog({
      shadowWorkspacePath: input.shadowWorkspacePath,
      mainProjectPath: input.mainProjectPath,
      bundledSkillsDirs: input.bundledSkillsDirs,
      extraSkillDirs: input.extraSkillDirs,
    }),
    compileCompactStoryBaseline(activeDir, projectDoc, allowAdult, input.asOfEpisodeId),
    (async (): Promise<string> => {
      if (isShowcase) return '';
      const hsTarget = fs.existsSync(resolveProjectHindsightDbPath(input.shadowWorkspacePath))
        ? input.shadowWorkspacePath
        : input.mainProjectPath;
      try {
        const block = await compileEffectiveAuthorOpinionsBlock({
          projectPath: hsTarget,
          effectiveAllowAdult: allowAdult,
          maxChars: input.maxHindsightChars ?? DEFAULT_BRANCH_HINDSIGHT_MAX_CHARS,
          query: input.goal,
          includeGlobal: true,
          globalDbPath: input.globalHindsightDbPath,
        });
        return block.markdown.trim();
      } catch {
        return '';
      }
    })(),
  ]);

  let writingRulesMarkdown = '';
  try {
    const rawRules = compileDialogueAndInquiryRulesSummary(activeDir, {
      episodeId: input.asOfEpisodeId,
    }).trim();
    writingRulesMarkdown = allowAdult
      ? rawRules
      : stripRestrictedTextBlocks(rawRules, ADULT_PRUNE_OPTS);
  } catch {
    writingRulesMarkdown = '';
  }

  const skillLines = skillCatalog.skills.map((s) => {
    const badge = s.readOnlyReferenceMode
      ? '[methodology · read-only reference]'
      : s.source === 'project'
        ? '[project /learn]'
        : '[bundled]';
    const desc = s.description ? ` — ${s.description.slice(0, 140)}` : '';
    const resHint = s.resources.length > 0 ? ` (${s.resources.length} resources)` : '';
    return `- \`${s.name}\` ${badge}${resHint}${desc}`;
  });

  const sections: string[] = [
    '## 1. 可用技能库（与 Leader 100% 齐平：内置 19 技能 + 项目 `.closure/skills/*`）',
    '按需调用 `skill({ name })`、`skill_resource_list({ skill })`、`skill_resource_read({ skill, path })` 阅读任意技能与参考表（含 `screenwriting-craft` 及其 6 份 `references/*.md`、四象限智库与 `/learn` 经验技能）。`[methodology · read-only reference]` 仅作全文参考，绝不触发 `ask_author` 或写门禁。',
    ...(skillLines.length > 0 ? skillLines : ['- （未检测到可用技能）']),
    '## 2. 技艺工坊 (`craft-kb`) 与钉选手艺',
    pinnedCraftReminderMarkdown ||
      '- 当前未钉选特定手艺指南；可随时通过 `search_craft` 检索全量内置手艺库与技能参考表。',
    '## 3. 只读参考资料 (`materials/`)',
    materials.mounted
      ? `- 已只读挂载 \`materials/\`（共 ${materials.readableEntryCount} 项${materials.sampleEntries.length ? `：${materials.sampleEntries.join('、')}` : ''}）。可通过 \`recall_story({ mode: "materials" })\`、\`parse_document\`、\`analyze_image\` 查阅；严禁写入 \`materials/\`。`
      : '- 当前项目无参考资料目录或未挂载 `materials/`；如需核查仍可调用 `recall_story({ mode: "materials" })`。',
    ...(hindsightMarkdown
      ? [
          `## 4. 作者记忆与创作偏好 (Hindsight · 尺度轨=${input.effectiveRatingTrack})\n${hindsightMarkdown}`,
        ]
      : []),
    ...(writingRulesMarkdown
      ? [`## 5. 写作规则与文风约束 (settings/writing-rules.json)\n${writingRulesMarkdown}`]
      : []),
    ...(storyBaselineMarkdown
      ? [`## 6. 当前作品实时基线 (Live Story Context)\n${storyBaselineMarkdown}`]
      : []),
  ];

  return {
    skillCatalog,
    pinnedCraftGuideIds,
    pinnedCraftReminderMarkdown,
    materials,
    hindsightMarkdown,
    writingRulesMarkdown,
    storyBaselineMarkdown,
    assembledSystemContextMarkdown: sections.join('\n\n'),
  };
}
