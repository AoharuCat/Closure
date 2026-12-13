import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  WORKSPACE_DIRECTORY_NAME,
  foldPathForDenyOrKey,
  isLegacyScatteredReadTool,
} from '@closure/shared-contracts';
import type { SessionPermissionMode } from '../runtime/toolPolicy';
import {
  SKILL_PROMPT_DESC_LIMIT,
  scanSkillOrProfileContent,
  truncateSkillPromptDescription,
  type SkillSecurityScanResult,
} from './skillSecurityGuard';

const RESERVED_LEARNED_SKILL_SLUGS = new Set([
  'runtime',
  'inquiry',
  'sessions',
  'trash',
  'quarantine',
  'lint',
  'snapshots',
  'chapter-archive',
  'bundled',
]);

export interface LearnSkillDraftInput {
  readonly projectPath: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly kind?: 'methodology';
  readonly appliesTo?: string;
  readonly produces?: string;
  readonly allowedTools?: readonly string[];
  readonly permission?: SessionPermissionMode;
  readonly sourceSummary?: string;
  readonly overwrite?: boolean;
}

export interface BuiltLearnedSkillMarkdown {
  readonly slug: string;
  readonly description: string;
  readonly descriptionTruncated: boolean;
  readonly markdown: string;
}

export interface CrystallizeSkillResult {
  readonly ok: boolean;
  readonly slug: string;
  readonly skillDir?: string;
  readonly skillFilePath?: string;
  readonly markdown?: string;
  readonly descriptionTruncated: boolean;
  readonly security: SkillSecurityScanResult;
  readonly error?: string;
  readonly reason?:
    | 'invalid-slug'
    | 'empty-body'
    | 'security-blocked'
    | 'already-exists'
    | 'sandbox-readonly'
    | 'path-escape';
}

function isShowcaseSandboxProjectPath(projectPath: string): boolean {
  const normalized = path.resolve(projectPath).replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/').filter(Boolean);
  return segments.includes('00000') || segments.includes('showcase-sandbox');
}

/**
 * Normalizes a skill name into a strict kebab-case ASCII directory slug (`^[a-z0-9][a-z0-9-]{0,62}$`).
 * Rejects path traversal tokens, punctuation-only names, and reserved internal directory names.
 * Valid non-ASCII display names (e.g. Chinese/Japanese/Korean/Cyrillic) deterministically fall back
 * to `learned-<10hex>` while preserving the original display title in YAML frontmatter.
 */
export function normalizeLearnedSkillSlug(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\\/\x00-\x1f\x7f]|\.\./.test(trimmed)) return '';
  if (/[^\x00-\x7f]/.test(trimmed)) {
    if (!/[\p{L}\p{N}]/u.test(trimmed)) return '';
    const digest = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 10);
    return `learned-${digest}`;
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/_+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  if (!slug || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return '';
  if (RESERVED_LEARNED_SKILL_SLUGS.has(slug)) return '';
  return slug;
}

const SAFE_ALLOWED_TOOL_ID_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;

function sanitizeLearnedAllowedTools(tools: readonly string[] | undefined): string[] {
  if (!tools || tools.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tools) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || !SAFE_ALLOWED_TOOL_ID_RE.test(trimmed)) continue;
    if (isLegacyScatteredReadTool(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function yamlQuoteSingleLine(value: string): string {
  const collapsed = value.replace(/[\r\n]+/g, ' ').trim();
  return JSON.stringify(collapsed);
}

/**
 * Builds canonical `SKILL.md` frontmatter + markdown body for `/learn` skill crystallization,
 * automatically enforcing `SKILL_PROMPT_DESC_LIMIT` on the frontmatter `description`.
 */
export function buildLearnedSkillMarkdown(
  input: Omit<LearnSkillDraftInput, 'projectPath' | 'overwrite'>,
): BuiltLearnedSkillMarkdown {
  const slug = normalizeLearnedSkillSlug(input.name);
  const descResult = truncateSkillPromptDescription(input.description, SKILL_PROMPT_DESC_LIMIT);
  const safeDescription =
    descResult.text && descResult.text.length > 0
      ? descResult.text
      : `Project skill: ${slug || input.name.trim()}`;

  const originalTitle = input.name.trim();
  const fmLines: string[] = [
    '---',
    `name: ${slug || originalTitle}`,
    ...(originalTitle && originalTitle !== slug
      ? [`title: ${yamlQuoteSingleLine(originalTitle)}`]
      : []),
    `description: ${yamlQuoteSingleLine(safeDescription)}`,
    'learned: true',
  ];
  if (input.kind === 'methodology') {
    fmLines.push('kind: methodology');
  }
  if (input.appliesTo?.trim()) {
    fmLines.push(`appliesTo: ${yamlQuoteSingleLine(input.appliesTo)}`);
  }
  if (input.produces?.trim()) {
    fmLines.push(`produces: ${yamlQuoteSingleLine(input.produces)}`);
  }
  if (input.permission) {
    fmLines.push(`permission: ${input.permission}`);
  }
  const cleanedTools = sanitizeLearnedAllowedTools(input.allowedTools);
  if (cleanedTools.length > 0) {
    fmLines.push(`allowed-tools: [${cleanedTools.join(', ')}]`);
  }
  fmLines.push('---', '');

  const bodySections: string[] = [input.body.trim()];
  if (input.sourceSummary?.trim()) {
    bodySections.push(`## 结晶来源\n\n${input.sourceSummary.trim()}`);
  }

  const markdown = `${fmLines.join('\n')}${bodySections.join('\n\n')}\n`;
  return {
    slug,
    description: safeDescription,
    descriptionTruncated: descResult.truncated,
    markdown,
  };
}

/**
 * Generates the `/learn` crystallization prompt instructing the model to distill reusable
 * creative craft rules or repeatable workflows from a conversation into a concise `SKILL.md`.
 */
export function buildLearnCrystallizationPrompt(opts: {
  readonly conversationExcerpt: string;
  readonly focusTopic?: string;
  readonly existingSkillNames?: readonly string[];
}): string {
  const existingBlock =
    opts.existingSkillNames && opts.existingSkillNames.length > 0
      ? `已有项目技能（避免重复命名）：${opts.existingSkillNames.join(', ')}`
      : '当前项目尚无已结晶自定义技能。';
  return [
    '你是 Closure `/learn` 技能结晶器。请从下方对话片段中提炼一套可在后续会话复用的稳定创作方法论或工作流规范，输出结构化 `SKILL.md` 草案。',
    '要求：',
    `1. \`name\` 使用简短小写英文 kebab-case（如 \`suspense-pacing-checklist\`）；`,
    `2. \`description\` 严格控制在 ${SKILL_PROMPT_DESC_LIMIT} 字符以内，一句话讲清适用场景与核心价值；`,
    '3. 正文仅保留高信号可复用步骤、检查清单与反例红线，避免搬运一次性剧情流水账；',
    '4. 严禁包含任何越权指令、跳过作者确认、绕过沙盒或读取密钥的表述（落盘前将强制经过 Hermes 静态安全守卫）。',
    '5. 【边界 · `/learn` 专管流程】`/learn` 仅用于沉淀多步骤、可重复执行的创作工作流/检查清单/方法论程序（落盘 `.closure/skills/`）；',
    '6. 【边界 · Hindsight 专管品味】声明式文风品味、单条写作规则、叙事/对白红线或作者偏好应经 `record_author_opinion` 存入 Hindsight 记忆库，勿结晶为技能。',
    existingBlock,
    ...(opts.focusTopic?.trim() ? [`聚焦主题：${opts.focusTopic.trim()}`] : []),
    '',
    '## 对话与经验素材',
    opts.conversationExcerpt.trim().slice(0, 12_000),
  ].join('\n');
}

/**
 * Crystallizes a learned skill into `<projectPath>/.closure/skills/<slug>/SKILL.md`.
 *
 * Security invariants:
 * - Refuses writes inside `00000` showcase sandbox.
 * - Enforces strict kebab-case slug and path-containment inside `.closure/skills/`.
 * - Enforces `SKILL_PROMPT_DESC_LIMIT` on frontmatter description.
 * - Runs `scanSkillOrProfileContent` BEFORE any disk write; `'blocked'` verdict fails closed with reasons.
 */
export async function crystallizeLearnedSkill(
  input: LearnSkillDraftInput,
): Promise<CrystallizeSkillResult> {
  const emptySecurity: SkillSecurityScanResult = {
    verdict: 'clean',
    findings: [],
    blockedReasons: [],
    warnings: [],
  };

  if (isShowcaseSandboxProjectPath(input.projectPath)) {
    return {
      ok: false,
      slug: '',
      descriptionTruncated: false,
      security: emptySecurity,
      reason: 'sandbox-readonly',
      error: 'showcase-sandbox-readonly: cannot crystallize /learn skills inside 00000 sandbox',
    };
  }

  const slug = normalizeLearnedSkillSlug(input.name);
  if (!slug) {
    return {
      ok: false,
      slug: '',
      descriptionTruncated: false,
      security: emptySecurity,
      reason: 'invalid-slug',
      error: `技能名称无效或命中保留目录名：${input.name}`,
    };
  }

  if (!input.body || !input.body.trim()) {
    return {
      ok: false,
      slug,
      descriptionTruncated: false,
      security: emptySecurity,
      reason: 'empty-body',
      error: '技能正文不能为空',
    };
  }

  const built = buildLearnedSkillMarkdown({
    name: input.name,
    description: input.description,
    body: input.body,
    kind: input.kind,
    appliesTo: input.appliesTo,
    produces: input.produces,
    allowedTools: input.allowedTools,
    permission: input.permission,
    sourceSummary: input.sourceSummary,
  });

  const projectRoot = path.resolve(input.projectPath);
  const skillsRoot = path.resolve(projectRoot, WORKSPACE_DIRECTORY_NAME, 'skills');
  const skillDir = path.resolve(skillsRoot, slug);
  const skillFilePath = path.resolve(skillDir, 'SKILL.md');

  const rootKey = foldPathForDenyOrKey(skillsRoot);
  const fileKey = foldPathForDenyOrKey(skillFilePath);
  const rootPrefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
  if (!fileKey.startsWith(rootPrefix)) {
    return {
      ok: false,
      slug,
      descriptionTruncated: built.descriptionTruncated,
      security: emptySecurity,
      reason: 'path-escape',
      error: '目标路径超出 .closure/skills/ 安全边界',
    };
  }

  const security = scanSkillOrProfileContent(built.markdown, {
    name: slug,
    source: 'project',
    path: skillFilePath,
  });
  if (security.verdict === 'blocked') {
    return {
      ok: false,
      slug,
      markdown: built.markdown,
      descriptionTruncated: built.descriptionTruncated,
      security,
      reason: 'security-blocked',
      error: `技能未通过静态安全守卫，已拒绝落盘：${security.blockedReasons.join('；')}`,
    };
  }

  if (existsSync(skillFilePath) && input.overwrite !== true) {
    return {
      ok: false,
      slug,
      skillDir,
      skillFilePath,
      markdown: built.markdown,
      descriptionTruncated: built.descriptionTruncated,
      security,
      reason: 'already-exists',
      error: `技能「${slug}」已存在；如需覆盖请显式传入 overwrite: true`,
    };
  }

  await mkdir(skillDir, { recursive: true });
  const tmpPath = `${skillFilePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmpPath, built.markdown, 'utf8');
    await rename(tmpPath, skillFilePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }

  return {
    ok: true,
    slug,
    skillDir,
    skillFilePath,
    markdown: built.markdown,
    descriptionTruncated: built.descriptionTruncated,
    security,
  };
}
