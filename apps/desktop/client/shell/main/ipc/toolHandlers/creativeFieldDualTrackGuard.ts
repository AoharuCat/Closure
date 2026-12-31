/**
 * Single-source Fail-Closed dual-track write guard & hidden-adult scope collector
 * shared across creative-field tool handlers.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { CARD_SCHEMA_RELATIVE_PATH } from '@closure/shared-contracts';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { valueContainsAdultSignal } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  collectProjectAdultIsolationScopeCore,
  hasAdultPromiseMetaInValue,
  type ProjectAdultIsolationScope,
} from '../../db/projectAdultIsolationScope';

export { valueContainsAdultSignal, type ProjectAdultIsolationScope };

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}
const trimmedStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export function resolveCreativeFieldAllowAdult(
  projectDir: string,
  readContext?: unknown,
  extra?: { targetChapterId?: string; targetEpisodeId?: string },
): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  if (isShowcaseSandboxTarget({ projectDir })) return false;
  try {
    return resolveProjectEffectiveRatingTrack(projectDir, {
      ...(readContext !== undefined ? { readContext } : {}),
      ...(extra?.targetChapterId ? { targetChapterId: extra.targetChapterId } : {}),
      ...(extra?.targetEpisodeId ? { targetEpisodeId: extra.targetEpisodeId } : {}),
    }).allowAdult;
  } catch {
    return false;
  }
}

export function collectAdultCustomCategoryIds(projectDir: string): Set<string> {
  const out = new Set<string>();
  const candidates = [
    path.resolve(projectDir, CARD_SCHEMA_RELATIVE_PATH),
    path.resolve(projectDir, 'settings', 'card-schema.yaml'),
  ];
  for (const schemaPath of candidates) {
    if (!existsSync(schemaPath)) continue;
    try {
      const parsed = yaml.parse(readFileSync(schemaPath, 'utf8').replace(/^\uFEFF/, '')) as Record<
        string,
        unknown
      > | null;
      for (const rawCat of Array.isArray(parsed?.customCategories) ? parsed.customCategories : []) {
        const cat = asRecord(rawCat);
        const id = cat?.adultOnly === true ? trimmedStr(cat.id) : '';
        if (id) out.add(id.toLowerCase());
      }
    } catch {
      // ignore malformed schema file
    }
  }
  return out;
}

export function collectProjectAdultIsolationScope(
  projectDir: string,
  doc: Record<string, unknown> | null | undefined,
): ProjectAdultIsolationScope {
  const extraAdultCustomCategoryIds = projectDir.trim()
    ? collectAdultCustomCategoryIds(projectDir)
    : undefined;
  return collectProjectAdultIsolationScopeCore(projectDir, doc, extraAdultCustomCategoryIds);
}

function collectReferencedStrings(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 10 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const s = value.trim();
    if (s) out.add(s);
  } else if (Array.isArray(value)) {
    for (const item of value) collectReferencedStrings(item, out, depth + 1);
  } else if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>))
      collectReferencedStrings(v, out, depth + 1);
  }
}

export interface CreativeFieldWriteGuardResult {
  readonly allowed: boolean;
  readonly allowAdult: boolean;
  readonly scope: ProjectAdultIsolationScope;
  readonly reason?: string;
  readonly message?: string;
}

/** Fail-Closed dual-track write guard: passes when allowAdult; rejects adult signals/hidden refs otherwise. */
export function checkCreativeFieldWriteAllowedForTrack(input: {
  projectDir: string;
  doc: Record<string, unknown> | null | undefined;
  payload: unknown;
  readContext?: unknown;
  targetIds?: readonly (string | undefined | null)[];
  allowAdultOverride?: boolean;
  checkPayloadReferencedIds?: boolean;
  fieldLabel?: string;
}): CreativeFieldWriteGuardResult {
  const allowAdult =
    typeof input.allowAdultOverride === 'boolean'
      ? input.allowAdultOverride
      : resolveCreativeFieldAllowAdult(input.projectDir, input.readContext);
  const scope = collectProjectAdultIsolationScope(input.projectDir, input.doc);
  if (allowAdult) return { allowed: true, allowAdult: true, scope };

  const reject = (detail: string): CreativeFieldWriteGuardResult => ({
    allowed: false,
    allowAdult: false,
    scope,
    reason: 'dual-track-isolated',
    message: `${input.fieldLabel ?? '设定写入'}被双轨安全策略拒绝：${detail}`,
  });

  if (
    valueContainsAdultSignal(input.payload, scope.adultCustomCategoryIds) ||
    hasAdultPromiseMetaInValue(input.payload)
  ) {
    return reject('当前处于全龄/公开轨，禁止写入成人向/R18受限标记或内容。');
  }
  for (const rawId of input.targetIds ?? []) {
    const id = trimmedStr(rawId);
    if (id && scope.allHiddenIds.has(id)) return reject('目标条目不在当前全龄/公开轨可见范围内。');
  }
  if (input.checkPayloadReferencedIds !== false && scope.allHiddenIds.size > 0) {
    const refs = new Set<string>();
    collectReferencedStrings(input.payload, refs);
    for (const ref of refs) {
      if (scope.allHiddenIds.has(ref)) return reject('包含当前全龄/公开轨不可见的受限目标引用。');
    }
  }
  return { allowed: true, allowAdult: false, scope };
}
