import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  HINDSIGHT_SOURCE_PRIORITY,
  hindsightRetainInputSchema,
  type AuthorOpinionReceiptPill,
  type HindsightDirective,
  type HindsightDomain,
  type HindsightFactType,
  type HindsightMemoryLink,
  type HindsightMemoryUnit,
  type HindsightMentalModelKey,
  type HindsightRatingScope,
  type HindsightRetainInput,
  type HindsightRetainResult,
  type HindsightScope,
  type HindsightSource,
} from '@closure/shared-contracts';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  acquireGlobalHindsightDbForRead,
  computeSummaryLabel,
  cosineSimilarity,
  decodeMemoryVector,
  dedupeTrimmedStrings,
  mapDomainToMentalModelKeys,
  markMentalModelsDirty,
  normalizeCanonicalKey,
  openGlobalHindsightDb,
  openProjectHindsightDb,
  rowToDirective,
  rowToMemoryUnit,
  upsertMemoryVector,
  type HindsightStoreOptions,
  type HsDirectiveRow,
  type HsMemoryUnitRow,
} from './store';

export class HindsightDualTrackViolationError extends Error {
  readonly code = 'hindsight/adult-only-global-forbidden';
  constructor(message = 'adult_only memories cannot be retained into the cross-book global pool.') {
    super(message);
    this.name = 'HindsightDualTrackViolationError';
  }
}

export class HindsightLockedConflictError extends Error {
  readonly code = 'hindsight/locked-rule-conflict';
  readonly conflictingIds: readonly string[];
  constructor(conflictingIds: readonly string[]) {
    super(`Cannot supersede locked Hindsight rule(s): ${conflictingIds.join(', ')}`);
    this.name = 'HindsightLockedConflictError';
    this.conflictingIds = conflictingIds;
  }
}

export class HindsightRetractedTombstoneError extends Error {
  readonly code = 'hindsight/retracted-tombstone-blocked';
  readonly fingerprint: string;
  constructor(fingerprint: string) {
    super(`Cannot retain automated Hindsight memory matching retracted tombstone: ${fingerprint}`);
    this.name = 'HindsightRetractedTombstoneError';
    this.fingerprint = fingerprint;
  }
}

export function normalizeHindsightFingerprint(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '_').slice(0, 160);
}

/**
 * Secret / API Key / Credential / PII redaction patterns.
 * Applied unconditionally before persisting any author or self-revision memory.
 */
const SECRET_AND_PII_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacement: string;
}> = [
  // PEM private keys
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  // Closure vault ciphertext frames (supports Base64 trailing '=' padding cleanly)
  {
    pattern: /\bcsv1:[A-Za-z0-9+/=_-]{16,}(?![A-Za-z0-9+/=_-])/g,
    replacement: '[REDACTED_VAULT_SECRET]',
  },
  // OpenAI / DeepSeek / OpenRouter / Anthropic / Stripe / NovelAI keys
  {
    pattern: /\b(?:sk-(?:proj-|or-v1-|ant-api\d*-)?[A-Za-z0-9_-]{16,}|pst-[A-Za-z0-9_-]{20,})\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  // Google API keys
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  // GitHub tokens
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  // AWS access key IDs
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  // JWT tokens
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  // Bearer auth headers
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
    replacement: 'Bearer [REDACTED_TOKEN]',
  },
  // Explicit key/password/secret/token assignments
  {
    pattern:
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key)\s*[:=]\s*["']?([^\s"',;]{6,})["']?/gi,
    replacement: '$1=[REDACTED_SECRET]',
  },
  // Email addresses
  {
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: '[REDACTED_EMAIL]',
  },
  // Mainland China 18-digit resident ID numbers
  {
    pattern:
      /(?<![0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9])/g,
    replacement: '[REDACTED_ID_NUMBER]',
  },
  // Mainland China 11-digit mobile numbers
  {
    pattern: /(?<![0-9])1[3-9]\d{9}(?![0-9])/g,
    replacement: '[REDACTED_PHONE]',
  },
];

export function redactSecretsAndPii(raw: string): { text: string; redactedCount: number } {
  let text = raw;
  let redactedCount = 0;
  for (const { pattern, replacement } of SECRET_AND_PII_PATTERNS) {
    pattern.lastIndex = 0;
    const next = text.replace(pattern, (...args) => {
      redactedCount += 1;
      // Preserve capture group $1 for key=value replacements
      if (replacement.includes('$1') && typeof args[1] === 'string') {
        return replacement.replace('$1', args[1]);
      }
      return replacement;
    });
    text = next;
  }
  return { text, redactedCount };
}

function defaultFactTypeFor(source: HindsightSource, domain: HindsightDomain): HindsightFactType {
  if (domain === 'world_canon') return 'world';
  if (source === 'self_revision_lesson' || source === 'author_edit_diff') return 'experience';
  return 'observation';
}

function shouldCreateDirective(input: HindsightRetainInput): boolean {
  if (input.asDirective === true) return true;
  if (input.asDirective === false) return false;
  return input.source === 'author_explicit' || input.source === 'opening_arena_feedback';
}

function extractTrigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/\s+/g, '');
  const set = new Set<string>();
  if (clean.length < 3) {
    if (clean.length > 0) set.add(clean);
    return set;
  }
  for (let i = 0; i <= clean.length - 3; i++) {
    set.add(clean.slice(i, i + 3));
  }
  return set;
}

function trigramJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersect = 0;
  for (const item of a) {
    if (b.has(item)) intersect += 1;
  }
  const union = a.size + b.size - intersect;
  return union > 0 ? intersect / union : 0;
}

const OPPOSING_POLARITY_RE =
  /(?:禁止|不要|别再|避免|禁用|改为|换成|替换|取消|不再|恢复|允许|保留|可以|必须|一定要|avoid|never|forbid|switch to|instead of|allow|must)/i;

export function isSameScopeConflictTarget(
  existingScope: HindsightScope,
  existingChapterId: string | null,
  incomingScope: HindsightScope,
  incomingChapterId: string | null,
): boolean {
  if (incomingScope === 'chapter') {
    return existingScope === 'chapter' && existingChapterId === incomingChapterId;
  }
  return existingScope === incomingScope;
}

function findMatchingTombstone(
  db: Database.Database,
  candidates: readonly string[],
): string | null {
  const unique = dedupeTrimmedStrings(candidates);
  if (unique.length === 0) return null;
  const row = db
    .prepare(
      `SELECT fingerprint FROM hs_retracted_fingerprints
       WHERE fingerprint IN (SELECT value FROM json_each(?))
       LIMIT 1`,
    )
    .get(JSON.stringify(unique)) as { fingerprint: string } | undefined;
  return row?.fingerprint ?? null;
}

export interface RetainMemoryOptions extends HindsightStoreOptions {
  readonly modelSig?: string;
}

/**
 * Retain any author opinion, edit diff, opening-arena feedback, or structured craft fact
 * into Closure's native Hindsight SQLite engine.
 *
 * Guarantees:
 * 1. Fail-Closed on `00000` showcase sandbox (zero disk creation/write).
 * 2. Fail-Closed on `adult_only` -> `global` cross-book leakage.
 * 3. Unconditional PII / API key / credential redaction before persistence.
 * 4. Automatic conflict detection & `supersedes` evolution timeline (preserving old values).
 * 5. Automatic `entity` / `temporal` / `causal` / `semantic` graph links.
 * 6. Marks affected standing Mental Models `dirty = 1`.
 */
export function retainHindsightMemory(
  projectPath: string,
  rawInput: HindsightRetainInput,
  options: RetainMemoryOptions = {},
): HindsightRetainResult {
  assertNotShowcaseSandboxWrite(projectPath);
  const input = hindsightRetainInputSchema.parse(rawInput);

  const scope: HindsightScope = input.scope ?? 'project';
  const ratingScope: HindsightRatingScope = input.ratingScope ?? 'general';
  if (scope === 'global' && ratingScope === 'adult_only') {
    throw new HindsightDualTrackViolationError();
  }

  const contentRedacted = redactSecretsAndPii(input.content.trim());
  const replacementRedacted = input.positiveReplacement
    ? redactSecretsAndPii(input.positiveReplacement.trim())
    : { text: null, redactedCount: 0 };
  const redactedSecretsCount = contentRedacted.redactedCount + replacementRedacted.redactedCount;

  const cleanContent = contentRedacted.text.trim();
  if (!cleanContent) {
    throw new Error('hindsight/empty-content-after-redaction');
  }
  const cleanReplacement =
    replacementRedacted.text && replacementRedacted.text.trim().length > 0
      ? replacementRedacted.text.trim()
      : null;

  const db: Database.Database =
    scope === 'global'
      ? openGlobalHindsightDb(options.globalDbPath, {
          busyTimeoutMs: options.busyTimeoutMs,
          callerProjectPath: projectPath,
        })
      : openProjectHindsightDb(projectPath, { busyTimeoutMs: options.busyTimeoutMs });

  const now = Date.now();
  const unitId = `hsu_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const factType: HindsightFactType =
    input.factType ?? defaultFactTypeFor(input.source, input.domain);
  const entityRefs = dedupeTrimmedStrings(input.entityRefs);
  const evidenceIds = dedupeTrimmedStrings(input.evidenceIds);
  const chapterId = input.chapterId?.trim() || null;
  const canonicalKey = normalizeCanonicalKey(input.canonicalKey, input.domain, cleanContent);
  const sourceAuthority = HINDSIGHT_SOURCE_PRIORITY[input.source];
  // Cap non-author directive priority to its source authority tier so automated
  // callers cannot spoof high priority to override author rules.
  const priority =
    input.source === 'author_explicit'
      ? (input.priority ?? sourceAuthority)
      : Math.min(input.priority ?? sourceAuthority, sourceAuthority);
  const confidence = input.confidence ?? (input.source === 'author_explicit' ? 0.98 : 0.8);
  const locked = input.locked === true;
  const patternSignature = input.patternSignature?.trim() || null;
  const normalizedPatternSig = patternSignature
    ? normalizeHindsightFingerprint(patternSignature)
    : null;
  const avgDelta =
    typeof input.avgCounterfactualDelta === 'number' &&
    Number.isFinite(input.avgCounterfactualDelta)
      ? input.avgCounterfactualDelta
      : null;

  // Enforce anti-relearn tombstones for non-author_explicit sources (both target DB and existing global DB)
  if (input.source !== 'author_explicit') {
    const tombstoneCandidates = dedupeTrimmedStrings([
      patternSignature ?? '',
      normalizedPatternSig ?? '',
      canonicalKey,
      normalizeHindsightFingerprint(canonicalKey),
      canonicalKey.startsWith('self_evo:')
        ? normalizeHindsightFingerprint(canonicalKey.slice('self_evo:'.length))
        : '',
    ]);
    const localHit = findMatchingTombstone(db, tombstoneCandidates);
    if (localHit) {
      throw new HindsightRetractedTombstoneError(localHit);
    }
    if (scope !== 'global') {
      const globalRead = acquireGlobalHindsightDbForRead(options.globalDbPath, {
        busyTimeoutMs: options.busyTimeoutMs,
      });
      try {
        if (globalRead) {
          const globalHit = findMatchingTombstone(globalRead.db, tombstoneCandidates);
          if (globalHit) {
            throw new HindsightRetractedTombstoneError(globalHit);
          }
        }
      } finally {
        globalRead?.dispose();
      }
    }
  }

  const createDirective = shouldCreateDirective(input);
  const directiveId = createDirective ? `hsd_${randomUUID().replace(/-/g, '').slice(0, 16)}` : null;

  const supersededUnitIds: string[] = [];
  const supersededDirectiveIds: string[] = [];
  const createdLinks: HindsightMemoryLink[] = [];
  const dirtyModels: HindsightMentalModelKey[] = mapDomainToMentalModelKeys(
    input.domain,
    input.source,
  );

  const tx = db.transaction(() => {
    // 1a. Unbounded indexed SQL lookup for exact canonical_key / pattern_signature conflicts
    //     (never truncated by LIMIT 60 even in domains with >60 active units).
    const exactConflictRows = db
      .prepare(
        `SELECT * FROM hs_memory_units
         WHERE status = 'active'
           AND domain = ?
           AND rating_scope = ?
           AND (
             canonical_key = ?
             OR (? IS NOT NULL AND pattern_signature = ?)
             OR (? IS NOT NULL AND pattern_signature = ?)
           )`,
      )
      .all(
        input.domain,
        ratingScope,
        canonicalKey,
        patternSignature,
        patternSignature,
        normalizedPatternSig,
        normalizedPatternSig,
      ) as HsMemoryUnitRow[];

    // 1b. Bounded recent scan (LIMIT 60) ONLY for lexical/trigram semantic conflict & semantic links
    const candidateRows = db
      .prepare(
        `SELECT * FROM hs_memory_units
         WHERE status = 'active'
           AND domain = ?
           AND rating_scope = ?
         ORDER BY updated_at_ms DESC
         LIMIT 60`,
      )
      .all(input.domain, ratingScope) as HsMemoryUnitRow[];

    const incomingTrigrams = extractTrigrams(cleanContent);
    const hasPolarityCue = OPPOSING_POLARITY_RE.test(cleanContent);
    const conflictingById = new Map<string, HsMemoryUnitRow>();

    for (const row of exactConflictRows) {
      if (!isSameScopeConflictTarget(row.scope, row.chapter_id, scope, chapterId)) continue;
      conflictingById.set(row.unit_id, row);
    }

    for (const row of candidateRows) {
      if (conflictingById.has(row.unit_id)) continue;
      if (!isSameScopeConflictTarget(row.scope, row.chapter_id, scope, chapterId)) continue;
      if (hasPolarityCue && OPPOSING_POLARITY_RE.test(row.content)) {
        const sim = trigramJaccard(incomingTrigrams, extractTrigrams(row.content));
        if (sim >= 0.45) {
          conflictingById.set(row.unit_id, row);
        }
      }
    }

    const conflictingUnits = [...conflictingById.values()];

    // Check active conflicting directives via indexed SQL (unbounded)
    const conflictingDirectives = db
      .prepare(
        `SELECT * FROM hs_directives
         WHERE status = 'active'
           AND domain = ?
           AND rating_scope = ?
           AND canonical_key = ?`,
      )
      .all(input.domain, ratingScope, canonicalKey) as HsDirectiveRow[];

    const scopedConflictingDirectives = conflictingDirectives.filter((d) =>
      isSameScopeConflictTarget(d.scope, d.chapter_id, scope, chapterId),
    );

    // Author sovereignty & lock enforcement (strictly compares sourceAuthority, never spoofable via input.priority)
    const lockedConflictIds: string[] = [];
    for (const u of conflictingUnits) {
      const existingAuthority = HINDSIGHT_SOURCE_PRIORITY[u.source] ?? 0;
      const isLockedProtected = Number(u.locked) === 1 && input.allowOverwriteLocked !== true;
      const isHigherAuthorProtected = existingAuthority > sourceAuthority;
      if (isLockedProtected || isHigherAuthorProtected) {
        lockedConflictIds.push(u.unit_id);
      }
    }
    for (const d of scopedConflictingDirectives) {
      const existingDirAuthority = HINDSIGHT_SOURCE_PRIORITY[d.source] ?? 0;
      const isLockedProtected = Number(d.locked) === 1 && input.allowOverwriteLocked !== true;
      const isHigherAuthorProtected =
        existingDirAuthority > sourceAuthority ||
        (existingDirAuthority === sourceAuthority && Number(d.priority) > priority);
      if (isLockedProtected || isHigherAuthorProtected) {
        lockedConflictIds.push(d.directive_id);
      }
    }
    if (lockedConflictIds.length > 0) {
      throw new HindsightLockedConflictError(lockedConflictIds);
    }

    // 2. Insert the new memory unit
    db.prepare(
      `INSERT INTO hs_memory_units (
         unit_id, fact_type, source, domain, scope, rating_scope, chapter_id,
         entity_refs_json, canonical_key, content, positive_replacement, status,
         proof_count, confidence, evidence_ids_json, superseded_by, locked,
         pattern_signature, avg_counterfactual_delta, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    ).run(
      unitId,
      factType,
      input.source,
      input.domain,
      scope,
      ratingScope,
      chapterId,
      JSON.stringify(entityRefs),
      canonicalKey,
      cleanContent,
      cleanReplacement,
      confidence,
      JSON.stringify(evidenceIds),
      locked ? 1 : 0,
      patternSignature,
      avgDelta,
      now,
      now,
    );

    // Optional vector storage
    if (input.embedding && input.embedding.length > 0) {
      upsertMemoryVector(db, unitId, input.embedding, options.modelSig ?? '');
    }

    // 3. Supersede conflicting older units & directives (preserving timeline)
    const insertLinkStmt = db.prepare(
      `INSERT INTO hs_memory_links (
         link_id, from_unit_id, to_unit_id, link_type, weight, entity_ref, metadata_json, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const recordLink = (
      toUnitId: string,
      linkType: HindsightMemoryLink['linkType'],
      weight: number,
      entityRef: string | null = null,
      metadata: Record<string, unknown> | null = null,
    ): void => {
      if (toUnitId === unitId) return;
      const linkId = `hsl_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
      insertLinkStmt.run(
        linkId,
        unitId,
        toUnitId,
        linkType,
        weight,
        entityRef,
        metadata ? JSON.stringify(metadata) : null,
        now,
      );
      createdLinks.push({
        linkId,
        fromUnitId: unitId,
        toUnitId,
        linkType,
        weight,
        entityRef,
        metadata,
        createdAtMs: now,
      });
    };

    const supersedeUnitStmt = db.prepare(
      `UPDATE hs_memory_units
       SET status = 'superseded', superseded_by = ?, updated_at_ms = ?
       WHERE unit_id = ?`,
    );
    for (const oldUnit of conflictingUnits) {
      supersedeUnitStmt.run(unitId, now, oldUnit.unit_id);
      supersededUnitIds.push(oldUnit.unit_id);
      recordLink(oldUnit.unit_id, 'supersedes', 1.0, null, { reason: 'conflict_evolution' });
    }

    const supersedeDirectiveStmt = db.prepare(
      `UPDATE hs_directives
       SET status = 'superseded', superseded_by = ?, updated_at_ms = ?
       WHERE directive_id = ?`,
    );
    for (const oldDir of scopedConflictingDirectives) {
      supersedeDirectiveStmt.run(directiveId ?? unitId, now, oldDir.directive_id);
      supersededDirectiveIds.push(oldDir.directive_id);
    }
    // Also supersede any directive linked to a superseded unit
    if (supersededUnitIds.length > 0) {
      const linkedDirs = db
        .prepare(
          `SELECT directive_id FROM hs_directives
           WHERE status = 'active'
             AND unit_id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(supersededUnitIds)) as Array<{ directive_id: string }>;
      for (const row of linkedDirs) {
        if (!supersededDirectiveIds.includes(row.directive_id)) {
          supersedeDirectiveStmt.run(directiveId ?? unitId, now, row.directive_id);
          supersededDirectiveIds.push(row.directive_id);
        }
      }
    }

    // 4. Materialize active Directive if applicable
    if (directiveId) {
      db.prepare(
        `INSERT INTO hs_directives (
           directive_id, unit_id, domain, scope, rating_scope, chapter_id,
           entity_refs_json, canonical_key, content, positive_replacement,
           source, priority, status, superseded_by, locked, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)`,
      ).run(
        directiveId,
        unitId,
        input.domain,
        scope,
        ratingScope,
        chapterId,
        JSON.stringify(entityRefs),
        canonicalKey,
        cleanContent,
        cleanReplacement,
        input.source,
        priority,
        locked ? 1 : 0,
        now,
        now,
      );
    }

    // 5. Build automatic graph links: entity, temporal, causal, semantic
    const supersededSet = new Set(supersededUnitIds);

    // 5a. Entity links
    if (entityRefs.length > 0) {
      const recentSameScope = db
        .prepare(
          `SELECT unit_id, entity_refs_json FROM hs_memory_units
           WHERE status = 'active'
             AND rating_scope = ?
             AND unit_id != ?
           ORDER BY updated_at_ms DESC
           LIMIT 80`,
        )
        .all(ratingScope, unitId) as Array<{ unit_id: string; entity_refs_json: string }>;

      for (const ref of entityRefs) {
        let linkedForRef = 0;
        for (const cand of recentSameScope) {
          if (supersededSet.has(cand.unit_id)) continue;
          if (!cand.entity_refs_json.includes(ref)) continue;
          try {
            const parsed = JSON.parse(cand.entity_refs_json) as unknown;
            if (!Array.isArray(parsed) || !parsed.includes(ref)) continue;
          } catch {
            continue;
          }
          recordLink(cand.unit_id, 'entity', 1.0, ref);
          linkedForRef += 1;
          if (linkedForRef >= 6) break;
        }
      }
    }

    // 5b. Temporal link to most recent active unit in same domain/rating_scope
    const prevTemporal = db
      .prepare(
        `SELECT unit_id, updated_at_ms FROM hs_memory_units
         WHERE status = 'active'
           AND domain = ?
           AND rating_scope = ?
           AND unit_id != ?
         ORDER BY updated_at_ms DESC
         LIMIT 1`,
      )
      .get(input.domain, ratingScope, unitId) as
      | { unit_id: string; updated_at_ms: number }
      | undefined;
    if (prevTemporal && !supersededSet.has(prevTemporal.unit_id)) {
      const ageHours = Math.max(0, (now - Number(prevTemporal.updated_at_ms)) / 3_600_000);
      const temporalWeight = Number(Math.max(0.2, Math.exp(-ageHours / 72)).toFixed(4));
      recordLink(prevTemporal.unit_id, 'temporal', temporalWeight);
    }

    // 5c. Causal links
    const causalTargets = dedupeTrimmedStrings(input.causalFromUnitIds);
    for (const causalTarget of causalTargets) {
      const exists = db
        .prepare('SELECT 1 FROM hs_memory_units WHERE unit_id = ? AND rating_scope = ? LIMIT 1')
        .get(causalTarget, ratingScope);
      if (exists) {
        recordLink(causalTarget, 'causal', 1.0);
      }
    }

    // 5d. Semantic links (embedding cosine when provided, else trigram Jaccard)
    if (input.embedding && input.embedding.length > 0) {
      const queryVec = Float32Array.from(input.embedding);
      const vecRows = db
        .prepare(
          `SELECT v.unit_id, v.embedding_blob, v.embedding_dim
           FROM hs_memory_vectors v
           JOIN hs_memory_units u ON u.unit_id = v.unit_id
           WHERE u.status = 'active'
             AND u.rating_scope = ?
             AND v.unit_id != ?
           LIMIT 200`,
        )
        .all(ratingScope, unitId) as Array<{
        unit_id: string;
        embedding_blob: Buffer;
        embedding_dim: number;
      }>;

      const scored: Array<{ unitId: string; sim: number }> = [];
      for (const row of vecRows) {
        if (supersededSet.has(row.unit_id)) continue;
        const vec = decodeMemoryVector(row.embedding_blob, Number(row.embedding_dim));
        if (!vec || vec.length !== queryVec.length) continue;
        const sim = cosineSimilarity(queryVec, vec);
        if (sim >= 0.72) {
          scored.push({ unitId: row.unit_id, sim });
        }
      }
      scored.sort((a, b) => b.sim - a.sim);
      for (const item of scored.slice(0, 3)) {
        recordLink(item.unitId, 'semantic', Number(item.sim.toFixed(4)));
      }
    } else {
      const lexicalScored: Array<{ unitId: string; sim: number }> = [];
      for (const row of candidateRows) {
        if (supersededSet.has(row.unit_id) || row.unit_id === unitId) continue;
        const sim = trigramJaccard(incomingTrigrams, extractTrigrams(row.content));
        if (sim >= 0.35) {
          lexicalScored.push({ unitId: row.unit_id, sim });
        }
      }
      lexicalScored.sort((a, b) => b.sim - a.sim);
      for (const item of lexicalScored.slice(0, 2)) {
        recordLink(item.unitId, 'semantic', Number(item.sim.toFixed(4)));
      }
    }

    // 6. Mark affected Mental Models dirty
    markMentalModelsDirty(db, dirtyModels, ratingScope);
  });

  tx();

  const unitRow = db
    .prepare('SELECT * FROM hs_memory_units WHERE unit_id = ?')
    .get(unitId) as HsMemoryUnitRow;
  const unit: HindsightMemoryUnit = rowToMemoryUnit(unitRow);

  let directive: HindsightDirective | null = null;
  if (directiveId) {
    const dirRow = db
      .prepare('SELECT * FROM hs_directives WHERE directive_id = ?')
      .get(directiveId) as HsDirectiveRow | undefined;
    if (dirRow) directive = rowToDirective(dirRow);
  }

  const receipt: AuthorOpinionReceiptPill = {
    receiptId: `hsr_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    unitId: unit.unitId,
    directiveId: directive?.directiveId ?? null,
    domain: unit.domain,
    scope: unit.scope,
    ratingScope: unit.ratingScope,
    source: unit.source,
    summary: computeSummaryLabel(unit.content),
    supersededCount: supersededUnitIds.length,
    retractable: true,
    createdAtMs: now,
  };

  return {
    unit,
    directive,
    supersededUnitIds,
    supersededDirectiveIds,
    createdLinks,
    redactedSecretsCount,
    markedDirtyModels: dirtyModels,
    receipt,
  };
}
