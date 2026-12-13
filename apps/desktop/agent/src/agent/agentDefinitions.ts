import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { UNIFIED_RETRIEVAL_TOOL_IDS, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

export interface AgentDefinition {
  role: string;
  description?: string;
  model?: string;
  allowedTools?: string[];
  systemPrompt: string;
  location: string;
}

const SEARCH_DIRS = [
  [WORKSPACE_DIRECTORY_NAME, 'agents'],
  ['.closure', 'agents'],
  ['.orison', 'agents'],
  ['.claude', 'agents'],
];

export const M2_CORE_READONLY_TOOL_IDS = [
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  'query_world_tables',
  'card_schema_read',
] as const;

export const M2_COUNCIL_LOOP_ROLES = ['council-member-agent', 'chain-council-member'] as const;

export const M2_IN_CHAIN_LOOP_NODE_IDS = [
  'multi-review-agent',
  'multi-review-node',
  'revision-optimizer-node',
  'revision-optimizer-agent',
  'brief-reviewer-node',
  'brief-reviewer-agent',
  'completeness-verify-node',
  'completeness-verify-agent',
] as const;

export const M2_SPECIALIST_LOOP_ROLES = [
  'arc-audit-agent',
  'arc-audit',
  'director-agent',
  'director',
  'ripple-diagnosis-agent',
  'ripple-diagnosis',
  'world-amender-agent',
  'world-amender',
  'atlas-sync-review-agent',
  'atlas-sync-review',
  'atlas-authoring',
] as const;

export const M2_STRICT_ONESHOT_ROLES = [
  'world-extractor-physical',
  'world-extractor-social',
  'world-extractor-mental',
  'world-extractor-informational',
  'world-extractor-anchors',
  'world-extractor-Anchors',
  'world-extractor-agent',
  'story-sync-agent',
  'story-sync',
  'adjudicator-agent',
  'adjudicator',
  'reader-audit',
  'reader-audit-agent',
  'route-agent',
  'revision-guard-agent',
  'revision-guard',
] as const;

export const M2_ZERO_TOOL_ISOLATED_ROLES = [
  'style-analyzer-agent',
  'style-analyzer',
  'decon',
  'p4Style',
  'decon-p4-style',
  'decon/p4Style',
] as const;

export type M2RoleAccessMode = 'readonly-loop' | 'strict-oneshot' | 'zero-tool-isolated' | 'custom';

export function classifyM2RoleAccess(role: string): M2RoleAccessMode {
  const normalized = role.trim();
  if (!normalized) return 'custom';
  if (
    (M2_ZERO_TOOL_ISOLATED_ROLES as readonly string[]).includes(normalized) ||
    normalized.startsWith('decon/') ||
    normalized.startsWith('style-analyzer')
  ) {
    return 'zero-tool-isolated';
  }
  if (
    (M2_STRICT_ONESHOT_ROLES as readonly string[]).includes(normalized) ||
    normalized.startsWith('world-extractor-')
  ) {
    return 'strict-oneshot';
  }
  if (
    (M2_COUNCIL_LOOP_ROLES as readonly string[]).includes(normalized) ||
    (M2_IN_CHAIN_LOOP_NODE_IDS as readonly string[]).includes(normalized) ||
    (M2_SPECIALIST_LOOP_ROLES as readonly string[]).includes(normalized)
  ) {
    return 'readonly-loop';
  }
  return 'custom';
}

export function isZeroToolIsolatedRole(role: string): boolean {
  return classifyM2RoleAccess(role) === 'zero-tool-isolated';
}

export function isStrictOneshotRole(role: string): boolean {
  return classifyM2RoleAccess(role) === 'strict-oneshot';
}

export function isM2BroadenedReadonlyRole(role: string): boolean {
  return classifyM2RoleAccess(role) === 'readonly-loop';
}

export interface LoadAgentDefinitionOptions {
  projectPath: string;
  role: string;
  extraRoots?: string[];
}

export async function loadAgentDefinition(
  opts: LoadAgentDefinitionOptions,
): Promise<AgentDefinition | null> {
  const candidates = buildCandidatePaths(opts);
  for (const candidate of candidates) {
    try {
      const raw = await readFile(candidate, 'utf-8');
      return parseAgentDefinition(raw, opts.role, candidate);
    } catch (err) {
      if (isNotFound(err)) continue;
      throw err;
    }
  }
  return null;
}

function buildCandidatePaths({
  projectPath,
  role,
  extraRoots = [],
}: LoadAgentDefinitionOptions): string[] {
  const fileName = `${role}.md`;
  const candidates: string[] = [];
  for (const segments of SEARCH_DIRS) {
    candidates.push(path.join(projectPath, ...segments, fileName));
  }
  for (const root of extraRoots) {
    candidates.push(path.join(root, fileName));
  }
  return candidates;
}

function isNotFound(err: unknown): boolean {
  return err instanceof Error && 'code' in err && (err as { code?: string }).code === 'ENOENT';
}

function parseAgentDefinition(raw: string, role: string, location: string): AgentDefinition {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    return { role, systemPrompt: raw.trim(), location };
  }
  const frontmatter = match[1];
  const body = match[2].trim();
  return {
    role,
    description: extractField(frontmatter, 'description'),
    model: extractField(frontmatter, 'model'),
    allowedTools: extractList(frontmatter, 'tools') ?? extractList(frontmatter, 'allowed_tools'),
    systemPrompt: body,
    location,
  };
}

function extractField(fm: string, field: string): string | undefined {
  const match = fm.match(new RegExp(`^${field}:[ \\t]*(.+)$`, 'm'));
  return match?.[1]?.trim().replace(/^["']|["']$/g, '');
}

function extractList(fm: string, field: string): string[] | undefined {
  const inline = extractField(fm, field);
  if (inline) {
    if (inline.startsWith('[') && inline.endsWith(']')) {
      return inline
        .slice(1, -1)
        .split(',')
        .map((item) => item.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    }
    return inline
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  const lines = fm.split('\n');
  const startIndex = lines.findIndex((line) => new RegExp(`^${field}:\\s*$`).test(line));
  if (startIndex < 0) return undefined;
  const list: string[] = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const itemMatch = line.match(/^\s+-\s+(.+)$/);
    if (!itemMatch) break;
    list.push(itemMatch[1].trim().replace(/^["']|["']$/g, ''));
  }
  return list.length ? list : undefined;
}
