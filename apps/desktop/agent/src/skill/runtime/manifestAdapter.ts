import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SessionPermissionMode } from '../../runtime/toolPolicy';
import { normalizeSkill } from './normalize';
import type { NormalizedSkill, SkillWorkflowMode } from '../types';

interface ManifestSkillShape {
  name: string;
  description?: string;
  prompt?: string;
  workflowMode?: SkillWorkflowMode;
  entry?: string;
  references?: string[];
  scripts?: string[];
  assets?: string[];
  allowedTools?: string[];
  visibility?: 'visible' | 'hidden';
  permission?: SessionPermissionMode | string;
  kind?: string;
  appliesTo?: string;
  produces?: string;
}

function normalizePermission(value: unknown): SessionPermissionMode | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim().toLowerCase();
  if (
    raw === 'discussion' ||
    raw === 'execution' ||
    raw === 'readonly' ||
    raw === 'suggest' ||
    raw === 'auto'
  ) {
    return raw;
  }
  return undefined;
}

export async function loadManifestSkill(manifestPath: string): Promise<NormalizedSkill> {
  const raw = await readFile(manifestPath, 'utf-8');
  const manifest = JSON.parse(raw) as ManifestSkillShape;
  const skillDir = path.dirname(manifestPath);

  return normalizeSkill({
    format: 'manifest',
    name: manifest.name,
    description: manifest.description,
    location: skillDir,
    entryPath: path.join(skillDir, manifest.entry ?? 'SKILL.md'),
    prompt: manifest.prompt ?? '',
    workflowMode: manifest.workflowMode ?? 'prompt',
    references: manifest.references ?? [],
    scripts: manifest.scripts ?? [],
    assets: manifest.assets ?? [],
    allowedTools: manifest.allowedTools,
    visibility: manifest.visibility,
    permission: normalizePermission(manifest.permission),
    kind:
      typeof manifest.kind === 'string' && manifest.kind.trim().toLowerCase() === 'methodology'
        ? 'methodology'
        : undefined,
    appliesTo: typeof manifest.appliesTo === 'string' ? manifest.appliesTo : undefined,
    produces: normalizeProduces(manifest.produces),
  });
}

function normalizeProduces(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
