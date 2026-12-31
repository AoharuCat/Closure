import type { z } from 'zod';
import { projectDocumentSchema } from './project';

type ParsedProjectDocument = z.infer<typeof projectDocumentSchema>;

export interface ProjectDocumentLenientWarning {
  readonly field: string;
  readonly action: 'defaulted' | 'salvaged-entries' | 'omitted';
  readonly issues: readonly string[];
}

export type LenientProjectDocumentParseResult =
  | {
      readonly ok: true;
      readonly document: ParsedProjectDocument;
      readonly warnings: readonly ProjectDocumentLenientWarning[];
    }
  | { readonly ok: false; readonly error: string };

/**
 * Non-fatal lenient parser for `project.yaml` documents (zero Node/Electron deps).
 * Uses `projectDocumentSchema.safeParse()` and salvages valid fields/defaults when
 * optional or secondary sections have minor schema drift instead of quarantining the
 * entire user project. Corrupted non-object inputs, invalid/missing `meta`, and
 * cross-project/domain custom invariants are still rejected cleanly.
 */
export function parseProjectDocumentLenient(
  input: unknown,
  contextLabel?: string,
): LenientProjectDocumentParseResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Project YAML parsed to empty or non-object value' };
  }

  const strict = projectDocumentSchema.safeParse(input);
  if (strict.success) {
    return { ok: true, document: strict.data, warnings: [] };
  }

  const record = input as Record<string, unknown>;
  const metaCheck = projectDocumentSchema.shape.meta.safeParse(record.meta);
  if (!metaCheck.success) {
    return { ok: false, error: strict.error.message };
  }

  // Keep domain/cross-project superRefine invariants strict.
  if (strict.error.issues.some((issue) => issue.code === 'custom')) {
    return { ok: false, error: strict.error.message };
  }

  const issuesByField = new Map<string, string[]>();
  for (const issue of strict.error.issues) {
    const topKey = typeof issue.path[0] === 'string' ? issue.path[0] : '';
    if (!topKey || topKey === 'meta' || topKey === 'narrative_domain') {
      return { ok: false, error: strict.error.message };
    }
    const bucket = issuesByField.get(topKey) ?? [];
    bucket.push(`${issue.path.join('.')}: ${issue.message}`);
    issuesByField.set(topKey, bucket);
  }

  const candidate = structuredClone(record);
  const warnings: ProjectDocumentLenientWarning[] = [];

  for (const [field, issues] of issuesByField.entries()) {
    if (field === 'storyboard') {
      candidate.storyboard = { shots: [] };
      warnings.push({ field, action: 'defaulted', issues });
      continue;
    }

    if (
      field === 'field_metadata' &&
      candidate.field_metadata &&
      typeof candidate.field_metadata === 'object' &&
      !Array.isArray(candidate.field_metadata)
    ) {
      const rawMeta = candidate.field_metadata as Record<string, unknown>;
      const salvagedMeta: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawMeta)) {
        const entryCheck = projectDocumentSchema.shape.field_metadata.safeParse({ [k]: v });
        if (
          entryCheck.success &&
          entryCheck.data &&
          Object.prototype.hasOwnProperty.call(entryCheck.data, k)
        ) {
          salvagedMeta[k] = (entryCheck.data as Record<string, unknown>)[k];
        }
      }
      candidate.field_metadata = salvagedMeta;
      warnings.push({ field, action: 'salvaged-entries', issues });
      continue;
    }

    delete candidate[field];
    warnings.push({ field, action: 'omitted', issues });
  }

  const recovered = projectDocumentSchema.safeParse(candidate);
  if (!recovered.success) {
    return { ok: false, error: strict.error.message };
  }

  console.warn('[parseProjectDocumentLenient] salvaged project document after minor schema drift', {
    contextLabel: contextLabel ?? null,
    salvagedFields: warnings.map((w) => ({
      field: w.field,
      action: w.action,
      issueCount: w.issues.length,
    })),
  });
  return { ok: true, document: recovered.data, warnings };
}

/**
 * Lenient parse helper for write-before-save, migration, and construction paths:
 * salvages minor optional-field drift via `parseProjectDocumentLenient` while failing
 * closed with a contextual Error when `meta`, `narrative_domain`, or core structure
 * is genuinely corrupt.
 */
export function requireProjectDocumentLenient(
  input: unknown,
  contextLabel?: string,
): ParsedProjectDocument {
  const result = parseProjectDocumentLenient(input, contextLabel);
  if (!result.ok) {
    throw new Error(contextLabel ? `${contextLabel}: ${result.error}` : result.error);
  }
  return result.document;
}
